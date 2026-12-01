using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

namespace OptipeopleCollector.Sender
{
    /// <summary>One thing to send: an IoT Hub entry (ch "iot") or one list row (ch "row").</summary>
    sealed class Unit
    {
        public const string Iot = "iot", Row = "row";
        public const string Batch = "BatchSetting", State = "MachineState", Counter = "PartCounter";

        public long Seq;
        public string Ch;
        public string Type, Name, Value;   // iot
        public DateTime TimeUtc;           // iot: event time
        public string Body;                // row: the request body

        public string ToLine()
        {
            var sb = new StringBuilder(200);
            sb.Append("{\"seq\":").Append(Seq.ToString(CultureInfo.InvariantCulture));
            sb.Append(",\"ch\":").Append(Json.Str(Ch));
            if (Ch == Iot)
            {
                sb.Append(",\"type\":").Append(Json.Str(Type));
                sb.Append(",\"name\":").Append(Json.Str(Name));
                sb.Append(",\"value\":").Append(Json.Str(Value));
                sb.Append(",\"time\":").Append(Json.Str(Times.Iso(TimeUtc)));
            }
            else sb.Append(",\"body\":").Append(Json.Str(Body));
            sb.Append('}');
            return sb.ToString();
        }

        public static Unit FromDict(Dictionary<string, object> d)
        {
            var u = new Unit();
            u.Seq = Json.GetLong(d, "seq", 0);
            u.Ch = Json.GetStr(d, "ch");
            u.Type = Json.GetStr(d, "type");
            u.Name = Json.GetStr(d, "name");
            u.Value = Json.GetStr(d, "value");
            u.Body = Json.GetStr(d, "body");
            DateTime t;
            string ts = Json.GetStr(d, "time");
            if (ts != null && DateTime.TryParse(ts, CultureInfo.InvariantCulture,
                    DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out t)) u.TimeUtc = t;
            return u;
        }
    }

    static class Times
    {
        public static string Iso(DateTime utc)
        {
            return utc.ToString("yyyy-MM-ddTHH:mm:ss.fff", CultureInfo.InvariantCulture) + "Z";
        }

        /// <summary>Machine clock time (as stored by the collector) to UTC, following summer/winter time.</summary>
        public static DateTime ToUtc(DateTime local)
        {
            DateTime u = DateTime.SpecifyKind(local, DateTimeKind.Unspecified);
            try { return TimeZoneInfo.ConvertTimeToUtc(u, TimeZoneInfo.Local); }
            catch (Exception) { return DateTime.SpecifyKind(u - TimeZoneInfo.Local.BaseUtcOffset, DateTimeKind.Utc); }
        }

        public static string Local(DateTime t) { return t.ToString("o", CultureInfo.InvariantCulture); }

        public static DateTime ParseLocal(string s)
        {
            DateTime t;
            if (!string.IsNullOrEmpty(s) && DateTime.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out t))
                return DateTime.SpecifyKind(t, DateTimeKind.Unspecified);
            return DateTime.MinValue;
        }
    }

    /// <summary>
    /// Turns the collector's events into what OptiCloud gets. It is a pure function of the events in time
    /// order, so after a restart the same events replayed without output give back the same state.
    ///
    ///   new lot           -> BatchSetting startBatch (the lot becomes the order on the machine)
    ///   first event after an idle gap -> MachineState Runtime; idle gap -> MachineState Downtime (back-dated)
    ///   part labelled     -> +1 on the parts counter and one list row
    ///   first labelled part of a bar -> +1 on the bars counter
    ///   bar requested     -> only counts as machine activity (running / idle)
    /// Counts are summed per fixed time slot (BucketSeconds) and per lot.
    /// </summary>
    sealed class Generator
    {
        static readonly Regex BatchRx = new Regex(@"^(.+?)_\d{8}_\d\d_\d\d_\d\d$", RegexOptions.Compiled);

        readonly SenderConfig _cfg;
        readonly PartsCatalog _catalog;
        readonly HashSet<string> _barsSeen = new HashSet<string>(StringComparer.Ordinal);
        readonly Dictionary<string, DateTime> _lastCounterTime = new Dictionary<string, DateTime>(StringComparer.Ordinal);

        public string CurLot;
        public DateTime LastProd = DateTime.MinValue;
        public bool Running;
        public long Seq;

        long _slot = -1;
        int _parts, _bars;
        DateTime _partsLast, _barsLast;

        // statistics for the dry run
        public int LotSwitches, RowsWithoutBarcode;

        public Generator(SenderConfig cfg, PartsCatalog catalog)
        {
            _cfg = cfg;
            _catalog = catalog;
        }

        /// <summary>
        /// Processes the events up to "upTo" (all later than anything processed before). With sink == null
        /// only the state is advanced (replay after a restart).
        /// </summary>
        public void Process(List<Ev> events, DateTime upTo, List<Unit> sink)
        {
            double idle = _cfg.IdleLimitMinutes * 60.0;
            long slotTicks = _cfg.BucketSeconds * TimeSpan.TicksPerSecond;

            foreach (Ev e in events)
            {
                bool label = e.Type == T.PartLabelled;
                if (!label && e.Type != T.BarRequested) continue;
                string lot = e.Lot == null ? "" : e.Lot.Trim();
                if (lot.Length == 0) continue;

                if (Running && LastProd != DateTime.MinValue && (e.Time - LastProd).TotalSeconds > idle)
                {
                    Flush(sink);
                    EmitIot(sink, Unit.State, "state", "Downtime", LastProd.AddSeconds(1));
                    Running = false;
                }

                // The machine asks for the next lot's bars while parts of the previous lot are still being
                // labelled. The order therefore follows the finished parts (labels), not the bar requests.
                if (label && lot != CurLot)
                {
                    Flush(sink);
                    // The order start must be earlier than the counts that belong to it.
                    DateTime bt = e.Time.AddSeconds(-1);
                    if (LastProd != DateTime.MinValue && bt <= LastProd) bt = LastProd.AddMilliseconds(1);
                    if (bt > e.Time) bt = e.Time;
                    EmitIot(sink, Unit.Batch, lot, "startBatch", bt);
                    CurLot = lot;
                    LotSwitches++;
                }

                if (!Running)
                {
                    EmitIot(sink, Unit.State, "state", "Runtime", e.Time);
                    Running = true;
                }

                long slot = e.Time.Ticks / slotTicks;
                if (slot != _slot) { Flush(sink); _slot = slot; }

                if (label)
                {
                    _parts++;
                    _partsLast = e.Time;
                    // A bar (Stav) counts when its first part is labelled, so it lands on the same order as its parts.
                    PartData pd = _catalog.Get(lot, e.Part);
                    if (pd != null && pd.Bar >= 0 && _barsSeen.Add(lot + "|" + pd.Bar.ToString(CultureInfo.InvariantCulture)))
                    {
                        _bars++;
                        _barsLast = e.Time;
                    }
                    if (sink != null) EmitRow(sink, e, lot);
                }
                LastProd = e.Time;
            }

            Flush(sink);
            if (Running && LastProd != DateTime.MinValue && (upTo - LastProd).TotalSeconds > idle)
            {
                EmitIot(sink, Unit.State, "state", "Downtime", LastProd.AddSeconds(1));
                Running = false;
            }
        }

        void Flush(List<Unit> sink)
        {
            if (_bars > 0) EmitCounter(sink, _cfg.CounterBars, _bars, _barsLast);
            if (_parts > 0) EmitCounter(sink, _cfg.CounterParts, _parts, _partsLast);
            _bars = 0;
            _parts = 0;
            _slot = -1;
        }

        void EmitCounter(List<Unit> sink, string name, int n, DateTime t)
        {
            if (string.IsNullOrEmpty(name)) return;
            // OptiCloud may drop two entries of one counter with the same time; one second apart is the proven gap.
            DateTime last;
            if (_lastCounterTime.TryGetValue(name, out last) && t < last.AddSeconds(1)) t = last.AddSeconds(1);
            _lastCounterTime[name] = t;
            EmitIot(sink, Unit.Counter, name, n.ToString(CultureInfo.InvariantCulture), t);
        }

        void EmitIot(List<Unit> sink, string type, string name, string value, DateTime localTime)
        {
            if (sink == null) return;
            sink.Add(new Unit { Seq = ++Seq, Ch = Unit.Iot, Type = type, Name = name, Value = value, TimeUtc = Times.ToUtc(localTime) });
        }

        void EmitRow(List<Unit> sink, Ev e, string lot)
        {
            if (_cfg.PartsTableId.Length == 0) return;
            PartData pd = _catalog.Get(lot, e.Part);
            string barcode = pd != null ? pd.Barcode : null;
            string order = pd != null && !string.IsNullOrEmpty(pd.Order) ? pd.Order : e.Order;
            if (string.IsNullOrEmpty(barcode)) RowsWithoutBarcode++;

            var sb = new StringBuilder(400);
            sb.Append("{\"values\":{");
            sb.Append("\"PartId\":").Append(Json.Str(lot + "#" + e.Part.ToString("0000", CultureInfo.InvariantCulture)));
            if (!string.IsNullOrEmpty(barcode))
            {
                sb.Append(",\"Barcode\":").Append(Json.Str(barcode));
                // The stations scan a 12-digit element barcode; the Schirmer part barcode starts with it.
                if (barcode.Length >= 12) sb.Append(",\"ElementBarcode\":").Append(Json.Str(barcode.Substring(0, 12)));
            }
            int orderNo;
            if (!string.IsNullOrEmpty(order) && int.TryParse(order, NumberStyles.None, CultureInfo.InvariantCulture, out orderNo))
                sb.Append(",\"OrderNo\":").Append(orderNo.ToString(CultureInfo.InvariantCulture));
            if (pd != null && !string.IsNullOrEmpty(pd.Commission)) sb.Append(",\"Commission\":").Append(Json.Str(pd.Commission));
            sb.Append(",\"Lot\":").Append(Json.Str(lot));
            Match m = BatchRx.Match(lot);
            sb.Append(",\"Batch\":").Append(Json.Str(m.Success ? m.Groups[1].Value : lot));
            int bar = pd != null ? pd.Bar : -1;
            if (bar >= 0) sb.Append(",\"BarNo\":").Append(bar.ToString(CultureInfo.InvariantCulture));
            sb.Append(",\"PartNo\":").Append(e.Part.ToString(CultureInfo.InvariantCulture));
            double len;
            if (pd != null && pd.Length != null && double.TryParse(pd.Length, NumberStyles.Float, CultureInfo.InvariantCulture, out len))
                sb.Append(",\"LengthMm\":").Append(len.ToString("0.###", CultureInfo.InvariantCulture));
            sb.Append(",\"LabelTime\":").Append(Json.Str(Times.Iso(Times.ToUtc(e.Time))));
            sb.Append(",\"MachineId\":").Append(Json.Str(_cfg.MachineId));
            sb.Append("}}");
            sink.Add(new Unit { Seq = ++Seq, Ch = Unit.Row, Body = sb.ToString() });
        }
    }

    /// <summary>
    /// Everything prepared but not yet confirmed by OptiCloud, kept on disk (outbox.jsonl) so nothing is lost
    /// or sent twice across restarts. A batch of lines only counts once its "commit" line is written.
    /// </summary>
    sealed class Outbox
    {
        readonly SenderConfig _cfg;
        public readonly List<Unit> Iot = new List<Unit>();
        public readonly List<Unit> Rows = new List<Unit>();
        public long SentIot, SentRow;
        /// <summary>Events up to this time have been turned into outbox lines.</summary>
        public DateTime Watermark = DateTime.MinValue;
        public long Seq;

        public Outbox(SenderConfig cfg) { _cfg = cfg; }

        public int Pending { get { return Iot.Count + Rows.Count; } }

        public void Load()
        {
            var js = new JavaScriptSerializer();
            js.MaxJsonLength = int.MaxValue;
            if (File.Exists(_cfg.SentFile))
            {
                try
                {
                    var d = js.Deserialize<Dictionary<string, object>>(File.ReadAllText(_cfg.SentFile, Io.Utf8));
                    SentIot = Json.GetLong(d, "iot", 0);
                    SentRow = Json.GetLong(d, "row", 0);
                }
                catch (Exception ex) { throw new InvalidOperationException("sent.json is unreadable; not sending, to avoid sending twice: " + ex.Message); }
            }
            if (!File.Exists(_cfg.OutboxFile)) return;

            var batch = new List<Unit>();
            bool tail = false;
            int lines = 0;
            foreach (string line in File.ReadLines(_cfg.OutboxFile, Io.Utf8))
            {
                if (line.Length < 2) continue;
                Dictionary<string, object> d;
                try { d = js.Deserialize<Dictionary<string, object>>(line); }
                catch (Exception) { tail = true; continue; } // a half-written last line
                lines++;
                string commit = Json.GetStr(d, "commit");
                if (commit != null)
                {
                    foreach (Unit u in batch) Keep(u);
                    batch.Clear();
                    Watermark = Times.ParseLocal(commit);
                    Seq = Math.Max(Seq, Json.GetLong(d, "seq", 0));
                    tail = false;
                }
                else batch.Add(Unit.FromDict(d));
            }
            if (batch.Count > 0) tail = true; // lines without their commit: they are prepared again
            if (tail || lines > 2 * Pending + 2000) Compact();
        }

        void Keep(Unit u)
        {
            if (u.Ch == Unit.Iot) { if (u.Seq > SentIot) Iot.Add(u); }
            else if (u.Ch == Unit.Row) { if (u.Seq > SentRow) Rows.Add(u); }
        }

        /// <summary>Adds one prepared batch and its commit line in a single write.</summary>
        public void Append(List<Unit> units, DateTime watermark, long seq)
        {
            var sb = new StringBuilder(units.Count * 180 + 80);
            foreach (Unit u in units) sb.Append(u.ToLine()).Append('\n');
            sb.Append(CommitLine(watermark, seq)).Append('\n');
            byte[] bytes = Io.Utf8.GetBytes(sb.ToString());
            using (var fs = new FileStream(_cfg.OutboxFile, FileMode.Append, FileAccess.Write, FileShare.Read))
            {
                fs.Write(bytes, 0, bytes.Length);
                fs.Flush(true);
            }
            foreach (Unit u in units) Keep(u);
            Watermark = watermark;
            Seq = seq;
        }

        static string CommitLine(DateTime watermark, long seq)
        {
            return "{\"commit\":" + Json.Str(Times.Local(watermark)) + ",\"seq\":" + seq.ToString(CultureInfo.InvariantCulture) + "}";
        }

        public void MarkSent(string ch, long seq)
        {
            if (ch == Unit.Iot) SentIot = seq; else SentRow = seq;
            Io.WriteAtomic(_cfg.SentFile, "{\"iot\":" + SentIot.ToString(CultureInfo.InvariantCulture) +
                                          ",\"row\":" + SentRow.ToString(CultureInfo.InvariantCulture) + "}");
        }

        /// <summary>Rewrites the outbox with only what is still waiting (the sender's own file).</summary>
        public void Compact()
        {
            var all = new List<Unit>(Pending);
            all.AddRange(Iot);
            all.AddRange(Rows);
            all.Sort(delegate(Unit a, Unit b) { return a.Seq.CompareTo(b.Seq); });
            var sb = new StringBuilder(all.Count * 180 + 80);
            foreach (Unit u in all) sb.Append(u.ToLine()).Append('\n');
            sb.Append(CommitLine(Watermark, Seq)).Append('\n');
            Io.WriteAtomic(_cfg.OutboxFile, sb.ToString());
        }

        public void CompactIfLarge()
        {
            try
            {
                var fi = new FileInfo(_cfg.OutboxFile);
                if (fi.Exists && fi.Length > 2 * 1024 * 1024 && (long)Pending * 400 < fi.Length) Compact();
            }
            catch (Exception ex) { Log.Write("Outbox clean-up failed (harmless): " + ex.Message); }
        }
    }

    /// <summary>Builds the IoT Hub message bodies.</summary>
    static class Envelope
    {
        /// <summary>How many of the waiting entries go into the next message: same type, in order, up to max.</summary>
        public static int GroupSize(List<Unit> pending, int max)
        {
            if (pending.Count == 0) return 0;
            int n = 1;
            while (n < pending.Count && n < max && pending[n].Type == pending[0].Type) n++;
            return n;
        }

        public static string Build(string deviceId, List<Unit> pending, int count, DateTime nowUtc)
        {
            var sb = new StringBuilder(120 + count * 110);
            sb.Append("{\"time\":").Append(Json.Str(Times.Iso(nowUtc)));
            sb.Append(",\"inputType\":").Append(Json.Str(pending[0].Type));
            sb.Append(",\"functions\":[");
            for (int i = 0; i < count; i++)
            {
                Unit u = pending[i];
                if (i > 0) sb.Append(',');
                sb.Append("{\"deviceId\":").Append(Json.Str(deviceId));
                sb.Append(",\"name\":").Append(Json.Str(u.Name));
                sb.Append(",\"value\":").Append(Json.Str(u.Value));
                sb.Append(",\"time\":").Append(Json.Str(Times.Iso(u.TimeUtc)));
                sb.Append('}');
            }
            sb.Append("]}");
            return sb.ToString();
        }

        public static string Heartbeat(string deviceId, DateTime nowUtc)
        {
            string t = Json.Str(Times.Iso(nowUtc));
            return "{\"time\":" + t + ",\"inputType\":\"Heartbeat\",\"functions\":[{\"deviceId\":" + Json.Str(deviceId) +
                   ",\"name\":\"\",\"value\":\"0\",\"time\":" + t + "}]}";
        }
    }
}
