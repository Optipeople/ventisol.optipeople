using System;
using System.Collections.Generic;
using System.Globalization;

namespace OptipeopleKmw
{
    sealed class TrackerOptions
    {
        /// <summary>
        /// A part is gone after this many consecutive FULL polls (every slot read, i.e. buffer polls every BufferPollMs)
        /// in which it is in no slot. Transport-only polls never count a miss: the part may be in a buffer slot not read.
        /// </summary>
        public int GoneAfterPolls = 3;
        /// <summary>Fill events at most this often.</summary>
        public int FillMinSeconds = 60;
        /// <summary>
        /// A new Scan_ID whose record could not be read is reported without it after this many polls that tried to read
        /// it (polls that read a slot holding it; a buffer slot is read only every BufferPollMs).
        /// </summary>
        public int RecordWaitPolls = 3;
        /// <summary>
        /// A part that has left its buffer slot and is then seen ONLY in that old slot (its copy there lingers ~10 s)
        /// is taken as back in the buffer only after this long; before that it stays where it was, without a miss.
        /// </summary>
        public int StaleBufferSeconds = 60;
        /// <summary>A clock event when the PLC - PC offset changes by more than this.</summary>
        public double ClockStepSeconds = 2.0;
        /// <summary>Longest kept path per part (oldest steps after the first are dropped).</summary>
        public int MaxPath = 100;
        /// <summary>How many element_complete keys are remembered for de-duplication.</summary>
        public int MaxCompleteKeys = 2000;
    }

    /// <summary>Everything the tracker remembers between polls; persisted in parts.json and state.json.</summary>
    sealed class TrackerState
    {
        public readonly Dictionary<string, Part> Parts = new Dictionary<string, Part>(StringComparer.Ordinal);
        public readonly Dictionary<string, bool> States = new Dictionary<string, bool>(StringComparer.Ordinal);
        public readonly Dictionary<string, long> Counters = new Dictionary<string, long>(StringComparer.Ordinal);
        public readonly Dictionary<string, int> Alarms = new Dictionary<string, int>(StringComparer.Ordinal);
        public int FillPercent = -1, FillFree = -1, FillParts = -1, FillElements = -1;
        public DateTime FillTime = DateTime.MinValue;
        /// <summary>Element_ID|plcTime of complete-list entries already reported, oldest first.</summary>
        public readonly List<string> CompleteKeys = new List<string>();
        /// <summary>PLC clock minus PC clock (both UTC) in seconds; NaN = not known yet.</summary>
        public double PlcOffsetSec = double.NaN;
        /// <summary>False until the very first poll ever has been processed.</summary>
        public bool EverPolled;
        /// <summary>Last event sequence number written (kept by the store; saved here).</summary>
        public long Seq;
    }

    /// <summary>
    /// Turns snapshots into events. Pure logic: no clock, no files, no PLC. Time comes from Snapshot.Time.
    ///
    /// Slots: the transport slots are read every poll, the buffer slots only every BufferPollMs. A slot not read in
    /// a poll keeps its last read value, so a part in the buffer is "there" between buffer reads.
    ///
    /// Moved / gone:
    ///  - Every poll each non-empty Scan_ID is given one location. If it shows in several slots, the slot it newly
    ///    appeared in wins (a part being handed over shows in both until the old slot is cleared: the buffer slot
    ///    and bcarriage:1 hold the same part for ~10 s); if none is new, it stays where it was; with no history the
    ///    most downstream slot wins (station > bcarriage > carriage > buffer > infeed). Logged once per pattern.
    ///  - Once a part has left a buffer slot, its lingering copy in that slot is ignored: no move back, no miss.
    ///    Only if it is seen nowhere else for StaleBufferSeconds is it taken as back in the buffer.
    ///  - Known part at a different location than last poll: part_moved. Same location: nothing.
    ///  - Known part in no slot: counted as missing, but only in a poll that read every slot (a buffer poll): between
    ///    buffer reads a part just stored into a buffer slot is in no slot read so far. part_gone only after
    ///    GoneAfterPolls consecutive misses (~15 s), with t = the first poll that missed it. If it shows up again
    ///    before that (brief vanish during a move, one empty buffer read), it is a part_moved (or nothing if back in
    ///    the same slot), never gone + seen.
    ///  - Output stations are never cleared by the PLC: a station part leaves only when another part overwrites its
    ///    slot. Then part_gone at once, with "overwritten": true.
    ///  - A slot never read in this run (or unreadable) does not count as a miss for the part last seen there.
    ///  - Unknown Scan_ID: part_seen (with its record), delayed until the record is read or RecordWaitPolls reads of
    ///    it failed (then without the record). On the first poll of a run (first ever or after a restart)
    ///    new parts are marked initial: their entry time is unknown (station parts may have left long ago).
    ///  - Order and position come only from the record (Auftrag / Auftrag_Position), never parsed from ids.
    /// </summary>
    sealed class Tracker
    {
        readonly TrackerOptions _opt;
        public readonly TrackerState State;
        /// <summary>Log lines produced by the last Process call.</summary>
        public readonly List<string> Messages = new List<string>();
        /// <summary>Set when parts or remembered values changed; the caller clears it after saving.</summary>
        public bool Dirty;

        bool _firstOfRun = true;
        // Last read value per slot (in memory only).
        readonly Dictionary<string, string> _slots = new Dictionary<string, string>(StringComparer.Ordinal);
        // Locations per scan at the previous poll (in memory only: after a restart every slot counts as new).
        Dictionary<string, List<string>> _prevLocs = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        // New Scan_IDs waiting for their record: failed record reads, and whether first seen in the first poll of the run.
        readonly Dictionary<string, Pending> _pendingNoRecord = new Dictionary<string, Pending>(StringComparer.Ordinal);

        sealed class Pending
        {
            public int Tries;
            public bool Initial;
        }
        readonly Dictionary<string, string> _dupLogged = new Dictionary<string, string>(StringComparer.Ordinal);

        public Tracker(TrackerOptions opt, TrackerState state)
        {
            _opt = opt ?? new TrackerOptions();
            State = state ?? new TrackerState();
        }

        /// <summary>Locations whose record must be read before Process: slots read now holding a Scan_ID we do not know.</summary>
        public List<string> LocsNeedingRecords(Snapshot s)
        {
            var list = new List<string>();
            var asked = new HashSet<string>(StringComparer.Ordinal);
            foreach (SlotDef d in NodeMap.Slots)
            {
                string scan;
                if (!s.Scans.TryGetValue(d.Loc, out scan) || Snapshot.IsEmptyScan(scan)) continue;
                scan = scan.Trim();
                if (State.Parts.ContainsKey(scan) || !asked.Add(scan)) continue;
                list.Add(d.Loc);
            }
            return list;
        }

        public List<Ev> Process(Snapshot s)
        {
            Messages.Clear();
            var events = new List<Ev>();
            DateTime t = s.Time;
            bool initial = _firstOfRun;
            // A miss can only be told when every slot was read in this poll (transport slots are read every poll,
            // the buffer slots only every BufferPollMs).
            bool fullRead = true;
            foreach (SlotDef d in NodeMap.Slots) if (!s.Scans.ContainsKey(d.Loc)) { fullRead = false; break; }

            // 1. Effective slot values (read now, else last read), and where each Scan_ID is.
            var eff = new Dictionary<string, string>(StringComparer.Ordinal);
            var at = new Dictionary<string, List<string>>(StringComparer.Ordinal);
            var order = new List<string>();
            foreach (SlotDef d in NodeMap.Slots)
            {
                string scan;
                if (s.Scans.TryGetValue(d.Loc, out scan) && scan != null) _slots[d.Loc] = scan;
                else if (!_slots.TryGetValue(d.Loc, out scan)) continue;   // never read in this run: unknown
                eff[d.Loc] = scan;
                if (Snapshot.IsEmptyScan(scan)) continue;
                scan = scan.Trim();
                List<string> l;
                if (!at.TryGetValue(scan, out l)) { l = new List<string>(); at[scan] = l; order.Add(scan); }
                l.Add(d.Loc);
            }

            // 2. Present parts: seen / moved.
            var present = new HashSet<string>(StringComparer.Ordinal);
            foreach (string scan in order)
            {
                List<string> locs = at[scan];
                Part p;
                State.Parts.TryGetValue(scan, out p);

                if (p != null && p.BufferLoc != null && !Loc.IsBuffer(p.Where) && locs.Contains(p.BufferLoc))
                {
                    // Its old buffer slot still shows it (~10 s after the pick-up): ignore that copy.
                    var rest = new List<string>(locs);
                    rest.Remove(p.BufferLoc);
                    if (rest.Count > 0) { locs = rest; p.StaleSince = DateTime.MinValue; }
                    else
                    {
                        if (p.StaleSince == DateTime.MinValue) p.StaleSince = t;
                        if ((t - p.StaleSince).TotalSeconds < _opt.StaleBufferSeconds)
                        {
                            present.Add(scan);
                            ClearMissing(p);
                            continue;
                        }
                        Messages.Add("Scan_ID " + scan + " seen only in its old slot " + p.BufferLoc + " for " + _opt.StaleBufferSeconds + " s; taking it as back in the buffer");
                        p.StaleSince = DateTime.MinValue;
                    }
                }

                string where = Choose(scan, locs, p);
                if (p != null)
                {
                    present.Add(scan);
                    ClearMissing(p);
                    if (p.Where != where)
                    {
                        events.Add(new Ev(t, Ev.PartMoved).Set("scan", scan).Set("from", p.Where).Set("to", where));
                        MoveTo(p, where, t);
                    }
                    continue;
                }

                Pending pend;
                if (!_pendingNoRecord.TryGetValue(scan, out pend)) pend = null;
                PartRecord rec = FindRecord(s, scan, locs);
                if (rec == null)
                {
                    if (pend == null) { pend = new Pending { Initial = initial }; _pendingNoRecord[scan] = pend; }
                    // Only a poll that read a slot holding it asked for its record (LocsNeedingRecords).
                    if (ReadNow(s, scan, locs)) pend.Tries++;
                    if (pend.Tries < _opt.RecordWaitPolls) continue;
                    Messages.Add("Record of " + scan + " at " + where + " could not be read in " + pend.Tries + " polls; reporting it without");
                    rec = new PartRecord { Scan = scan };
                }
                bool wasInitial = initial || (pend != null && pend.Initial);
                _pendingNoRecord.Remove(scan);

                p = new Part { Scan = scan, Rec = rec, FirstSeen = t, Initial = wasInitial };
                State.Parts[scan] = p;
                present.Add(scan);
                MoveTo(p, where, t);
                var ev = new Ev(t, Ev.PartSeen).Set("scan", scan).Set("element", rec.Element).Set("order", rec.Order)
                    .Set("pos", rec.Pos).Set("func", Num(rec.Func)).Set("h", Num(rec.H)).Set("w", Num(rec.W))
                    .Set("side", Num(rec.Side)).Set("where", where);
                if (wasInitial) ev.Set("initial", true);
                events.Add(ev);
            }

            // 3. Absent parts: overwritten at a station -> gone now; otherwise gone after GoneAfterPolls misses,
            //    counted only in full polls.
            var goneList = new List<Part>();
            var overwritten = new HashSet<string>(StringComparer.Ordinal);
            foreach (Part p in State.Parts.Values)
            {
                if (present.Contains(p.Scan)) continue;
                string now;
                // Its own slot not read (or unreadable) this poll: cannot tell.
                if (p.Where == null || !s.Scans.TryGetValue(p.Where, out now) || now == null) continue;
                if (Loc.IsStation(p.Where) && !Snapshot.IsEmptyScan(now))
                {
                    if (p.Missing == 0) p.MissingSince = t;
                    overwritten.Add(p.Scan);
                    goneList.Add(p);
                    continue;
                }
                if (!fullRead) continue;   // it may be in a buffer slot not read this poll
                if (p.Missing == 0) p.MissingSince = t;
                p.Missing++;
                Dirty = true;
                if (p.Missing >= _opt.GoneAfterPolls) goneList.Add(p);
            }
            goneList.Sort(delegate(Part a, Part b)
            {
                int c = a.MissingSince.CompareTo(b.MissingSince);
                return c != 0 ? c : string.CompareOrdinal(a.Scan, b.Scan);
            });
            foreach (Part p in goneList)
            {
                var ev = new Ev(p.MissingSince, Ev.PartGone).Set("scan", p.Scan).Set("from", p.Where);
                if (overwritten.Contains(p.Scan)) ev.Set("overwritten", true);
                events.Add(ev);
                State.Parts.Remove(p.Scan);
                Dirty = true;
            }
            foreach (string scan in new List<string>(_pendingNoRecord.Keys))
                if (!at.ContainsKey(scan)) _pendingNoRecord.Remove(scan);
            _prevLocs = at;

            // 4. PLC clock, then the complete-elements list (when read this poll).
            if (s.PlcClock != DateTime.MinValue && s.PcUtc != DateTime.MinValue) Clock(s, t, events);
            if (s.Complete != null) CompleteList(s.Complete, t, events, !State.EverPolled);

            // 5. State bits, counters, alarm words.
            foreach (ValueDef d in NodeMap.States)
            {
                bool v, old;
                if (!s.States.TryGetValue(d.Name, out v)) continue;
                if (State.States.TryGetValue(d.Name, out old) && old == v) continue;
                State.States[d.Name] = v;
                Dirty = true;
                events.Add(new Ev(t, Ev.State).Set("name", d.Name).Set("value", v));
            }
            foreach (ValueDef d in NodeMap.Counters)
            {
                long v, old;
                if (!s.Counters.TryGetValue(d.Name, out v)) continue;
                if (State.Counters.TryGetValue(d.Name, out old) && old == v) continue;
                State.Counters[d.Name] = v;
                Dirty = true;
                events.Add(new Ev(t, Ev.Counter).Set("name", d.Name).Set("total", v));
            }
            foreach (ValueDef d in NodeMap.Alarms)
            {
                int v, old;
                if (!s.Alarms.TryGetValue(d.Name, out v)) continue;
                if (!State.Alarms.TryGetValue(d.Name, out old)) old = 0;
                if (old == v) { State.Alarms[d.Name] = v; continue; }
                State.Alarms[d.Name] = v;
                Dirty = true;
                events.Add(new Ev(t, Ev.Alarm).Set("word", d.Name).Set("bits", Bits(v)));
            }

            // 6. Fill level (buffer slots, last read values), at most once per FillMinSeconds.
            Fill(s, eff, t, events);

            if (!State.EverPolled) { State.EverPolled = true; Dirty = true; }
            _firstOfRun = false;
            if (events.Count > 0) Dirty = true;
            return events;
        }

        void ClearMissing(Part p)
        {
            if (p.Missing == 0) return;
            p.Missing = 0;
            p.MissingSince = DateTime.MinValue;
            Dirty = true;
        }

        string Choose(string scan, List<string> locs, Part p)
        {
            if (locs.Count == 1) return locs[0];

            List<string> prev;
            _prevLocs.TryGetValue(scan, out prev);
            var fresh = new List<string>();
            foreach (string l in locs) if (prev == null || !prev.Contains(l)) fresh.Add(l);

            string chosen;
            if (fresh.Count == 0 && p != null && locs.Contains(p.Where)) chosen = p.Where;
            else chosen = MostDownstream(fresh.Count > 0 ? fresh : locs);

            // The expected pattern (a part picked up from the buffer still shows in its old buffer slot) is not logged.
            bool expected = !Loc.IsBuffer(chosen);
            foreach (string l in locs) if (l != chosen && !Loc.IsBuffer(l)) expected = false;
            if (expected) return chosen;

            string sig = string.Join(",", locs.ToArray()) + ">" + chosen;
            string last;
            if (!_dupLogged.TryGetValue(scan, out last) || last != sig)
            {
                if (_dupLogged.Count > 500) _dupLogged.Clear();
                _dupLogged[scan] = sig;
                Messages.Add("Scan_ID " + scan + " is in " + locs.Count + " slots (" + string.Join(", ", locs.ToArray()) + "); using " + chosen);
            }
            return chosen;
        }

        static string MostDownstream(List<string> locs)
        {
            string best = locs[0];
            foreach (string l in locs) if (Loc.Rank(l) > Loc.Rank(best)) best = l;
            return best;
        }

        /// <summary>True when one of the scan's slots was read in this poll (so its record was asked for).</summary>
        static bool ReadNow(Snapshot s, string scan, List<string> locs)
        {
            foreach (string l in locs)
            {
                string v;
                if (s.Scans.TryGetValue(l, out v) && v != null && v.Trim() == scan) return true;
            }
            return false;
        }

        static PartRecord FindRecord(Snapshot s, string scan, List<string> locs)
        {
            foreach (string l in locs)
            {
                PartRecord r;
                if (s.Records.TryGetValue(l, out r) && r != null && r.Scan != null && r.Scan.Trim() == scan) return r;
            }
            return null;
        }

        void MoveTo(Part p, string where, DateTime t)
        {
            if (Loc.IsBuffer(p.Where) && !Loc.IsBuffer(where) && p.LeftBuffer == DateTime.MinValue) p.LeftBuffer = t;
            p.Where = where;
            p.Since = t;
            p.Path.Add(new PathStep(where, t));
            if (p.Path.Count > _opt.MaxPath) p.Path.RemoveAt(1);
            if (Loc.IsBuffer(where))
            {
                p.BufferLoc = where;
                if (p.EnteredBuffer == DateTime.MinValue) p.EnteredBuffer = t;
            }
            Dirty = true;
        }

        /// <summary>PLC - PC offset (UTC both); a clock event when it is first known or moved by more than ClockStepSeconds.</summary>
        void Clock(Snapshot s, DateTime t, List<Ev> events)
        {
            double off = Math.Round((s.PlcClock - s.PcUtc).TotalSeconds, 1);
            if (!double.IsNaN(State.PlcOffsetSec) && Math.Abs(off - State.PlcOffsetSec) <= _opt.ClockStepSeconds) return;
            State.PlcOffsetSec = off;
            Dirty = true;
            events.Add(new Ev(t, Ev.Clock).Set("plcOffsetSec", off)
                .Set("plcTime", s.PlcClock.ToString("yyyy-MM-ddTHH:mm:ss.fff", CultureInfo.InvariantCulture)));
        }

        /// <summary>A raw PLC timestamp (UTC, PLC clock) as PC local time with offset, or null when unknown.</summary>
        string Corrected(string plcTime)
        {
            if (plcTime == null || double.IsNaN(State.PlcOffsetSec)) return null;
            DateTime raw;
            if (!DateTime.TryParseExact(plcTime, "yyyy-MM-ddTHH:mm:ss.fff", CultureInfo.InvariantCulture, DateTimeStyles.None, out raw)) return null;
            DateTime utc = DateTime.SpecifyKind(raw.AddSeconds(-State.PlcOffsetSec), DateTimeKind.Utc);
            return Json.Time(utc.ToLocalTime());
        }

        /// <summary>initial = the list as found at the very first poll ever (those elements became complete earlier).</summary>
        void CompleteList(List<CompleteEntry> list, DateTime t, List<Ev> events, bool initial)
        {
            var keys = new HashSet<string>(State.CompleteKeys, StringComparer.Ordinal);
            foreach (CompleteEntry e in list)
            {
                if (Snapshot.IsEmptyScan(e.Element)) continue;
                string element = e.Element.Trim();
                string key = element + "|" + (e.PlcTime ?? "");
                if (keys.Contains(key)) continue;
                keys.Add(key);
                State.CompleteKeys.Add(key);
                var ev = new Ev(t, Ev.ElementComplete).Set("element", element).Set("func", Num(e.Func))
                    .Set("fachs", e.Fachs).Set("plcTime", e.PlcTime).Set("time", Corrected(e.PlcTime));
                if (initial) ev.Set("initial", true);
                events.Add(ev);

                foreach (Part p in State.Parts.Values)
                {
                    if (p.Rec.Element == null || p.Rec.Element.Trim() != element) continue;
                    bool inListedFach = Array.IndexOf(e.Fachs, Loc.Fach(p.Where)) >= 0;
                    if (p.Rec.Func != e.Func && !inListedFach) continue;
                    if (p.Complete != DateTime.MinValue && p.CompletePlc == e.PlcTime) continue;
                    p.Complete = t;
                    p.CompletePlc = e.PlcTime;
                }
                Dirty = true;
            }
            if (State.CompleteKeys.Count > _opt.MaxCompleteKeys)
                State.CompleteKeys.RemoveRange(0, State.CompleteKeys.Count - _opt.MaxCompleteKeys);
        }

        void Fill(Snapshot s, Dictionary<string, string> eff, DateTime t, List<Ev> events)
        {
            var scans = new HashSet<string>(StringComparer.Ordinal);
            var elements = new HashSet<string>(StringComparer.Ordinal);
            bool bufferKnown = false;
            foreach (SlotDef d in NodeMap.BufferSlots)
            {
                string scan;
                if (!eff.TryGetValue(d.Loc, out scan)) continue;
                bufferKnown = true;
                if (Snapshot.IsEmptyScan(scan)) continue;
                scan = scan.Trim();
                Part p;
                // A lingering copy of a part already picked up is not buffer stock.
                if (State.Parts.TryGetValue(scan, out p) && !Loc.IsBuffer(p.Where)) continue;
                scans.Add(scan);
                if (p != null && !Snapshot.IsEmptyScan(p.Rec.Element)) elements.Add(p.Rec.Element.Trim());
            }
            if (!bufferKnown) return;
            int percent = s.FillPercent >= 0 ? s.FillPercent : State.FillPercent;
            int free = s.FillFree >= 0 ? s.FillFree : State.FillFree;

            bool changed = percent != State.FillPercent || free != State.FillFree || scans.Count != State.FillParts ||
                           elements.Count != State.FillElements;
            if (!changed) return;
            if (State.FillTime != DateTime.MinValue && (t - State.FillTime).TotalSeconds < _opt.FillMinSeconds) return;

            State.FillPercent = percent;
            State.FillFree = free;
            State.FillParts = scans.Count;
            State.FillElements = elements.Count;
            State.FillTime = t;
            Dirty = true;
            events.Add(new Ev(t, Ev.Fill).Set("percent", Num(percent)).Set("free", Num(free))
                .Set("parts", scans.Count).Set("elements", elements.Count));
        }

        static object Num(int v) { return v < 0 ? null : (object)v; }

        public static int[] Bits(int word)
        {
            var l = new List<int>();
            for (int i = 0; i < 16; i++) if ((word & (1 << i)) != 0) l.Add(i);
            return l.ToArray();
        }
    }
}
