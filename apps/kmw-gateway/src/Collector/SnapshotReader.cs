using System;
using System.Collections.Generic;
using System.Globalization;

namespace OptipeopleKmw
{
    /// <summary>Thrown when the PLC connection fails during a poll; the caller reconnects.</summary>
    sealed class ReadFailedException : Exception
    {
        public ReadFailedException(Exception inner) : base(inner.Message, inner) { }
    }

    /// <summary>
    /// Builds snapshots from the PLC. READ ONLY: the only call it makes is INodeReader.Read. Reads in batches of
    /// at most BatchSize nodes.
    /// </summary>
    sealed class SnapshotReader
    {
        readonly INodeReader _reader;
        readonly int _batch;
        /// <summary>Log lines from the last call (record mismatches and the like).</summary>
        public readonly List<string> Messages = new List<string>();

        public SnapshotReader(INodeReader reader, int batchSize)
        {
            _reader = reader;
            _batch = Math.Max(1, Math.Min(100, batchSize));
        }

        /// <summary>
        /// One poll: transport slots + state every time, buffer slots when readBuffer; records for unknown Scan_IDs
        /// (asked from the tracker); complete-elements list and PLC clock when readLists.
        /// </summary>
        public Snapshot Poll(Tracker tracker, DateTime now, bool readBuffer, bool readLists)
        {
            Messages.Clear();
            var s = new Snapshot(now);
            ReadSlotsAndState(s, readBuffer);
            ReadRecords(s, tracker.LocsNeedingRecords(s));
            if (readLists) ReadLists(s);
            return s;
        }

        object[] Read(List<string> ids)
        {
            var result = new object[ids.Count];
            for (int start = 0; start < ids.Count; start += _batch)
            {
                int n = Math.Min(_batch, ids.Count - start);
                List<string> part = ids.GetRange(start, n);
                object[] values;
                try { values = _reader.Read(part); }
                catch (Exception ex) { throw new ReadFailedException(ex); }
                if (values == null || values.Length != n)
                    throw new ReadFailedException(new InvalidOperationException("Read returned " + (values == null ? "null" : values.Length.ToString(CultureInfo.InvariantCulture)) + " values for " + n + " nodes"));
                Array.Copy(values, 0, result, start, n);
            }
            return result;
        }

        public void ReadSlotsAndState(Snapshot s, bool readBuffer)
        {
            List<SlotDef> slots = readBuffer ? NodeMap.Slots : NodeMap.TransportSlots;
            var ids = new List<string>(400);
            foreach (SlotDef d in slots) ids.Add(d.ScanNode);
            foreach (ValueDef d in NodeMap.States) ids.Add(d.Node);
            foreach (ValueDef d in NodeMap.Counters) ids.Add(d.Node);
            ids.Add(NodeMap.FillPercent.Node);
            ids.Add(NodeMap.FillFree.Node);
            foreach (ValueDef d in NodeMap.Alarms) ids.Add(d.Node);

            object[] v = Read(ids);
            int i = 0;
            foreach (SlotDef d in slots) s.Scans[d.Loc] = Val.Str(v[i++]);
            foreach (ValueDef d in NodeMap.States) { object b = v[i++]; if (b is bool) s.States[d.Name] = (bool)b; }
            foreach (ValueDef d in NodeMap.Counters) { long n; if (Val.TryLong(v[i++], out n)) s.Counters[d.Name] = n; }
            s.FillPercent = Val.Int(v[i++]);
            s.FillFree = Val.Int(v[i++]);
            foreach (ValueDef d in NodeMap.Alarms) { long n; if (Val.TryLong(v[i++], out n)) s.Alarms[d.Name] = (int)(n & 0xFFFF); }
        }

        /// <summary>Reads the full record of the given slots; a record whose Scan_ID no longer matches is dropped (retried next poll).</summary>
        public void ReadRecords(Snapshot s, List<string> locs)
        {
            if (locs.Count == 0) return;
            var ids = new List<string>(locs.Count * NodeMap.RecordMembers.Length);
            foreach (string loc in locs)
                foreach (string m in NodeMap.RecordMembers) ids.Add(NodeMap.Member(NodeMap.SlotByLoc[loc].Prefix, m));
            object[] v = Read(ids);
            int i = 0;
            foreach (string loc in locs)
            {
                var r = new PartRecord();
                r.Scan = Val.Str(v[i++]);
                r.Order = Val.Str(v[i++]);
                r.Pos = Val.Str(v[i++]);
                r.Element = Val.Str(v[i++]);
                r.Sashes = Val.Int(v[i++]);
                r.Func = Val.Int(v[i++]);
                r.H = Val.Int(v[i++]);
                r.W = Val.Int(v[i++]);
                r.Side = Val.Int(v[i++]);
                string expected;
                s.Scans.TryGetValue(loc, out expected);
                if (r.Scan == null || expected == null || r.Scan.Trim() != expected.Trim())
                {
                    Messages.Add("Record at " + loc + " changed while reading (" + expected + " -> " + r.Scan + "); retrying next poll");
                    continue;
                }
                if (r.Order != null) r.Order = r.Order.Trim();
                if (r.Pos != null) r.Pos = r.Pos.Trim();
                if (r.Element != null) r.Element = r.Element.Trim();
                r.Scan = r.Scan.Trim();
                s.Records[loc] = r;
            }
        }

        /// <summary>Complete-elements list and the PLC clock.</summary>
        public void ReadLists(Snapshot s)
        {
            var ids = new List<string>(700);
            for (int e = 0; e < NodeMap.CompleteEntries; e++)
            {
                string p = NodeMap.CompleteEntry(e);
                ids.Add(NodeMap.Member(p, "Element_ID"));
                ids.Add(NodeMap.Member(p, "Funktionsnummer"));
                for (int f = 0; f < NodeMap.CompleteFachs; f++) ids.Add(NodeMap.Member(p, "Fachnummer") + "[" + f.ToString(CultureInfo.InvariantCulture) + "]");
                AddDtl(ids, NodeMap.Member(p, "Zeitstempel"));
            }
            int clockAt = ids.Count;
            AddDtl(ids, NodeMap.ClockDtl);

            DateTime before = DateTime.UtcNow;
            object[] v = Read(ids);
            DateTime after = DateTime.UtcNow;
            int i = 0;
            var complete = new List<CompleteEntry>();
            for (int e = 0; e < NodeMap.CompleteEntries; e++)
            {
                var c = new CompleteEntry { Index = e };
                c.Element = Val.Str(v[i++]);
                c.Func = Val.Int(v[i++]);
                var fachs = new List<int>();
                for (int f = 0; f < NodeMap.CompleteFachs; f++) { int n = Val.Int(v[i++]); if (n > 0) fachs.Add(n); }
                c.Fachs = fachs.ToArray();
                c.PlcTime = Val.Dtl(v, i);
                i += NodeMap.DtlMembers.Length;
                if (c.Element != null) c.Element = c.Element.Trim();
                complete.Add(c);
            }
            s.Complete = complete;
            DateTime plc;
            if (Val.DtlDate(v, clockAt, out plc))
            {
                s.PlcClock = plc;
                // The clock is in the last batch; take the PC time in the middle of the call (good to well under 1 s).
                s.PcUtc = before.AddTicks((after - before).Ticks / 2);
            }
        }

        static void AddDtl(List<string> ids, string dtlNode)
        {
            foreach (string m in NodeMap.DtlMembers) ids.Add(NodeMap.DtlMember(dtlNode, m));
        }
    }

    /// <summary>Converts values returned by INodeReader. Anything unexpected (a NodeError, null) counts as unreadable.</summary>
    static class Val
    {
        public static string Str(object v)
        {
            return v as string;
        }

        public static bool TryLong(object v, out long n)
        {
            n = 0;
            if (v is bool || v is string || v == null) return false;
            if (v is byte || v is sbyte || v is short || v is ushort || v is int || v is uint || v is long)
            {
                n = Convert.ToInt64(v, CultureInfo.InvariantCulture);
                return true;
            }
            if (v is ulong) { ulong u = (ulong)v; if (u > long.MaxValue) return false; n = (long)u; return true; }
            if (v is float || v is double)
            {
                double d = Convert.ToDouble(v, CultureInfo.InvariantCulture);
                if (double.IsNaN(d) || double.IsInfinity(d)) return false;
                n = (long)Math.Round(d);
                return true;
            }
            return false;
        }

        /// <summary>Integer value, or -1 when unreadable.</summary>
        public static int Int(object v)
        {
            long n;
            if (!TryLong(v, out n) || n < int.MinValue || n > int.MaxValue) return -1;
            return (int)n;
        }

        /// <summary>
        /// A Siemens DTL read as 7 member values (YEAR..NANOSECOND) starting at v[i], as "yyyy-MM-ddTHH:mm:ss.fff".
        /// Null for the PLC's dummy dates (1999-09-09, 2070-01-01, 2099-01-01), anything before 2000 or invalid.
        /// </summary>
        public static string Dtl(object[] v, int i)
        {
            DateTime t;
            if (!DtlDate(v, i, out t)) return null;
            return t.ToString("yyyy-MM-ddTHH:mm:ss.fff", CultureInfo.InvariantCulture);
        }

        /// <summary>The same as a DateTime (Unspecified kind; the PLC clock is UTC). False for dummy/invalid dates.</summary>
        public static bool DtlDate(object[] v, int i, out DateTime t)
        {
            t = DateTime.MinValue;
            int y = Int(v[i]), mo = Int(v[i + 1]), d = Int(v[i + 2]), h = Int(v[i + 3]), mi = Int(v[i + 4]), s = Int(v[i + 5]);
            long ns;
            if (!TryLong(v[i + 6], out ns)) ns = 0;
            if (y < 2000 || y >= 2070) return false;
            if (mo < 1 || mo > 12 || d < 1 || d > DateTime.DaysInMonth(y, mo) || h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return false;
            t = new DateTime(y, mo, d, h, mi, s);
            if (ns > 0 && ns < 1000000000) t = t.AddTicks(ns / 100);
            return true;
        }
    }
}
