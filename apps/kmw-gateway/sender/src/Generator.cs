using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace OptipeopleKmw.Sender
{
    /// <summary>One thing to send: an IoT Hub entry (ch "iot") or one list row (ch "row").</summary>
    sealed class Unit
    {
        public const string Iot = "iot", Row = "row";
        public const string State = "MachineState", Counter = "PartCounter";
        public const string PartsTable = "parts", BufferTable = "buffer";

        public long Seq;
        public string Ch;
        public string Type, Name, Value;   // iot
        public DateTime TimeUtc;           // iot: event time (UTC)
        public string Table, Key, Body;    // row: which list, its key value, the request body

        public string RowKey { get { return Table + "|" + Key; } }

        public string ToLine()
        {
            var sb = new StringBuilder(240);
            sb.Append("{\"seq\":").Append(Seq.ToString(CultureInfo.InvariantCulture));
            sb.Append(",\"ch\":").Append(Json.Str(Ch));
            if (Ch == Iot)
            {
                sb.Append(",\"type\":").Append(Json.Str(Type));
                sb.Append(",\"name\":").Append(Json.Str(Name));
                sb.Append(",\"value\":").Append(Json.Str(Value));
                sb.Append(",\"time\":").Append(Json.Str(Times.Iso(TimeUtc)));
            }
            else
            {
                sb.Append(",\"table\":").Append(Json.Str(Table));
                sb.Append(",\"key\":").Append(Json.Str(Key));
                sb.Append(",\"body\":").Append(Json.Str(Body));
            }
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
            u.Table = Json.GetStr(d, "table");
            u.Key = Json.GetStr(d, "key");
            u.Body = Json.GetStr(d, "body");
            DateTime t;
            string ts = Json.GetStr(d, "time");
            if (ts != null && DateTime.TryParse(ts, CultureInfo.InvariantCulture,
                    DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out t)) u.TimeUtc = t;
            return u;
        }
    }

    /// <summary>One step of a part's path as the sender saw it.</summary>
    sealed class Step
    {
        public string Where;
        public DateTimeOffset T;
        /// <summary>False for the first step of a part that was already there when the collector started: when it got there is unknown.</summary>
        public bool Known = true;
    }

    /// <summary>A physical part, as far as the sender knows it.</summary>
    sealed class KPart
    {
        public string Scan, Element = "", Order = "", Pos = "";
        public int Func = -1, H = -1, W = -1;
        public DateTimeOffset FirstSeen;
        /// <summary>Already on the line when the collector (re)started, or history otherwise unknown.</summary>
        public bool Initial;
        public string Where;
        /// <summary>Last real location (stays when the part is gone).</summary>
        public string LastLoc;
        public DateTimeOffset? EnteredBuffer, LeftBuffer, ArrivedStation, LeftLine, Complete;
        public int Station;
        /// <summary>Was first seen in the buffer as an initial part: buffer time is counted from FirstSeen (a lower bound).</summary>
        public bool InitialInBuffer;
        public bool BufferSeen;
        public bool Gone;
        public readonly List<Step> Path = new List<Step>();
        /// <summary>Model time of the last row prepared for this part (drives the 15 min refresh).</summary>
        public DateTimeOffset LastRowAsOf = DateTimeOffset.MinValue;

        public string Key { get { return Scan + "@" + FirstSeen.ToString("yyyyMMddHHmmss", CultureInfo.InvariantCulture); } }
    }

    static class Locs
    {
        public const string Gone = "gone";
        public static bool IsBuffer(string w) { return w != null && w.StartsWith("buffer:", StringComparison.Ordinal); }
        public static bool IsStation(string w) { return w != null && w.StartsWith("station:", StringComparison.Ordinal); }

        public static string Status(string w)
        {
            if (w == null) return "Unknown";
            if (w == Gone) return "Gone";
            if (w == "infeed") return "Infeed";
            if (w.StartsWith("carriage:", StringComparison.Ordinal) || w.StartsWith("bcarriage:", StringComparison.Ordinal)) return "Carriage";
            if (IsBuffer(w)) return "Buffer";
            if (IsStation(w)) return "Station";
            return "Unknown";
        }

        /// <summary>Station number 1..4 of station:S.P, or 0.</summary>
        public static int StationNo(string w)
        {
            if (!IsStation(w)) return 0;
            int dot = w.IndexOf('.');
            string s = dot < 0 ? w.Substring(8) : w.Substring(8, dot - 8);
            int n;
            return int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out n) ? n : 0;
        }
    }

    /// <summary>
    /// Turns the collector's events (in seq order) into IoT entries and list rows. Pure: no clock, no files.
    /// Time comes from the events and from Tick(limit). Everything it remembers is saved by StateStore, so a
    /// restart continues exactly where it stopped.
    ///
    ///   part_seen / part_moved / part_gone / element_complete -> part model -> VentisolKmwParts row per changed part
    ///   part enters the buffer (first time, not an initial part) -> +1 Ind
    ///   part arrives at a station (not an initial part)          -> +1 Ud   (station slots are never cleared)
    ///   PLC total "Vollstaendiges Element" increases by n        -> +n Element
    ///   PLC total "Einzelelement" increases by n                 -> +n Einzel
    ///   state bits -> MachineState Runtime (automatic, no fault) / Downtime
    ///   every SnapshotMinutes (UTC slots)                        -> VentisolKmwBuffer row
    ///   while a part is in the buffer, every RefreshMinutes      -> its row again (BufferMinutes stays current)
    /// Events at the same time are one group: the rows and the machine state are prepared once per group.
    /// </summary>
    sealed class Generator
    {
        public const int CIn = 0, COut = 1, CElement = 2, CSingle = 3;
        const int MaxCompleted = 5000;
        const int MaxPathSteps = 60;

        readonly SenderConfig _cfg;
        public readonly Dictionary<string, KPart> Parts = new Dictionary<string, KPart>(StringComparer.Ordinal);
        public readonly Dictionary<string, DateTimeOffset> Completed = new Dictionary<string, DateTimeOffset>(StringComparer.Ordinal);
        public readonly List<string> CompletedOrder = new List<string>();
        public readonly Dictionary<string, bool> States = new Dictionary<string, bool>(StringComparer.Ordinal);
        /// <summary>Running state from the state bits: -1 unknown, 0 Downtime, 1 Runtime; RunningSent = last one sent.</summary>
        public int Running = -1, RunningSent = -1;
        public int FillPercent = -1, FillFree = -1;
        public DateTimeOffset Clock = DateTimeOffset.MinValue;
        /// <summary>Next buffer snapshot slot in corrected (true) UTC, so slot keys stay on round 5 minutes.</summary>
        public DateTime NextSnapshotUtc = DateTime.MinValue;
        /// <summary>
        /// Last measured OptiCloud time minus PC time, seconds (set by the engine, kept in state.json). Added to every
        /// time sent once it exceeds SenderConfig.ClockCorrectMinSeconds. Not applied to PartKey (must stay stable).
        /// </summary>
        public double PcOffsetSec;
        public DateTime PcOffsetMeasuredUtc = DateTime.MinValue;

        /// <summary>The correction actually applied, seconds.</summary>
        public double Corr { get { return Math.Abs(PcOffsetSec) > _cfg.ClockCorrectMinSeconds ? PcOffsetSec : 0; } }
        DateTime Fix(DateTime utc) { return utc.AddSeconds(Corr); }
        DateTimeOffset? Fix(DateTimeOffset? t) { return t.HasValue && t.Value != DateTimeOffset.MinValue ? t.Value.AddSeconds(Corr) : t; }
        public long Seq;
        /// <summary>True once everything on the line got a row after output started.</summary>
        public bool Synced;

        // counter slot
        public long Slot = -1;
        public readonly int[] Cnt = new int[4];
        public readonly DateTimeOffset[] CntLast = new DateTimeOffset[4];
        /// <summary>Last value of each PLC total counter (from `counter` events); its increase is what is counted.</summary>
        public readonly Dictionary<string, long> Totals = new Dictionary<string, long>(StringComparer.Ordinal);
        /// <summary>Last PLC clock offset reported by the collector (`clock` events), seconds; NaN = none yet. Only logged.</summary>
        public double PlcOffsetSec = double.NaN;
        public readonly Dictionary<string, DateTime> LastCounterUtc = new Dictionary<string, DateTime>(StringComparer.Ordinal);

        // current group (not saved: a group always ends before the state is saved)
        bool _inGroup;
        DateTimeOffset _groupT;
        readonly HashSet<string> _dirty = new HashSet<string>(StringComparer.Ordinal);

        /// <summary>Events before this time update the model but produce nothing.</summary>
        public DateTimeOffset OutputFrom = DateTimeOffset.MinValue;
        /// <summary>Record of a part the sender never saw a part_seen for (collector's parts.json); may be null.</summary>
        public Func<string, Dictionary<string, object>> Lookup;

        // statistics (dry run, log)
        public int UnknownScans, RowsPrepared, Refreshes, Snapshots;

        public Generator(SenderConfig cfg) { _cfg = cfg; }

        bool Out(DateTimeOffset t) { return t >= OutputFrom; }

        // ------------------------------------------------------------------ events

        public void Apply(KEvent e, List<Unit> sink)
        {
            if (_inGroup && e.T != _groupT) EndGroup(sink);
            if (e.T > Clock)
            {
                AdvanceTo(e.T, true, sink);
                Clock = e.T;
            }
            if (!Synced && Out(e.T)) StartOutput(e.T, sink);
            _inGroup = true;
            _groupT = e.T;

            switch (e.Kind)
            {
                case "part_seen": PartSeen(e, sink); break;
                case "part_moved": PartMoved(e, sink); break;
                case "part_gone": PartGone(e, sink); break;
                case "element_complete": ElementComplete(e, sink); break;
                case "state":
                    {
                        string name = e.Str("name");
                        if (name.Length > 0) States[name] = e.Bool("value");
                        break;
                    }
                case "fill":
                    FillPercent = Int(e.Raw("percent"));
                    FillFree = Int(e.Raw("free"));
                    break;
                case "counter": TotalCounter(e, sink); break;
                case "clock":
                    {
                        double off;
                        if (double.TryParse(Convert.ToString(e.Raw("plcOffsetSec"), CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out off))
                            PlcOffsetSec = off;
                        break;
                    }
                // alarm, collector: not sent
            }
        }

        /// <summary>
        /// Ends the open group (rows of changed parts, machine state). Then, when limit is later than the model time,
        /// moves the model time there: counter slots that ended, buffer snapshots, refresh rows. wallNow only decides
        /// whether refreshes are worth it (not for history being caught up on).
        /// </summary>
        public void Tick(DateTimeOffset limit, DateTimeOffset wallNow, List<Unit> sink)
        {
            EndGroup(sink);
            if (limit > Clock)
            {
                AdvanceTo(limit, false, sink);
                Clock = limit;
            }
            if (!Synced && Out(Clock)) StartOutput(Clock, sink);
            EmitState(Clock, sink);
            EndRows(Clock, sink);

            if (Clock == DateTimeOffset.MinValue || (wallNow - Clock).TotalMinutes >= _cfg.RefreshMinutes) return;
            var due = new List<KPart>();
            foreach (KPart p in Parts.Values)
                if (!p.Gone && Locs.IsBuffer(p.Where) && (Clock - p.LastRowAsOf).TotalMinutes >= _cfg.RefreshMinutes) due.Add(p);
            due.Sort(delegate(KPart a, KPart b) { return string.CompareOrdinal(a.Scan, b.Scan); });
            foreach (KPart p in due)
            {
                EmitPartRow(p, Clock, sink);
                Refreshes++;
            }
        }

        /// <summary>Ends the open group, if any.</summary>
        public void EndGroup(List<Unit> sink)
        {
            if (!_inGroup) return;
            _inGroup = false;
            EmitState(_groupT, sink);
            EndRows(_groupT, sink);
        }

        /// <summary>
        /// First moment output is allowed (BackfillFrom reached): every part on the line gets a row, and the machine
        /// state as it was at BackfillFrom is sent (it may have been set long before, during the replay).
        /// </summary>
        void StartOutput(DateTimeOffset t, List<Unit> sink)
        {
            Synced = true;
            foreach (KPart p in Parts.Values) _dirty.Add(p.Scan);
            if (Running >= 0 && Running != RunningSent && OutputFrom > DateTimeOffset.MinValue && OutputFrom <= t)
            {
                RunningSent = Running;
                EmitIot(sink, Unit.State, "state", Running == 1 ? "Runtime" : "Downtime", Fix(OutputFrom.UtcDateTime));
            }
        }

        void EndRows(DateTimeOffset asOf, List<Unit> sink)
        {
            if (_dirty.Count == 0) return;
            var list = new List<string>(_dirty);
            list.Sort(StringComparer.Ordinal);
            _dirty.Clear();
            foreach (string scan in list)
            {
                KPart p;
                if (!Parts.TryGetValue(scan, out p)) continue;
                EmitPartRow(p, asOf, sink);
                if (p.Gone) Parts.Remove(scan);
            }
        }

        void EmitState(DateTimeOffset t, List<Unit> sink)
        {
            if (States.Count > 0)
            {
                bool auto = false, fault = false;
                bool v;
                foreach (string n in _cfg.AutoStates) if (States.TryGetValue(n, out v) && v) auto = true;
                foreach (string n in _cfg.FaultStates) if (States.TryGetValue(n, out v) && v) fault = true;
                Running = auto && !fault ? 1 : 0;
            }
            if (Running < 0 || Running == RunningSent || !Out(t) || t == DateTimeOffset.MinValue) return;
            RunningSent = Running;
            EmitIot(sink, Unit.State, "state", Running == 1 ? "Runtime" : "Downtime", Fix(t.UtcDateTime));
        }

        void AdvanceTo(DateTimeOffset t, bool strict, List<Unit> sink)
        {
            long slotTicks = _cfg.BucketSeconds * TimeSpan.TicksPerSecond;
            if (Slot >= 0 && (Slot + 1) * slotTicks <= t.UtcTicks) FlushCounters(sink);

            long snapTicks = _cfg.SnapshotMinutes * TimeSpan.TicksPerMinute;
            long corrTicks = (long)(Corr * TimeSpan.TicksPerSecond);
            if (NextSnapshotUtc == DateTime.MinValue)
            {
                long ticks = (t.UtcTicks + corrTicks + snapTicks - 1) / snapTicks * snapTicks;
                NextSnapshotUtc = new DateTime(ticks, DateTimeKind.Utc);
            }
            // The slot is a round time on the corrected clock; it is due when the PC clock reaches slot - correction.
            while (true)
            {
                DateTime pcSlot = NextSnapshotUtc.AddTicks(-corrTicks);
                if (strict ? pcSlot >= t.UtcDateTime : pcSlot > t.UtcDateTime) break;
                EndGroup(sink);
                var at = new DateTimeOffset(pcSlot);
                if (Out(at)) EmitBufferRow(NextSnapshotUtc, at, sink);
                NextSnapshotUtc = NextSnapshotUtc.AddTicks(snapTicks);
            }
        }

        // ------------------------------------------------------------------ parts

        void PartSeen(KEvent e, List<Unit> sink)
        {
            string scan = e.Str("scan");
            if (scan.Length == 0) return;
            KPart p;
            if (Parts.TryGetValue(scan, out p) && !p.Gone)
            {
                // Seen again without having gone (collector state lost): keep the part, take the record and place.
                FillRecord(p, e.D);
                string w = e.Str("where");
                if (w.Length > 0 && w != p.Where) Move(p, w, e.T, sink);
                _dirty.Add(scan);
                return;
            }
            if (p != null) { EndRowsFor(p, sink); }
            p = new KPart();
            p.Scan = scan;
            p.FirstSeen = e.T;
            p.Initial = e.Bool("initial");
            FillRecord(p, e.D);
            string where = e.Str("where");
            if (where.Length == 0) where = "infeed";
            p.Path.Add(new Step { Where = where, T = e.T, Known = !p.Initial });
            Place(p, where, e.T, p.Initial, sink);
            DateTimeOffset c;
            if (p.Element.Length > 0 && Completed.TryGetValue(p.Element, out c)) p.Complete = c;
            Parts[scan] = p;
            _dirty.Add(scan);
        }

        /// <summary>A part that went and came back under the same Scan_ID within one group: send the old one first.</summary>
        void EndRowsFor(KPart p, List<Unit> sink)
        {
            if (_dirty.Remove(p.Scan)) EmitPartRow(p, _groupT, sink);
            Parts.Remove(p.Scan);
        }

        void PartMoved(KEvent e, List<Unit> sink)
        {
            string scan = e.Str("scan");
            string to = e.Str("to");
            if (scan.Length == 0 || to.Length == 0) return;
            if (to == Locs.Gone) { PartGone(e, sink); return; }
            KPart p = GetOrRecover(scan, e.Str("from"), e.T);
            if (p.Where == to) return;
            Move(p, to, e.T, sink);
            _dirty.Add(scan);
        }

        void Move(KPart p, string to, DateTimeOffset t, List<Unit> sink)
        {
            p.Path.Add(new Step { Where = to, T = t });
            Place(p, to, t, false, sink);
        }

        void PartGone(KEvent e, List<Unit> sink)
        {
            string scan = e.Str("scan");
            if (scan.Length == 0) return;
            KPart p = GetOrRecover(scan, e.Str("from"), e.T);
            if (p.Gone) return;
            string from = p.Where;
            // From a station this only comes when the slot is overwritten by the next part ("overwritten": true):
            // LeftLine is then "no later than". Ud was counted at the arrival.
            if (Locs.IsBuffer(from) && !p.LeftBuffer.HasValue) p.LeftBuffer = e.T;
            p.LeftLine = e.T;
            p.Path.Add(new Step { Where = Locs.Gone, T = e.T });
            p.Where = Locs.Gone;
            p.Gone = true;
            _dirty.Add(scan);
        }

        void ElementComplete(KEvent e, List<Unit> sink)
        {
            string el = e.Str("element");
            if (el.Length == 0 || el == "0") return;
            DateTimeOffset c;
            if (!Completed.TryGetValue(el, out c))
            {
                // "time" = the PLC time corrected to the PC clock (plcTime is raw PLC UTC, about 200 s fast); else the poll time.
                if (!Times.TryParse(e.Str("time"), out c)) c = e.T;
                Completed[el] = c;
                CompletedOrder.Add(el);
                if (CompletedOrder.Count > MaxCompleted)
                {
                    Completed.Remove(CompletedOrder[0]);
                    CompletedOrder.RemoveAt(0);
                }
            }
            foreach (KPart p in Parts.Values)
                if (!p.Complete.HasValue && p.Element == el) { p.Complete = c; _dirty.Add(p.Scan); }
        }

        /// <summary>
        /// A PLC total counter changed: its increase goes to Element / Einzel. The first value seen, a decrease or an
        /// implausible jump only set the baseline.
        /// </summary>
        void TotalCounter(KEvent e, List<Unit> sink)
        {
            string name = e.Str("name");
            int idx = name == _cfg.ElementTotalName ? CElement : name == _cfg.SingleTotalName ? CSingle : -1;
            if (idx < 0) return;
            long total = Json.GetLong(e.D, "total", -1);
            if (total < 0) return;
            long old;
            bool had = Totals.TryGetValue(name, out old);
            Totals[name] = total;
            if (!had || total <= old || total - old > _cfg.MaxCounterDelta) return;
            for (long i = old; i < total; i++) Inc(idx, e.T, sink);
        }

        /// <summary>Sets the location and the stage times it implies. unknownTime: the part was already there.</summary>
        void Place(KPart p, string where, DateTimeOffset t, bool unknownTime, List<Unit> sink)
        {
            string prev = p.Where;
            bool prevBuf = Locs.IsBuffer(prev), nowBuf = Locs.IsBuffer(where);
            if (nowBuf && !prevBuf)
            {
                if (unknownTime) { if (prev == null) p.InitialInBuffer = true; }
                else if (!p.BufferSeen) { p.EnteredBuffer = t; Inc(CIn, t, sink); }
                p.BufferSeen = true;
            }
            // LeftBuffer = the first time the part is seen outside the buffer.
            if (prevBuf && !nowBuf && !p.LeftBuffer.HasValue) p.LeftBuffer = t;
            if (Locs.IsStation(where))
            {
                p.Station = Locs.StationNo(where);
                if (!Locs.IsStation(prev) && !unknownTime)
                {
                    // Station slots are never cleared, so the arrival is what shows a part left the line: Ud +1.
                    p.ArrivedStation = t;
                    Inc(COut, t, sink);
                }
            }
            p.Where = where;
            if (where != Locs.Gone) p.LastLoc = where;
        }

        /// <summary>A part known only from a move/gone (its part_seen was before the oldest event file): history unknown.</summary>
        KPart GetOrRecover(string scan, string from, DateTimeOffset t)
        {
            KPart p;
            if (Parts.TryGetValue(scan, out p)) return p;
            UnknownScans++;
            p = new KPart();
            p.Scan = scan;
            p.Initial = true;
            p.FirstSeen = t;
            Dictionary<string, object> rec = Lookup != null ? Lookup(scan) : null;
            if (rec != null)
            {
                FillRecord(p, rec);
                DateTimeOffset fs;
                if (Times.TryParse(Json.GetStr(rec, "firstSeen"), out fs)) p.FirstSeen = fs;
                if (string.IsNullOrEmpty(from)) from = Json.GetStr(rec, "where");
            }
            if (!string.IsNullOrEmpty(from) && from != Locs.Gone)
            {
                p.Path.Add(new Step { Where = from, T = p.FirstSeen, Known = false });
                Place(p, from, t, true, null);
            }
            DateTimeOffset c;
            if (p.Element.Length > 0 && Completed.TryGetValue(p.Element, out c)) p.Complete = c;
            Parts[scan] = p;
            return p;
        }

        static void FillRecord(KPart p, Dictionary<string, object> d)
        {
            string s;
            s = Json.GetStr(d, "element"); if (!string.IsNullOrEmpty(s)) p.Element = s.Trim();
            s = Json.GetStr(d, "order"); if (!string.IsNullOrEmpty(s)) p.Order = s.Trim();
            s = Json.GetStr(d, "pos"); if (!string.IsNullOrEmpty(s)) p.Pos = s.Trim();
            int n;
            n = Int(Raw(d, "func")); if (n >= 0) p.Func = n;
            n = Int(Raw(d, "h")); if (n >= 0) p.H = n;
            n = Int(Raw(d, "w")); if (n >= 0) p.W = n;
        }

        static object Raw(Dictionary<string, object> d, string k)
        {
            object v;
            return d != null && d.TryGetValue(k, out v) ? v : null;
        }

        static int Int(object v)
        {
            if (v == null) return -1;
            double d;
            string s = Convert.ToString(v, CultureInfo.InvariantCulture).Trim();
            if (!double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out d) || d < 0 || d > int.MaxValue) return -1;
            return (int)Math.Round(d);
        }

        // ------------------------------------------------------------------ counters

        void Inc(int idx, DateTimeOffset t, List<Unit> sink)
        {
            long slot = t.UtcTicks / (_cfg.BucketSeconds * TimeSpan.TicksPerSecond);
            if (Slot >= 0 && slot != Slot) FlushCounters(sink);
            Slot = slot;
            Cnt[idx]++;
            if (Cnt[idx] == 1 || t > CntLast[idx]) CntLast[idx] = t;
        }

        void FlushCounters(List<Unit> sink)
        {
            string[] names = { _cfg.CounterIn, _cfg.CounterOut, _cfg.CounterElement, _cfg.CounterSingle };
            for (int i = 0; i < names.Length; i++)
            {
                if (Cnt[i] > 0 && !string.IsNullOrEmpty(names[i]) && Out(CntLast[i]))
                {
                    // OptiCloud may drop two entries of one counter with the same time; one second apart is the proven gap.
                    DateTime t = Fix(CntLast[i].UtcDateTime);
                    DateTime last;
                    if (LastCounterUtc.TryGetValue(names[i], out last) && t < last.AddSeconds(1)) t = last.AddSeconds(1);
                    LastCounterUtc[names[i]] = t;
                    EmitIot(sink, Unit.Counter, names[i], Cnt[i].ToString(CultureInfo.InvariantCulture), t);
                }
                Cnt[i] = 0;
            }
            Slot = -1;
        }

        void EmitIot(List<Unit> sink, string type, string name, string value, DateTime utc)
        {
            if (sink == null) return;
            sink.Add(new Unit { Seq = ++Seq, Ch = Unit.Iot, Type = type, Name = name, Value = value, TimeUtc = DateTime.SpecifyKind(utc, DateTimeKind.Utc) });
        }

        // ------------------------------------------------------------------ rows

        /// <summary>Minutes in the buffer as of asOf; -1 when unknown.</summary>
        public static int BufferMinutes(KPart p, DateTimeOffset asOf)
        {
            DateTimeOffset? start = p.EnteredBuffer;
            if (!start.HasValue && p.InitialInBuffer) start = p.FirstSeen;
            DateTimeOffset? end = Locs.IsBuffer(p.Where) ? asOf : p.LeftBuffer;
            if (!start.HasValue || !end.HasValue) return -1;
            double m = (end.Value - start.Value).TotalMinutes;
            return m < 0 ? 0 : (int)Math.Floor(m);
        }

        public static string PathText(KPart p) { return PathText(p, 0); }

        /// <summary>The path as text; times are the part's local clock plus corrSec.</summary>
        public static string PathText(KPart p, double corrSec)
        {
            var steps = p.Path;
            var sb = new StringBuilder(steps.Count * 24);
            DateTime prevDate = DateTime.MinValue;
            for (int i = 0; i < steps.Count; i++)
            {
                if (steps.Count > MaxPathSteps && i == 1)
                {
                    sb.Append(" > ...");
                    i = steps.Count - (MaxPathSteps - 1);
                    prevDate = DateTime.MinValue;
                }
                Step s = steps[i];
                if (i > 0) sb.Append(" > ");
                if (!s.Known)
                {
                    sb.Append(Locs.IsBuffer(s.Where) ? "(already in buffer at start) " : "(already on the line at start) ").Append(s.Where);
                }
                else
                {
                    sb.Append(s.Where).Append(' ');
                    DateTimeOffset st = s.T.AddSeconds(corrSec);
                    DateTime d = st.DateTime.Date;
                    bool withDate = i > 0 && (prevDate == DateTime.MinValue || d != prevDate);
                    sb.Append(st.ToString(withDate ? "MM-dd HH:mm" : "HH:mm", CultureInfo.InvariantCulture));
                }
                prevDate = s.T.AddSeconds(corrSec).DateTime.Date;
            }
            return sb.ToString();
        }

        /// <summary>One row of VentisolKmwParts (README "What the sender sends", item 2).</summary>
        public string PartRowBody(KPart p, DateTimeOffset asOf)
        {
            var r = new RowWriter(_cfg.SendEmptyAsNull);
            r.Str("PartKey", p.Key);
            r.Str("ScanId", p.Scan);
            r.Str("ElementBarcode", ElementBarcode(p.Scan));
            r.Str("ElementId", p.Element);
            r.IntText("OrderNo", p.Order);
            r.IntText("OrderPos", p.Pos);
            r.Int("Function", p.Func);
            r.Str("PartType", PartType(p.Func));
            r.Int("HeightMm", p.H);
            r.Int("WidthMm", p.W);
            r.Str("Status", Locs.Status(p.Where));
            r.Str("Location", p.LastLoc);
            r.Time("FirstSeen", Fix(p.FirstSeen));
            r.Time("EnteredBuffer", Fix(p.EnteredBuffer));
            r.Time("ElementComplete", Fix(p.Complete));
            r.Time("LeftBuffer", Fix(p.LeftBuffer));
            r.Time("ArrivedStation", Fix(p.ArrivedStation));
            r.Int("Station", p.Station > 0 ? p.Station : -1);
            r.Time("LeftLine", Fix(p.LeftLine));
            r.Int("BufferMinutes", BufferMinutes(p, asOf));
            r.Str("Path", PathText(p, Corr));
            r.Str("MachineId", _cfg.MachineId);
            return r.Done();
        }

        void EmitPartRow(KPart p, DateTimeOffset asOf, List<Unit> sink)
        {
            p.LastRowAsOf = asOf;
            if (sink == null || !Out(asOf)) return;
            RowsPrepared++;
            sink.Add(new Unit { Seq = ++Seq, Ch = Unit.Row, Table = Unit.PartsTable, Key = p.Key, Body = PartRowBody(p, asOf) });
        }

        /// <summary>One row of VentisolKmwBuffer for the slot (README item 3). Counts come from the part model, fill from the last fill event.</summary>
        public string BufferRowBody(DateTime slotUtc, DateTimeOffset asOf)
        {
            int parts = 0, over4 = 0, over24 = 0, oldest = -1;
            string oldestOrder = "";
            var elements = new HashSet<string>(StringComparer.Ordinal);
            var orders = new HashSet<string>(StringComparer.Ordinal);
            var list = new List<KPart>(Parts.Values);
            list.Sort(delegate(KPart a, KPart b) { return string.CompareOrdinal(a.Scan, b.Scan); });
            foreach (KPart p in list)
            {
                if (p.Gone || !Locs.IsBuffer(p.Where)) continue;
                parts++;
                if (p.Element.Length > 0) elements.Add(p.Element);
                if (p.Order.Length > 0) orders.Add(p.Order);
                int m = BufferMinutes(p, asOf);
                if (m >= 240) over4++;
                if (m >= 1440) over24++;
                if (m > oldest) { oldest = m; oldestOrder = p.Order; }
            }
            var r = new RowWriter(_cfg.SendEmptyAsNull);
            r.Str("Time", Times.Iso(slotUtc));
            r.Int("PercentOccupied", FillPercent);
            r.Int("FreeCompartments", FillFree);
            r.Int("Parts", parts);
            r.Int("Elements", elements.Count);
            r.Int("Orders", orders.Count);
            r.Int("OldestPartMinutes", oldest);
            r.IntText("OldestOrderNo", oldestOrder);
            r.Int("PartsOver4h", over4);
            r.Int("PartsOver24h", over24);
            r.Str("MachineId", _cfg.MachineId);
            return r.Done();
        }

        void EmitBufferRow(DateTime slotUtc, DateTimeOffset asOf, List<Unit> sink)
        {
            if (sink == null) return;
            Snapshots++;
            sink.Add(new Unit { Seq = ++Seq, Ch = Unit.Row, Table = Unit.BufferTable, Key = Times.Iso(slotUtc), Body = BufferRowBody(slotUtc, asOf) });
        }

        /// <summary>First 12 digits of a 14-digit Scan_ID (the element barcode the stations scan); "" otherwise.</summary>
        public static string ElementBarcode(string scan)
        {
            if (scan == null || scan.Length != 14) return "";
            foreach (char c in scan) if (c < '0' || c > '9') return "";
            return scan.Substring(0, 12);
        }

        public string PartType(int func)
        {
            string t;
            if (func >= 0 && _cfg.PartTypes.TryGetValue(func.ToString(CultureInfo.InvariantCulture), out t)) return t;
            return "Unknown";
        }
    }

    /// <summary>Builds {"values":{...}}. An empty value is left out, or sent as null when SendEmptyAsNull.</summary>
    sealed class RowWriter
    {
        readonly StringBuilder _sb = new StringBuilder(600);
        readonly bool _nulls;
        bool _first = true;

        public RowWriter(bool sendEmptyAsNull)
        {
            _nulls = sendEmptyAsNull;
            _sb.Append("{\"values\":{");
        }

        void Name(string n)
        {
            if (!_first) _sb.Append(',');
            _first = false;
            _sb.Append(Json.Str(n)).Append(':');
        }

        void Empty(string n) { if (_nulls) { Name(n); _sb.Append("null"); } }

        public void Str(string n, string v)
        {
            if (string.IsNullOrEmpty(v)) { Empty(n); return; }
            Name(n);
            _sb.Append(Json.Str(v));
        }

        /// <summary>A count or measure; negative = unknown.</summary>
        public void Int(string n, long v)
        {
            if (v < 0) { Empty(n); return; }
            Name(n);
            _sb.Append(v.ToString(CultureInfo.InvariantCulture));
        }

        /// <summary>A number held as text (order, position): sent as a number when it is one, else left empty.</summary>
        public void IntText(string n, string v)
        {
            long x;
            if (!string.IsNullOrEmpty(v) && long.TryParse(v.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out x)) Int(n, x);
            else Empty(n);
        }

        public void Time(string n, DateTimeOffset? t)
        {
            if (!t.HasValue || t.Value == DateTimeOffset.MinValue) { Empty(n); return; }
            Name(n);
            _sb.Append(Json.Str(Times.Iso(t.Value)));
        }

        public string Done()
        {
            _sb.Append("}}");
            return _sb.ToString();
        }
    }
}
