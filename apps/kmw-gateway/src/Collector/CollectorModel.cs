using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace OptipeopleKmw
{
    /// <summary>The element record of one physical part as read from a slot.</summary>
    sealed class PartRecord
    {
        public string Scan, Order, Pos, Element;
        public int Func = -1, H = -1, W = -1, Side = -1, Sashes = -1;
    }

    /// <summary>One entry of DB_Puffer_Vollstaendige_Elemente.Element[i].</summary>
    sealed class CompleteEntry
    {
        public int Index;
        public string Element;
        public int Func = -1;
        public int[] Fachs = new int[0];
        public string PlcTime;   // yyyy-MM-ddTHH:mm:ss.fff, PLC clock as read (UTC, runs ahead); null for a dummy date
    }

    /// <summary>What one poll read. Pure data; built by SnapshotReader (or by a test).</summary>
    sealed class Snapshot
    {
        public DateTime Time;
        /// <summary>
        /// Scan_ID per location: "" = empty slot, null = could not be read this poll, no key = not read this poll
        /// (buffer slots are read only every BufferPollMs; the tracker keeps their last value meanwhile).
        /// </summary>
        public readonly Dictionary<string, string> Scans = new Dictionary<string, string>(StringComparer.Ordinal);
        /// <summary>Full record per location, only for the slots whose record was read this poll.</summary>
        public readonly Dictionary<string, PartRecord> Records = new Dictionary<string, PartRecord>(StringComparer.Ordinal);
        public readonly Dictionary<string, bool> States = new Dictionary<string, bool>(StringComparer.Ordinal);
        public readonly Dictionary<string, long> Counters = new Dictionary<string, long>(StringComparer.Ordinal);
        public readonly Dictionary<string, int> Alarms = new Dictionary<string, int>(StringComparer.Ordinal);
        public int FillPercent = -1, FillFree = -1;
        /// <summary>null when the list was not read this poll.</summary>
        public List<CompleteEntry> Complete;
        /// <summary>PLC clock (DB_Allgemein.Betriebszeit.Datum_Uhrzeit_DTL, UTC) and the PC clock in UTC at the moment
        /// it was read; MinValue when not read this poll.</summary>
        public DateTime PlcClock = DateTime.MinValue, PcUtc = DateTime.MinValue;

        public Snapshot(DateTime time)
        {
            Time = time;
        }

        /// <summary>A snapshot with every slot read and empty (tests fill in what they need).</summary>
        public static Snapshot AllEmpty(DateTime time)
        {
            var s = new Snapshot(time);
            foreach (SlotDef d in NodeMap.Slots) s.Scans[d.Loc] = "";
            return s;
        }

        public static bool IsEmptyScan(string scan)
        {
            if (scan == null) return true;
            string t = scan.Trim();
            if (t.Length == 0) return true;
            foreach (char c in t) if (c != '0') return false;
            return true;   // "0", "00000000000000"
        }
    }

    /// <summary>
    /// One collector event (README "Events the collector writes"). Fields keep their insertion order; seq is
    /// assigned by the store when the event is appended.
    /// </summary>
    sealed class Ev
    {
        public const string PartSeen = "part_seen", PartMoved = "part_moved", PartGone = "part_gone",
            ElementComplete = "element_complete", State = "state", Counter = "counter", Fill = "fill",
            Alarm = "alarm", Clock = "clock", Collector = "collector";

        public long Seq;
        public DateTime T;
        public string Kind;
        public readonly List<KeyValuePair<string, object>> Fields = new List<KeyValuePair<string, object>>();

        public Ev(DateTime t, string kind)
        {
            T = t;
            Kind = kind;
        }

        public Ev Set(string name, object value)
        {
            Fields.Add(new KeyValuePair<string, object>(name, value));
            return this;
        }

        public object Get(string name)
        {
            foreach (KeyValuePair<string, object> kv in Fields) if (kv.Key == name) return kv.Value;
            return null;
        }

        /// <summary>The full line as written to events/yyyy-MM-dd.jsonl.</summary>
        public string ToJson()
        {
            var sb = new StringBuilder(160);
            sb.Append("{\"seq\":").Append(Seq.ToString(CultureInfo.InvariantCulture));
            sb.Append(",\"t\":").Append(Json.Str(Json.Time(T)));
            sb.Append(",\"kind\":").Append(Json.Str(Kind));
            AppendFields(sb);
            sb.Append('}');
            return sb.ToString();
        }

        /// <summary>The event without seq and t (used by the tests to compare exact content).</summary>
        public string Body()
        {
            var sb = new StringBuilder(120);
            sb.Append("{\"kind\":").Append(Json.Str(Kind));
            AppendFields(sb);
            sb.Append('}');
            return sb.ToString();
        }

        void AppendFields(StringBuilder sb)
        {
            foreach (KeyValuePair<string, object> kv in Fields)
            {
                sb.Append(',').Append(Json.Str(kv.Key)).Append(':');
                AppendValue(sb, kv.Value);
            }
        }

        static void AppendValue(StringBuilder sb, object v)
        {
            if (v == null) { sb.Append("null"); return; }
            if (v is string) { sb.Append(Json.Str((string)v)); return; }
            if (v is bool) { sb.Append((bool)v ? "true" : "false"); return; }
            if (v is double || v is float)
            {
                double d = Convert.ToDouble(v, CultureInfo.InvariantCulture);
                if (double.IsNaN(d) || double.IsInfinity(d)) sb.Append("null");
                else sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
                return;
            }
            if (v is int || v is long || v is short || v is ushort || v is uint || v is byte)
            {
                sb.Append(Convert.ToInt64(v, CultureInfo.InvariantCulture).ToString(CultureInfo.InvariantCulture));
                return;
            }
            if (v is IEnumerable)
            {
                sb.Append('[');
                bool first = true;
                foreach (object o in (IEnumerable)v)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    AppendValue(sb, o);
                }
                sb.Append(']');
                return;
            }
            sb.Append(Json.Str(Convert.ToString(v, CultureInfo.InvariantCulture)));
        }
    }

    /// <summary>One step of a part's path.</summary>
    sealed class PathStep
    {
        public string Where;
        public DateTime T;
        public PathStep(string where, DateTime t) { Where = where; T = t; }
    }

    /// <summary>A physical part currently on the line (kept in parts.json).</summary>
    sealed class Part
    {
        public string Scan;
        public PartRecord Rec = new PartRecord();
        public DateTime FirstSeen;
        /// <summary>True when the part was already there at a (re)start: its real entry time is unknown.</summary>
        public bool Initial;
        public string Where;
        public DateTime Since;              // time it came to its current location
        public DateTime EnteredBuffer = DateTime.MinValue;
        public DateTime Complete = DateTime.MinValue;   // PC time its element became complete
        public string CompletePlc;          // PLC timestamp of that (raw)
        public DateTime LeftBuffer = DateTime.MinValue; // first time seen outside the buffer after entering it
        public string BufferLoc;            // last buffer slot it was in (its copy there may linger ~10 s)
        public DateTime StaleSince = DateTime.MinValue; // in memory only: seen only in its old buffer slot since
        public int Missing;                 // consecutive polls without it
        public DateTime MissingSince = DateTime.MinValue;
        public readonly List<PathStep> Path = new List<PathStep>();
    }
}
