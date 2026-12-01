using System;
using System.Collections.Generic;
using System.IO;
using System.Web.Script.Serialization;

namespace OptipeopleKmw.Sender
{
    /// <summary>
    /// The sender's work, one Step at a time, with the clock, the IoT Hub connection and the row poster passed in
    /// (the tests drive it with a fake clock and fakes; no network).
    ///
    ///   1. Prepare: read new collector events (by seq), run them through the generator, append the result to the
    ///      outbox, save state.json. A failure anywhere reloads everything from disk (same as a restart); a reload that
    ///      cannot read the files right now (antivirus, backup, disk full) is tried again with back-off (DiskBackoff),
    ///      and nothing is prepared meanwhile. An unusable state.json/sent.json is fatal (CorruptStateException).
    ///   2. IoT Hub: heartbeat at every (re)connect and every HeartbeatMinutes, then waiting entries, grouped by type,
    ///      never more than one message per IotIntervalMs (at least 5000 ms), also across a restart (the first message
    ///      goes out IotIntervalMs after start).
    ///   While sent.json cannot be saved, nothing is sent (tried again with back-off), so a crash meanwhile repeats at
    ///   most the one message or row whose confirmation was not saved.
    ///   3. Rows: one per RowIntervalMs, oldest first; a row whose part has a newer row waiting is skipped;
    ///      a row OptiCloud refuses three times in a row with the same answer goes to dead.jsonl.
    /// </summary>
    sealed class SenderEngine
    {
        static readonly int[] Backoff = { 5, 10, 20, 40, 80, 120 };
        /// <summary>Seconds between tries when the sender's own files cannot be written or read (10 s .. 5 min).</summary>
        public static readonly int[] DiskBackoff = { 10, 20, 40, 80, 160, 300 };
        public const int MaxPending = 20000;
        const int PrepareEverySeconds = 10;

        public readonly SenderConfig Cfg;
        readonly IIotTransport _hub;
        readonly IRowPoster _rows;
        readonly IServerClock _serverClock;

        public Outbox Box;
        public Generator Gen;
        public EventTail Tail;
        public long Commit;

        DateTime _nextGen = DateTime.MinValue, _nextIot = DateTime.MinValue, _nextRow = DateTime.MinValue;
        DateTime _lastHeartbeat = DateTime.MinValue, _lastSave = DateTime.MinValue, _nextSentFlush = DateTime.MinValue;
        bool _heartbeatOnConnect, _started, _reloadNeeded;
        int _iotFails, _rowFails, _genFails, _sameRowError, _reloadFails, _sentFails;
        string _lastRowError;
        Dictionary<string, Dictionary<string, object>> _collectorParts;
        DateTime _collectorPartsRead = DateTime.MinValue;

        public long IotMessages, Heartbeats, RowsSent, Dead, Superseded;
        DateTime _nextClockCheck = DateTime.MinValue;
        double _plcOffsetLogged = double.NaN;
        /// <summary>Last PC-vs-OptiCloud clock line written (tests read it).</summary>
        public string LastClockLine;

        public SenderEngine(SenderConfig cfg, IIotTransport hub, IRowPoster rows, IServerClock serverClock)
        {
            Cfg = cfg;
            _hub = hub;
            _rows = rows;
            _serverClock = serverClock;
        }

        DateTimeOffset HoldAfter
        {
            get { return Cfg.HoldAfter == DateTime.MaxValue ? DateTimeOffset.MaxValue : Times.FromLocal(Cfg.HoldAfter); }
        }

        /// <summary>
        /// Loads state.json and the outbox (or starts fresh). Called at start and after a failed prepare step.
        /// All or nothing: the new model, tail and outbox are built first and only then replace the current ones, so a
        /// failure leaves the engine as it was. IOException etc.: the files cannot be read right now (try again later).
        /// CorruptStateException: state.json or sent.json is unusable; never answered by starting over from seq 0.
        /// </summary>
        public void Open()
        {
            Directory.CreateDirectory(Cfg.StateDir);
            Generator gen = NewGenerator(Cfg);
            gen.Lookup = CollectorPart;
            var tail = new EventTail(Cfg.EventsDir);
            long commit = 0;
            if (File.Exists(Cfg.StateFile))
            {
                string text = File.ReadAllText(Cfg.StateFile, Io.Utf8);
                commit = StateStore.Load(text, gen, tail);
            }
            var box = new Outbox(Cfg);
            // Confirmations this engine already has in memory count even if sent.json is behind them.
            box.Load(commit, Box == null ? 0 : Box.SentIot, Box == null ? 0 : Box.SentRow);
            // Seq never goes back, even if units were dropped from the outbox.
            gen.Seq = Math.Max(gen.Seq, Math.Max(box.SentIot, box.SentRow));
            // A clock offset measured after the last save is not lost by a reload.
            if (Gen != null && Gen.PcOffsetMeasuredUtc > gen.PcOffsetMeasuredUtc)
            {
                gen.PcOffsetSec = Gen.PcOffsetSec;
                gen.PcOffsetMeasuredUtc = Gen.PcOffsetMeasuredUtc;
            }

            Gen = gen;
            Tail = tail;
            Box = box;
            Commit = commit;
            _reloadNeeded = false;
            if (box.Dropped > 0) Log.Write("Outbox: " + box.Dropped + " unit(s) without a saved state were dropped; their events are prepared again.");
        }

        /// <summary>Open() after a failed prepare step. False (and the next try scheduled) when the files cannot be read now.</summary>
        bool TryReload(DateTime n)
        {
            try
            {
                Open();
                if (_reloadFails > 0) Log.Write("Saved state reloaded after " + _reloadFails + " failed tr(ies).");
                _reloadFails = 0;
                return true;
            }
            catch (CorruptStateException) { throw; }
            catch (Exception ex)
            {
                int wait = DiskBackoff[Math.Min(_reloadFails, DiskBackoff.Length - 1)];
                if (_reloadFails++ < 3 || _reloadFails % 20 == 0)
                    Log.Write("Reloading the saved state failed: " + ex.Message + " - nothing is prepared until it works; trying again in " + wait + " s");
                _nextGen = n.AddSeconds(wait);
                return false;
            }
        }

        /// <summary>True when sent.json holds every confirmation; otherwise tries to save it (with back-off) and sending waits.</summary>
        bool SentSaved(DateTime n)
        {
            if (!Box.SentDirty) return true;
            if (n < _nextSentFlush) return false;
            if (Box.FlushSent())
            {
                if (_sentFails > 0) Log.Write("sent.json saved again; sending goes on.");
                _sentFails = 0;
                return true;
            }
            int wait = DiskBackoff[Math.Min(_sentFails, DiskBackoff.Length - 1)];
            if (_sentFails++ < 3 || _sentFails % 20 == 0) Log.Write("Saving sent.json failed: " + Box.SentError + " - sending paused, trying again in " + wait + " s");
            _nextSentFlush = n.AddSeconds(wait);
            return false;
        }

        public static Generator NewGenerator(SenderConfig cfg)
        {
            var g = new Generator(cfg);
            g.OutputFrom = cfg.BackfillFrom == DateTime.MinValue ? DateTimeOffset.MinValue : Times.FromLocal(cfg.BackfillFrom);
            return g;
        }

        /// <summary>The collector's parts.json record of a part (read at most once a minute), or null.</summary>
        Dictionary<string, object> CollectorPart(string scan)
        {
            DateTime now = DateTime.UtcNow;
            if (_collectorParts == null || (now - _collectorPartsRead).TotalSeconds >= 60)
            {
                _collectorPartsRead = now;
                _collectorParts = ReadCollectorParts(Cfg.PartsFile);
            }
            Dictionary<string, object> d;
            return _collectorParts.TryGetValue(scan, out d) ? d : null;
        }

        public static Dictionary<string, Dictionary<string, object>> ReadCollectorParts(string path)
        {
            var map = new Dictionary<string, Dictionary<string, object>>(StringComparer.Ordinal);
            try
            {
                if (!File.Exists(path)) return map;
                string text;
                using (FileStream fs = Io.OpenShared(path))
                using (var r = new StreamReader(fs, Io.Utf8)) text = r.ReadToEnd();
                var js = new JavaScriptSerializer();
                js.MaxJsonLength = int.MaxValue;
                var d = js.Deserialize<Dictionary<string, object>>(text);
                foreach (object o in Json.GetList(d, "parts"))
                {
                    var p = o as Dictionary<string, object>;
                    string scan = Json.GetStr(p, "scan");
                    if (!string.IsNullOrEmpty(scan)) map[scan.Trim()] = p;
                }
            }
            catch (Exception ex) { Log.Write("parts.json of the collector not readable (" + ex.Message + "); continuing without it."); }
            return map;
        }

        /// <summary>Milliseconds the caller may sleep before the next Step.</summary>
        public int Step(DateTimeOffset now)
        {
            DateTime n = now.UtcDateTime;
            if (!_started)
            {
                // A restart must not put two IoT messages less than IotIntervalMs apart (the old process may just have sent one).
                _started = true;
                _nextIot = n.AddMilliseconds(Cfg.IotIntervalMs);
            }

            // 0. Clocks: PC vs OptiCloud at start and hourly (applied to what is prepared from now on); PLC offset when it changes.
            CheckClocks(n);

            // 1. Prepare
            if (n >= _nextGen && (!_reloadNeeded || TryReload(n)))
            {
                try
                {
                    bool more = Prepare(now);
                    _nextGen = more ? n : n.AddSeconds(PrepareEverySeconds);
                    _genFails = 0;
                }
                catch (CorruptStateException) { throw; }
                catch (Exception ex)
                {
                    // The model in memory is now ahead of what was saved: reload it before preparing again.
                    int wait = DiskBackoff[Math.Min(_genFails, DiskBackoff.Length - 1)];
                    if (_genFails++ < 3 || _genFails % 20 == 0) Log.Write("Preparing failed: " + ex.Message + " - reloading the saved state; next try in " + wait + " s");
                    _reloadNeeded = true;
                    if (TryReload(n)) _nextGen = n.AddSeconds(wait);
                }
            }

            if (SentSaved(n))
            {
                // 2. IoT Hub
                if (n >= _nextIot) SendIot(n);

                // 3. Rows
                if (n >= _nextRow && Box.Rows.Count > 0 && !Box.SentDirty) SendRow(n);
            }

            return Box.Pending > 0 ? 50 : 1000;
        }

        /// <summary>One prepare step. Returns true when there are more events waiting right away.</summary>
        public bool Prepare(DateTimeOffset now)
        {
            if (Box.Pending > MaxPending) return false; // let the sending catch up first; nothing is lost
            DateTimeOffset hold = HoldAfter;
            bool more;
            List<KEvent> evs = Tail.ReadNew(Cfg.ReadBatch, hold, out more);
            var units = new List<Unit>();
            foreach (KEvent e in evs) Gen.Apply(e, units);
            if (more) Gen.EndGroup(units);
            else
            {
                DateTimeOffset limit = now.AddSeconds(-Cfg.SettleSeconds);
                if (limit > hold) limit = hold;
                Gen.Tick(limit, now, units);
            }

            DateTime n = now.UtcDateTime;
            if (units.Count > 0 || (evs.Count > 0 && (n - _lastSave).TotalMinutes >= 5) || (n - _lastSave).TotalMinutes >= 15)
            {
                long commit = Commit;
                if (units.Count > 0)
                {
                    commit++;
                    Box.Append(units, commit, Gen.Seq);
                }
                StateStore.Save(Cfg, Gen, Tail, commit);
                Commit = commit;
                Box.KeepAll(units);
                _lastSave = n;
            }
            return more;
        }

        void SendIot(DateTime n)
        {
            try
            {
                bool heartbeatDue = _heartbeatOnConnect || (n - _lastHeartbeat).TotalMinutes >= Cfg.HeartbeatMinutes;
                if (_hub.TokenNearExpiry) _hub.Close();
                if (!_hub.Connected && (heartbeatDue || Box.Iot.Count > 0))
                {
                    _hub.Connect();
                    _heartbeatOnConnect = true;
                    heartbeatDue = true;
                    Log.Write("Connected to " + Cfg.HubHost);
                }
                if (!_hub.Connected) return;
                if (heartbeatDue)
                {
                    _hub.Publish(Envelope.Heartbeat(Cfg.DeviceId, SendTime(n)));
                    _heartbeatOnConnect = false;
                    _lastHeartbeat = n;
                    Heartbeats++;
                    _nextIot = n.AddMilliseconds(Cfg.IotIntervalMs);
                }
                else if (Box.Iot.Count > 0)
                {
                    int count = Envelope.GroupSize(Box.Iot, Cfg.MaxEntriesPerMessage);
                    _hub.Publish(Envelope.Build(Cfg.DeviceId, Box.Iot, count, SendTime(n)));
                    long last = Box.Iot[count - 1].Seq;
                    Box.Iot.RemoveRange(0, count);
                    Box.MarkSent(Unit.Iot, last); // never throws; a failed save of sent.json pauses sending (SentSaved)
                    IotMessages++;
                    _nextIot = n.AddMilliseconds(Cfg.IotIntervalMs);
                }
                else if ((n - _hub.LastTrafficUtc).TotalSeconds >= 120) _hub.Ping();
                _iotFails = 0;
            }
            catch (Exception ex)
            {
                _hub.Close();
                int wait = Backoff[Math.Min(_iotFails, Backoff.Length - 1)];
                if (_iotFails++ < 3 || _iotFails % 30 == 0) Log.Write("IoT Hub: " + ex.Message + " - trying again in " + wait + " s");
                // Never sooner than the normal pace either: a failed publish may still have reached the hub.
                _nextIot = n.AddSeconds(Math.Max(wait, Cfg.IotIntervalMs / 1000));
            }
        }

        /// <summary>The PC clock corrected by the measured offset (as every other time sent).</summary>
        DateTime SendTime(DateTime n) { return Gen == null ? n : n.AddSeconds(Gen.Corr); }

        string TableId(string table)
        {
            return table == Unit.BufferTable ? Cfg.BufferTableId : Cfg.PartsTableId;
        }

        void SendRow(DateTime n)
        {
            // Rows superseded by a newer row of the same key are dropped without sending (each row is complete).
            while (Box.Rows.Count > 0 && !Box.SentDirty && Box.Superseded(Box.Rows[0]))
            {
                Box.RowDone();
                Superseded++;
            }
            if (Box.Rows.Count == 0 || Box.SentDirty) return;

            Unit u = Box.Rows[0];
            string error;
            int result;
            try { result = _rows.Post(TableId(u.Table), u.Body, out error); }
            catch (Exception ex) { result = RowResult.Retry; error = "network: " + ex.Message; }

            if (result == RowResult.Ok)
            {
                Box.RowDone();
                RowsSent++;
                _rowFails = 0;
                _sameRowError = 0;
                _lastRowError = null;
                _nextRow = n.AddMilliseconds(Cfg.RowIntervalMs);
                return;
            }
            if (result == RowResult.Rejected && error == _lastRowError) _sameRowError++;
            else _sameRowError = result == RowResult.Rejected ? 1 : 0;
            _lastRowError = error;
            if (result == RowResult.Rejected && _sameRowError >= 3)
            {
                // OptiCloud refuses this row itself: set it aside so it cannot block the rows behind it.
                try
                {
                    File.AppendAllText(Cfg.DeadFile, "{\"error\":" + Json.Str(error) + ",\"table\":" + Json.Str(u.Table) +
                                                     ",\"row\":" + u.Body + "}\n", Io.Utf8);
                }
                catch (Exception ex)
                {
                    // Keep the row (it is not lost): the next refusal tries dead.jsonl again.
                    int dw = DiskBackoff[Math.Min(_rowFails, DiskBackoff.Length - 1)];
                    if (_rowFails++ < 3 || _rowFails % 20 == 0) Log.Write("Writing dead.jsonl failed: " + ex.Message + " - trying the row again in " + dw + " s");
                    _nextRow = n.AddSeconds(dw);
                    return;
                }
                Log.Write("Row set aside after 3 refusals (see dead.jsonl): " + error);
                Box.RowDone();
                Dead++;
                _sameRowError = 0;
                _lastRowError = null;
                _nextRow = n.AddMilliseconds(Cfg.RowIntervalMs);
                return;
            }
            int wait = Backoff[Math.Min(_rowFails, Backoff.Length - 1)];
            if (_rowFails++ < 3 || _rowFails % 30 == 0) Log.Write("List row not accepted: " + error + " - trying again in " + wait + " s");
            _nextRow = n.AddSeconds(wait);
        }

        void CheckClocks(DateTime n)
        {
            if (Gen != null && !double.IsNaN(Gen.PlcOffsetSec) && !(Math.Abs(Gen.PlcOffsetSec - _plcOffsetLogged) < 2))
            {
                _plcOffsetLogged = Gen.PlcOffsetSec;
                Log.Write("PLC clock offset (from the collector): " + Gen.PlcOffsetSec.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + " s (PLC - PC UTC); only logged");
            }
            if (_serverClock == null || n < _nextClockCheck || Gen == null) return;

            var offs = new List<double>();
            string error = null;
            for (int i = 0; i < 3; i++)
            {
                double o;
                string e;
                if (_serverClock.TryOffset(out o, out e)) offs.Add(o); else error = e;
            }
            if (offs.Count == 0)
            {
                _nextClockCheck = n.AddMinutes(5);
                Log.Write("PC clock check against OptiCloud failed (" + error + "); keeping the last offset " + Fmt(Gen.PcOffsetSec) + " s");
                return;
            }
            offs.Sort();
            double med = offs[offs.Count / 2];
            if (offs.Count == 2) med = (offs[0] + offs[1]) / 2;
            _nextClockCheck = n.AddMinutes(60);
            Gen.PcOffsetSec = med;
            Gen.PcOffsetMeasuredUtc = n;
            bool applied = Math.Abs(med) > Cfg.ClockCorrectMinSeconds;
            LastClockLine = (Math.Abs(med) > Cfg.ClockWarnSeconds ? "WARNING: " : "") + "PC clock vs OptiCloud: server - PC = " + Fmt(med) +
                            " s (median of " + offs.Count + ")" + (applied ? "; added to every time sent" : "; within " + Cfg.ClockCorrectMinSeconds + " s, not corrected");
            Log.Write(LastClockLine);
            // Keep it across restarts (state.json is consistent: the model is the one of the last successful prepare step).
            if (_genFails == 0 && !_reloadNeeded)
            {
                try { StateStore.Save(Cfg, Gen, Tail, Commit); } catch (Exception ex) { Log.Write("Saving the clock offset failed: " + ex.Message); }
            }
        }

        static string Fmt(double v) { return v.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture); }

        public void SaveQuietly()
        {
            // Only a model that came out of a successful prepare step is saved.
            try { if (Gen != null && _genFails == 0 && !_reloadNeeded) StateStore.Save(Cfg, Gen, Tail, Commit); } catch (Exception) { }
        }

        public string Status()
        {
            return "sent " + IotMessages + " IoT message(s) + " + Heartbeats + " heartbeat(s), " + RowsSent + " row(s), skipped " + Superseded +
                   " superseded, set aside " + Dead + "; waiting " + Box.Iot.Count + " IoT entr(ies), " + Box.Rows.Count +
                   " row(s); parts on the line " + Gen.Parts.Count + "; last event seq " + Tail.LastSeq;
        }
    }
}
