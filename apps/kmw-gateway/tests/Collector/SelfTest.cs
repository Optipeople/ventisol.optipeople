using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;

namespace OptipeopleKmw.Tests
{
    /// <summary>
    /// Collector self-test. Exit code 0 = all passed. Never touches a PLC: everything runs on a fake reader.
    ///   OptipeopleKmwCollectorTests.exe [--csv=path] [-v]
    /// </summary>
    static class SelfTest
    {
        static int _pass, _fail;
        static bool _verbose;
        static string _section;

        static int Main(string[] args)
        {
            string csv = null;
            foreach (string a in args)
            {
                if (a.StartsWith("--csv=", StringComparison.OrdinalIgnoreCase)) csv = a.Substring(6);
                if (a == "-v") _verbose = true;
            }
            if (csv == null) csv = SurveyCsv.Find();

            Run("node map", TestNodeMap);
            if (csv != null && File.Exists(csv))
            {
                Dictionary<string, object> survey = SurveyCsv.Load(csv);
                Run("survey CSV: node ids", delegate { TestSurveyNodeIds(survey); });
                Run("survey CSV: snapshot", delegate { TestSurveySnapshot(survey); });
                Run("survey CSV: 14:00 table (48 parts) -> CSV (45)", delegate { TestSurveyMovement(survey); });
                Run("survey CSV: collector loop + store + restart", delegate { TestLoop(survey); });
                Run("survey CSV: connection lost/back", delegate { TestReconnect(survey); });
            }
            else Fail("survey CSV not found (pass --csv=path)");

            Run("scripted: infeed > carriage > buffer > station > gone", TestJourney);
            Run("scripted: first poll ever", TestFirstPoll);
            Run("scripted: brief vanish", TestBriefVanish);
            Run("scripted: A -> B in one slot, empty forms", TestSlotSwap);
            Run("scripted: duplicate slot", TestDuplicate);
            Run("scripted: unreadable slot", TestUnreadable);
            Run("scripted: live 2026-12-01 output sequence", TestLiveOutput);
            Run("scripted: stations are never cleared", TestStationOverwrite);
            Run("scripted: lingering buffer copy", TestStaleBuffer);
            Run("scripted: buffer read every 5th poll (store, glitch, gone)", TestBufferPollGaps);
            Run("scripted: record retried on later reads", TestRecordRetry);
            Run("scripted: id formats (never parsed)", TestFormats);
            Run("scripted: PLC clock offset", TestClock);
            Run("scripted: restart mid-way", TestRestart);
            Run("scripted: element_complete dedupe", TestComplete);
            Run("scripted: state / counter / alarm", TestStateCounterAlarm);
            Run("scripted: fill throttle", TestFill);
            Run("store: seq, files, retention", TestStore);
            Run("store: torn last line", TestStoreTornLine);
            Run("loop: back-off resets only after a good poll", TestBackoff);
            Run("values: DTL, empties", TestValues);

            Console.WriteLine();
            Console.WriteLine((_fail == 0 ? "ALL PASSED" : "FAILED") + ": " + _pass + " passed, " + _fail + " failed");
            return _fail == 0 ? 0 : 1;
        }

        // ------------------------------------------------------------------ harness

        static void Run(string name, Action a)
        {
            _section = name;
            int before = _fail;
            try { a(); }
            catch (Exception ex) { Fail("exception: " + ex); }
            Console.WriteLine((_fail == before ? "ok    " : "FAIL  ") + name);
        }

        static void Fail(string msg)
        {
            _fail++;
            Console.WriteLine("  [" + _section + "] " + msg);
        }

        static void Check(bool cond, string what)
        {
            if (cond) _pass++;
            else Fail(what);
        }

        static void Eq(object expected, object actual, string what)
        {
            string e = expected == null ? "null" : Convert.ToString(expected, CultureInfo.InvariantCulture);
            string a = actual == null ? "null" : Convert.ToString(actual, CultureInfo.InvariantCulture);
            if (e == a) _pass++;
            else Fail(what + ": expected <" + e + "> got <" + a + ">");
        }

        /// <summary>Compares the events (without seq/t) to the expected JSON bodies, in order.</summary>
        static void Events(List<Ev> got, string what, params string[] expected)
        {
            var g = new List<string>();
            foreach (Ev e in got) g.Add(e.Body());
            bool same = g.Count == expected.Length;
            for (int i = 0; same && i < g.Count; i++) if (g[i] != expected[i]) same = false;
            if (same) { _pass++; if (_verbose) foreach (string s in g) Console.WriteLine("    " + s); return; }
            var sb = new StringBuilder(what + ": events differ\n    expected:\n");
            foreach (string s in expected) sb.Append("      ").Append(s).Append('\n');
            sb.Append("    got:\n");
            foreach (string s in g) sb.Append("      ").Append(s).Append('\n');
            Fail(sb.ToString().TrimEnd());
        }

        static List<Ev> OfKind(List<Ev> l, string kind)
        {
            var r = new List<Ev>();
            foreach (Ev e in l) if (e.Kind == kind) r.Add(e);
            return r;
        }

        static Ev Find(List<Ev> l, string kind, string field, string value)
        {
            foreach (Ev e in l)
                if (e.Kind == kind && Convert.ToString(e.Get(field), CultureInfo.InvariantCulture) == value) return e;
            return null;
        }

        static string TempDir(string name)
        {
            string d = Path.Combine(Path.GetTempPath(), "kmw-collector-test-" + name + "-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            Directory.CreateDirectory(d);
            return d;
        }

        // ------------------------------------------------------------------ scripted line

        static readonly DateTime T0 = new DateTime(2026, 12, 1, 10, 0, 0);

        /// <summary>A scripted line: the records of the parts by Scan_ID; builds snapshots like SnapshotReader does.</summary>
        sealed class Line
        {
            public readonly Dictionary<string, PartRecord> Db = new Dictionary<string, PartRecord>(StringComparer.Ordinal);
            public DateTime T = T0;
            /// <summary>False = a transport-only poll (buffer slots not read, as between BufferPollMs reads).</summary>
            public bool ReadBuffer = true;
            /// <summary>Scan_ID -> how many more record reads of it fail (as if the record changed while reading).</summary>
            public readonly Dictionary<string, int> FailRecord = new Dictionary<string, int>(StringComparer.Ordinal);

            public void Add(PartRecord r) { Db[r.Scan] = r; }

            public void Add(string scan, string order, string pos, string element, int func, int h, int w)
            {
                Db[scan] = new PartRecord { Scan = scan, Order = order, Pos = pos, Element = element, Func = func, H = h, W = w, Side = h, Sashes = 1 };
            }

            /// <summary>Snapshot at T (then T += 1 s); pairs are "loc=scan".</summary>
            public Snapshot Snap(Tracker tr, params string[] pairs)
            {
                Snapshot s = Snapshot.AllEmpty(T);
                T = T.AddSeconds(1);
                if (!ReadBuffer) foreach (SlotDef d in NodeMap.BufferSlots) s.Scans.Remove(d.Loc);
                foreach (string p in pairs)
                {
                    int eq = p.IndexOf('=');
                    string loc = p.Substring(0, eq), scan = p.Substring(eq + 1);
                    if (!NodeMap.SlotByLoc.ContainsKey(loc)) throw new ArgumentException("unknown location " + loc);
                    if (!ReadBuffer && Loc.IsBuffer(loc)) throw new ArgumentException("buffer not read in this poll: " + loc);
                    s.Scans[loc] = scan == "<null>" ? null : scan;
                }
                foreach (string loc in tr.LocsNeedingRecords(s))
                {
                    PartRecord r;
                    int fails;
                    string sc = s.Scans[loc].Trim();
                    if (FailRecord.TryGetValue(sc, out fails) && fails > 0) { FailRecord[sc] = fails - 1; continue; }
                    if (Db.TryGetValue(sc, out r))
                        s.Records[loc] = new PartRecord { Scan = r.Scan, Order = r.Order, Pos = r.Pos, Element = r.Element, Func = r.Func, H = r.H, W = r.W, Side = r.Side, Sashes = r.Sashes };
                }
                return s;
            }

            /// <summary>Process a slots-only snapshot and return the part events (no fill).</summary>
            public List<Ev> Poll(Tracker tr, params string[] pairs)
            {
                List<Ev> all = tr.Process(Snap(tr, pairs));
                var r = new List<Ev>();
                foreach (Ev e in all) if (e.Kind != Ev.Fill) r.Add(e);
                return r;
            }
        }

        static Tracker NewTracker()
        {
            return new Tracker(new TrackerOptions(), new TrackerState());
        }

        /// <summary>A tracker that has already processed one empty poll (so new parts are not "initial").</summary>
        static Tracker Started(Line line)
        {
            Tracker tr = NewTracker();
            tr.Process(line.Snap(tr));
            return tr;
        }

        const string S1 = "05895501010112", S2 = "05895501010102", S3 = "05894801010102";

        static Line StdLine()
        {
            var l = new Line();
            l.Add(S1, "58955", "1", "58955_1_001", 200, 2035, 830);
            l.Add(S2, "58955", "1", "58955_1_001", 100, 2085, 900);
            l.Add(S3, "58948", "1", "58948_1_001", 100, 2115, 940);
            return l;
        }

        static string Seen(string scan, string where, bool initial)
        {
            string rec;
            if (scan == S1) rec = "\"element\":\"58955_1_001\",\"order\":\"58955\",\"pos\":\"1\",\"func\":200,\"h\":2035,\"w\":830,\"side\":2035";
            else if (scan == S2) rec = "\"element\":\"58955_1_001\",\"order\":\"58955\",\"pos\":\"1\",\"func\":100,\"h\":2085,\"w\":900,\"side\":2085";
            else if (scan == S3) rec = "\"element\":\"58948_1_001\",\"order\":\"58948\",\"pos\":\"1\",\"func\":100,\"h\":2115,\"w\":940,\"side\":2115";
            else rec = "\"element\":null,\"order\":null,\"pos\":null,\"func\":null,\"h\":null,\"w\":null,\"side\":null";
            return "{\"kind\":\"part_seen\",\"scan\":\"" + scan + "\"," + rec + ",\"where\":\"" + where + "\"" + (initial ? ",\"initial\":true" : "") + "}";
        }

        static string Moved(string scan, string from, string to)
        {
            return "{\"kind\":\"part_moved\",\"scan\":\"" + scan + "\",\"from\":\"" + from + "\",\"to\":\"" + to + "\"}";
        }

        static string Gone(string scan, string from)
        {
            return "{\"kind\":\"part_gone\",\"scan\":\"" + scan + "\",\"from\":\"" + from + "\"}";
        }

        // ------------------------------------------------------------------ tests: node map

        static void TestNodeMap()
        {
            Eq(1 + 5 + 5 + 47 * 5 + 4 * 5, NodeMap.Slots.Count, "slot count");
            Eq("buffer:1.1", NodeMap.Slots[11].Loc, "first buffer slot");
            Eq("ns=3;s=\"DB_Puffer_Daten\".\"Puffer_1\".\"Fach\"[0].\"Position\"[0].\"Scan_ID\"", NodeMap.Slots[11].ScanNode, "buffer:1.1 node");
            Eq("ns=3;s=\"DB_Puffer_Daten\".\"Puffer_1\".\"Fach\"[46].\"Position\"[4].\"Scan_ID\"", NodeMap.SlotByLoc["buffer:47.5"].ScanNode, "buffer:47.5 node");
            Eq("ns=3;s=\"DB_Daten_Transport\".\"Station\".\"Austransport\"[3].\"Position\"[4].\"Scan_ID\"", NodeMap.SlotByLoc["station:4.5"].ScanNode, "station:4.5 node");
            Eq("ns=3;s=\"DB_Daten_Transport\".\"Station\".\"Eckenputzer\".\"Scan_ID\"", NodeMap.SlotByLoc["infeed"].ScanNode, "infeed node");
            Eq("ns=3;s=\"DB_Daten_Transport\".\"Station\".\"Fahrwagen\"[4].\"Scan_ID\"", NodeMap.SlotByLoc["carriage:5"].ScanNode, "carriage:5 node");
            Eq("ns=3;s=\"DB_Daten_Transport\".\"Station\".\"Puffer_Fahrwagen\"[0].\"Scan_ID\"", NodeMap.SlotByLoc["bcarriage:1"].ScanNode, "bcarriage:1 node");
            Eq(27, Loc.Fach("buffer:27.3"), "Loc.Fach");
            Eq(-1, Loc.Fach("station:1.1"), "Loc.Fach station");
        }

        // ------------------------------------------------------------------ tests: survey CSV

        static void TestSurveyNodeIds(Dictionary<string, object> survey)
        {
            var ids = new List<string>();
            foreach (SlotDef d in NodeMap.Slots)
                foreach (string m in NodeMap.RecordMembers) ids.Add(NodeMap.Member(d.Prefix, m));
            foreach (ValueDef d in NodeMap.States) ids.Add(d.Node);
            foreach (ValueDef d in NodeMap.Counters) ids.Add(d.Node);
            foreach (ValueDef d in NodeMap.Alarms) ids.Add(d.Node);
            ids.Add(NodeMap.FillPercent.Node);
            ids.Add(NodeMap.FillFree.Node);
            int missing = 0;
            foreach (string id in ids)
                if (!survey.ContainsKey(id)) { if (missing++ < 10) Fail("not in survey CSV: " + id); }
            Eq(0, missing, "generated slot/state/counter/alarm/fill node ids missing from the CSV");

            // Everything one full poll asks for (incl. the 60 s lists) must exist in the CSV.
            var fake = new FakeReader(survey);
            var sr = new SnapshotReader(fake, 100);
            sr.Poll(NewTracker(), T0, true, true);
            int unknown = 0;
            foreach (string id in fake.Unknown) if (unknown++ < 10) Fail("poll asked for a node not in the CSV: " + id);
            Eq(0, fake.Unknown.Count, "unknown nodes asked in a full poll");
            Check(fake.MaxBatch <= 100, "batches of at most 100 nodes (max " + fake.MaxBatch + ")");
            if (_verbose) Console.WriteLine("    full first poll: " + fake.Asked.Count + " nodes in " + fake.Calls + " Read calls");
        }

        static void TestSurveySnapshot(Dictionary<string, object> survey)
        {
            var fake = new FakeReader(survey);
            var sr = new SnapshotReader(fake, 100);
            Tracker tr = NewTracker();
            Snapshot s = sr.Poll(tr, T0, true, true);
            List<Ev> ev = tr.Process(s);
            if (_verbose) { foreach (string m in sr.Messages) Console.WriteLine("    reader: " + m); foreach (string m in tr.Messages) Console.WriteLine("    tracker: " + m); }

            Ev st1 = Find(ev, Ev.PartSeen, "where", "station:1.1");
            Check(st1 != null, "a part_seen at station:1.1 (Austransport[0].Position[0])");
            if (st1 != null)
            {
                Eq("05895501010112", st1.Get("scan"), "station:1.1 scan");
                Eq("58955", st1.Get("order"), "station:1.1 order");
                Eq("1", st1.Get("pos"), "station:1.1 pos");
                Eq("58955_1_001", st1.Get("element"), "station:1.1 element");
                Eq(200, st1.Get("func"), "station:1.1 func");
                Eq(2035, st1.Get("h"), "station:1.1 h");
                Eq(830, st1.Get("w"), "station:1.1 w");
                Eq(true, st1.Get("initial"), "station:1.1 initial");
            }
            Ev st2 = Find(ev, Ev.PartSeen, "where", "station:2.1");
            Check(st2 != null && (st2.Get("func") is int) && (int)st2.Get("func") == 100, "station:2.1 = frame func 100 of 58955");
            Ev inf = Find(ev, Ev.PartSeen, "where", "infeed");
            Check(inf != null && (string)inf.Get("scan") == "05894801010102" && (string)inf.Get("element") == "58948_1_001", "infeed = 58948_1_001 scan 05894801010102");
            Check(Find(ev, Ev.PartSeen, "where", "station:4.3") != null, "station:4.3 (Austransport[3].Position[2]) occupied (test parts order 40)");

            // Buffer: the CSV was read after the findings' 14:00 table (48 parts): by then 3 parts had left the buffer
            // (see TestSurveyMovement), so the CSV holds 45 parts in 45 compartments = 96 % occupied, 2 free.
            int inBuffer = 0;
            var fachs = new HashSet<int>();
            foreach (KeyValuePair<string, string> kv in s.Scans)
                if (Loc.IsBuffer(kv.Key) && !Snapshot.IsEmptyScan(kv.Value)) { inBuffer++; fachs.Add(Loc.Fach(kv.Key)); }
            Eq(45, inBuffer, "occupied buffer positions in the CSV");
            Eq(45, fachs.Count, "occupied compartments in the CSV");
            Check(fachs.Contains(1) && fachs.Contains(47) && !fachs.Contains(0) && !fachs.Contains(48), "compartments are 1..47");
            Check(Find(ev, Ev.PartSeen, "where", "buffer:1.1") != null && (string)Find(ev, Ev.PartSeen, "where", "buffer:1.1").Get("scan") == "05895901010112", "Fach[0].Position[0] -> buffer:1.1 = 05895901010112");
            Check(Find(ev, Ev.PartSeen, "where", "buffer:47.1") != null && (string)Find(ev, Ev.PartSeen, "where", "buffer:47.1").Get("element") == "58930_2_001", "Fach[46].Position[0] -> buffer:47.1 = 58930_2_001");

            List<Ev> fill = OfKind(ev, Ev.Fill);
            Eq(1, fill.Count, "one fill event");
            if (fill.Count == 1)
            {
                Eq(96, fill[0].Get("percent"), "fill percent");
                Eq(2, fill[0].Get("free"), "fill free compartments");
                Eq(45, fill[0].Get("parts"), "fill parts");
                Check(fill[0].Get("elements") is int && (int)fill[0].Get("elements") > 0 && (int)fill[0].Get("elements") <= 45, "fill elements 1..48 (" + fill[0].Get("elements") + ")");
                if (_verbose) Console.WriteLine("    " + fill[0].Body());
            }

            // Complete list (findings 6.9): 58930_1_001 Fach 41, 58955_1_001 Fach 44, 58919_2_001 Fach 40.
            List<Ev> comp = OfKind(ev, Ev.ElementComplete);
            Ev c0 = Find(comp, Ev.ElementComplete, "element", "58930_1_001");
            Check(c0 != null, "element_complete 58930_1_001");
            if (c0 != null)
            {
                Eq(801, c0.Get("func"), "58930_1_001 func");
                Eq("41", string.Join(",", Array.ConvertAll((int[])c0.Get("fachs"), delegate(int x) { return x.ToString(CultureInfo.InvariantCulture); })), "58930_1_001 fachs");
                Check(((string)c0.Get("plcTime") ?? "").StartsWith("2026-11-24T13:25:11", StringComparison.Ordinal), "58930_1_001 plcTime " + c0.Get("plcTime"));
                Eq(true, c0.Get("initial"), "complete list at first poll ever is initial");
                Check(c0.Get("time") is string, "element_complete has a corrected time (PLC clock read in the same poll): " + c0.Get("time"));
            }
            Check(Find(comp, Ev.ElementComplete, "element", "58919_2_001") != null, "element_complete 58919_2_001");
            foreach (Ev e in comp) Check(e.Get("element") as string != "0", "no element_complete for an empty entry");
            if (_verbose) foreach (Ev e in comp) Console.WriteLine("    " + e.Body());

            // State at the survey: line stopped in fault.
            Ev g = Find(ev, Ev.State, "name", "DB_Status.Gesamt.Stoerung");
            Check(g != null && (bool)g.Get("value"), "state DB_Status.Gesamt.Stoerung = true");
            Ev auto = Find(ev, Ev.State, "name", "DB_Allgemein.Betriebsart_Anlage.Automatik.Status.Aktiv");
            Check(auto != null && !(bool)auto.Get("value"), "state Automatik.Aktiv = false");
            Eq(NodeMap.States.Count, OfKind(ev, Ev.State).Count, "every state reported at the first poll");
            Eq(9, NodeMap.States.Count, "state set: 3 modes + 5 area faults + e-stop (no Bereit)");
            foreach (ValueDef d in NodeMap.States) Check(!d.Name.EndsWith(".Bereit", StringComparison.Ordinal), "no Bereit in the state set: " + d.Name);
            List<Ev> clk = OfKind(ev, Ev.Clock);
            Check(clk.Count == 1 && ((string)clk[0].Get("plcTime")).StartsWith("2026-11-25T", StringComparison.Ordinal), "clock event from the CSV's PLC clock");
            Ev cnt = Find(ev, Ev.Counter, "name", "DB_HMI.Produktionsdaten.Stueckzahl_Einzelelement_Gesamt");
            Check(cnt != null && Convert.ToInt64(cnt.Get("total")) == 34343, "counter single parts total 34343");
            Ev cnt2 = Find(ev, Ev.Counter, "name", "DB_HMI.Produktionsdaten.Stueckzahl_Vollstaendiges Element_Gesamt");
            Check(cnt2 != null && Convert.ToInt64(cnt2.Get("total")) == 12703, "counter complete elements total 12703");

            // Alarms at the survey: Stoer[12]=1, Stoer[24]=8, Stoer[25]=1, Stoer[28]=1, Warnung[9]=1.
            List<Ev> al = OfKind(ev, Ev.Alarm);
            var words = new List<string>();
            foreach (Ev e in al) words.Add(e.Body());
            Check(words.Contains("{\"kind\":\"alarm\",\"word\":\"Stoer[24]\",\"bits\":[3]}"), "alarm Stoer[24] bit 3");
            Check(words.Contains("{\"kind\":\"alarm\",\"word\":\"Warnung[9]\",\"bits\":[0]}"), "alarm Warnung[9] bit 0");
            Check(al.Count >= 5, "at least the 5 active words from the findings (" + al.Count + ")");

            // Every part seen once; every one has a record.
            var scans = new HashSet<string>();
            foreach (Ev e in OfKind(ev, Ev.PartSeen))
            {
                Check(scans.Add((string)e.Get("scan")), "part_seen once per scan " + e.Get("scan"));
                if (e.Get("element") == null) Fail("part_seen without record: " + e.Body());
            }
            Eq(scans.Count, tr.State.Parts.Count, "tracked parts = seen parts");

            // Second identical poll: nothing new except nothing (records are not re-read).
            fake.Asked.Clear();
            Snapshot s2 = sr.Poll(tr, T0.AddSeconds(1), true, false);
            List<Ev> ev2 = tr.Process(s2);
            Events(ev2, "second identical poll");
            bool recordRead = false;
            foreach (string id in fake.Asked) if (id.EndsWith(".\"Auftrag\"", StringComparison.Ordinal)) recordRead = true;
            Check(!recordRead, "known parts' records are not read again");
        }

        /// <summary>Copies a slot's whole record (all members) to another slot and empties the source.</summary>
        static void MoveRecord(Dictionary<string, object> v, string fromLoc, string toLoc)
        {
            string from = NodeMap.SlotByLoc[fromLoc].Prefix, to = NodeMap.SlotByLoc[toLoc].Prefix;
            foreach (string m in NodeMap.RecordMembers)
            {
                object x = v[NodeMap.Member(from, m)];
                v[NodeMap.Member(to, m)] = x;
                v[NodeMap.Member(from, m)] = x is string ? (object)(m == "Element_ID" ? "0" : "") : Convert.ChangeType(0, x.GetType(), CultureInfo.InvariantCulture);
            }
        }

        /// <summary>
        /// The findings' buffer table (14:00) had 48 parts; the CSV (read later) has 45 and the 3 others elsewhere:
        /// 58919_2_001 frame Fach[23] -> Austransport[2].P0, 58957_1_001 sashes Fach[26].P0/P1 -> Fahrwagen[0]/[1].
        /// Rebuild 14:00 from the CSV, poll it, then poll the CSV: exactly those 3 moves.
        /// </summary>
        static void TestSurveyMovement(Dictionary<string, object> survey)
        {
            var at1400 = new Dictionary<string, object>(survey, StringComparer.Ordinal);
            MoveRecord(at1400, "station:3.1", "buffer:24.1");
            MoveRecord(at1400, "carriage:1", "buffer:27.1");
            MoveRecord(at1400, "carriage:2", "buffer:27.2");
            var fake = new FakeReader(at1400);
            var sr = new SnapshotReader(fake, 100);
            Tracker tr = NewTracker();
            Snapshot s = sr.Poll(tr, T0, true, true);
            List<Ev> ev = tr.Process(s);
            Ev fill = OfKind(ev, Ev.Fill).Count == 1 ? OfKind(ev, Ev.Fill)[0] : null;
            Check(fill != null && Equals(fill.Get("parts"), 48), "14:00: 48 parts in the buffer (findings 6.8)");
            Ev p27 = Find(ev, Ev.PartSeen, "where", "buffer:27.2");
            Check(p27 != null && (string)p27.Get("scan") == "05895701010132", "14:00: Fach[26].Position[1] -> buffer:27.2 = 05895701010132");

            // The CSV, 1 s later (FakeReader shares no state with the 14:00 table).
            var sr2 = new SnapshotReader(new FakeReader(survey), 100);
            Snapshot s2 = sr2.Poll(tr, T0.AddSeconds(1), true, false);
            var moves = new List<Ev>();
            foreach (Ev e in tr.Process(s2)) if (e.Kind != Ev.Fill && e.Kind != Ev.State && e.Kind != Ev.Counter && e.Kind != Ev.Alarm) moves.Add(e);
            Events(moves, "14:00 -> CSV",
                Moved("05895701010112", "buffer:27.1", "carriage:1"),
                Moved("05895701010132", "buffer:27.2", "carriage:2"),
                Moved("05891902010102", "buffer:24.1", "station:3.1"));
            Eq(T0, tr.State.Parts["05891902010102"].EnteredBuffer, "entered buffer kept after leaving it");
        }

        static CollectorConfig TestConfig(string dir)
        {
            var c = new CollectorConfig();
            c.DataDir = dir;
            c.PollMs = 200;
            return c;
        }

        static List<string> EventLines(string dir)
        {
            var l = new List<string>();
            string[] files = Directory.GetFiles(Path.Combine(dir, "events"), "*.jsonl");
            Array.Sort(files, StringComparer.Ordinal);
            foreach (string f in files) l.AddRange(File.ReadAllLines(f, Encoding.UTF8));
            return l;
        }

        static void TestLoop(Dictionary<string, object> survey)
        {
            string dir = TempDir("loop");
            try
            {
                FakeReader fake = null;
                ReaderFactory factory = delegate(string url, int timeout) { fake = new FakeReader(survey); return fake; };
                var stop = new ManualResetEvent(false);
                int rc = new CollectorLoop(TestConfig(dir), factory).Run(stop, true, "test");
                Eq(0, rc, "once exit code");
                Check(fake != null && fake.Disposed, "reader disposed at the end");
                List<string> lines = EventLines(dir);
                Check(lines.Count > 50, "events written (" + lines.Count + ")");
                long prev = 0;
                bool mono = true;
                foreach (string line in lines)
                {
                    long seq = long.Parse(line.Substring(7, line.IndexOf(',') - 7), CultureInfo.InvariantCulture);
                    if (seq != prev + 1) mono = false;
                    prev = seq;
                }
                Check(mono, "seq 1, 2, 3 ... without gaps");
                Check(lines[0].Contains("\"kind\":\"collector\",\"msg\":\"start (test)\""), "first event = collector start: " + lines[0]);
                Check(lines[1].Contains("\"msg\":\"connected\""), "second event = connected: " + lines[1]);
                Check(lines[lines.Count - 1].Contains("\"msg\":\"stop\""), "last event = collector stop");
                Check(System.Text.RegularExpressions.Regex.IsMatch(lines[0], "^\\{\"seq\":1,\"t\":\"\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}[+-]\\d\\d:\\d\\d\",\"kind\":"), "line format seq,t,kind: " + lines[0]);
                int seen = 0;
                foreach (string line in lines) if (line.Contains("\"kind\":\"part_seen\"")) seen++;
                if (_verbose) { Console.WriteLine("    " + lines[0]); foreach (string line in lines) if (line.Contains("station:1.1")) Console.WriteLine("    " + line); }

                string partsJson = File.ReadAllText(Path.Combine(dir, "parts.json"), Encoding.UTF8);
                var st = new TrackerState();
                StateCodec.LoadParts(partsJson, st);
                Eq(seen, st.Parts.Count, "parts.json holds every seen part");
                Part p;
                Check(st.Parts.TryGetValue("05895501010112", out p) && p.Where == "station:1.1" && p.Rec.Order == "58955" && p.Initial && p.Path.Count == 1, "parts.json record of 05895501010112");
                string stateJson = File.ReadAllText(Path.Combine(dir, "state.json"), Encoding.UTF8);
                var st2 = new TrackerState();
                StateCodec.LoadState(stateJson, st2);
                Eq(prev, st2.Seq, "state.json seq = last event seq");
                Check(st2.EverPolled, "state.json everPolled");
                Eq(96, st2.FillPercent, "state.json fill percent");
                Check(!File.Exists(Path.Combine(dir, "parts.json.tmp")), "no temp file left");

                // Restart on the same data: no new part events, seq continues.
                rc = new CollectorLoop(TestConfig(dir), factory).Run(stop, true, "test");
                Eq(0, rc, "second once exit code");
                List<string> lines2 = EventLines(dir);
                List<string> added = lines2.GetRange(lines.Count, lines2.Count - lines.Count);
                Eq(3, added.Count, "restart on unchanged line writes only start, connected, stop (" + string.Join(" | ", added.ToArray()) + ")");
                if (added.Count > 0) Check(added[0].StartsWith("{\"seq\":" + (prev + 1) + ",", StringComparison.Ordinal), "seq continues after restart: " + added[0]);
            }
            finally { try { Directory.Delete(dir, true); } catch (Exception) { } }
        }

        static void TestReconnect(Dictionary<string, object> survey)
        {
            string dir = TempDir("reconnect");
            try
            {
                int connects = 0;
                ReaderFactory factory = delegate(string url, int timeout)
                {
                    connects++;
                    if (connects == 1) throw new IOException("fake: connection refused");
                    var f = new FakeReader(survey);
                    if (connects == 2) f.FailAfter = DateTime.Now.AddSeconds(1);   // drops after ~5 polls
                    return f;
                };
                // once without a connection: exit code 3, a "connection lost" event.
                int rc = new CollectorLoop(TestConfig(dir), factory).Run(new ManualResetEvent(false), true, "test");
                Eq(3, rc, "once without connection exit code");
                List<string> l = EventLines(dir);
                Check(l.Count == 3 && l[1].Contains("\"msg\":\"connection lost: connect failed: fake: connection refused\""), "connection lost event: " + (l.Count > 1 ? l[1] : ""));

                // Normal loop for ~7 s: connects, polls, drops, waits 5 s, comes back.
                var stop = new ManualResetEvent(false);
                var loop = new CollectorLoop(TestConfig(dir), factory);
                var timer = new Timer(delegate { stop.Set(); }, null, 7000, Timeout.Infinite);
                rc = loop.Run(stop, false, "test");
                timer.Dispose();
                List<string> l2 = EventLines(dir);
                var msgs = new List<string>();
                foreach (string line in l2.GetRange(l.Count, l2.Count - l.Count))
                    if (line.Contains("\"kind\":\"collector\"")) msgs.Add(line.Substring(line.IndexOf("\"msg\":", StringComparison.Ordinal)));
                string joined = string.Join(" | ", msgs.ToArray());
                Eq("\"msg\":\"start (test)\"} | \"msg\":\"connected\"} | \"msg\":\"connection lost: read failed: fake: connection reset\"} | \"msg\":\"connection back\"} | \"msg\":\"stop\"}", joined, "collector events over a drop");
                Check(connects == 3, "reconnected once (" + connects + " connects)");
                Check(loop.Polls >= 4, "polled before and after the drop (" + loop.Polls + ")");
            }
            finally { try { Directory.Delete(dir, true); } catch (Exception) { } }
        }

        // ------------------------------------------------------------------ tests: scripted sequences

        static void TestJourney()
        {
            Line line = StdLine();
            Tracker tr = Started(line);
            Events(line.Poll(tr, "infeed=" + S1), "infeed", Seen(S1, "infeed", false));
            Events(line.Poll(tr, "infeed=" + S1), "unchanged");
            Events(line.Poll(tr, "carriage:1=" + S1), "carriage", Moved(S1, "infeed", "carriage:1"));
            Events(line.Poll(tr, "buffer:27.1=" + S1), "buffer", Moved(S1, "carriage:1", "buffer:27.1"));
            DateTime inBuffer = line.T.AddSeconds(-1);
            Events(line.Poll(tr, "buffer:27.1=" + S1), "unchanged in buffer");
            Events(line.Poll(tr, "station:2.1=" + S1), "station", Moved(S1, "buffer:27.1", "station:2.1"));
            Part p = tr.State.Parts[S1];
            Eq(inBuffer, p.EnteredBuffer, "entered buffer time");
            Eq("infeed>carriage:1>buffer:27.1>station:2.1", string.Join(">", new List<PathStep>(p.Path).ConvertAll(delegate(PathStep s) { return s.Where; }).ToArray()), "path");
            DateTime firstMiss = line.T;
            Events(line.Poll(tr), "missing 1");
            Events(line.Poll(tr), "missing 2");
            List<Ev> g = line.Poll(tr);
            Events(g, "missing 3 = gone", Gone(S1, "station:2.1"));
            if (g.Count == 1) Eq(firstMiss, g[0].T, "gone time = first poll without it");
            Check(!tr.State.Parts.ContainsKey(S1), "gone part dropped from parts");
            Events(line.Poll(tr, "infeed=" + S1), "same scan again later = new part", Seen(S1, "infeed", false));
        }

        static void TestFirstPoll()
        {
            Line line = StdLine();
            Tracker tr = NewTracker();
            Events(line.Poll(tr, "buffer:3.1=" + S2, "station:1.1=" + S1), "first poll", Seen(S2, "buffer:3.1", true), Seen(S1, "station:1.1", true));
            Events(line.Poll(tr, "buffer:3.1=" + S2, "station:1.1=" + S1, "infeed=" + S3), "second poll", Seen(S3, "infeed", false));
            Check(tr.State.Parts[S2].Initial && !tr.State.Parts[S3].Initial, "Initial flag in parts");
            Eq(DateTime.MinValue, tr.State.Parts[S3].EnteredBuffer, "infeed part not in buffer yet");
            Eq(T0, tr.State.Parts[S2].EnteredBuffer, "initial part in buffer: entered = first seen");
        }

        static void TestBriefVanish()
        {
            Line line = StdLine();
            Tracker tr = Started(line);
            line.Poll(tr, "buffer:27.1=" + S1);
            Events(line.Poll(tr), "vanish 1");
            Events(line.Poll(tr, "carriage:2=" + S1), "reappears elsewhere = moved only", Moved(S1, "buffer:27.1", "carriage:2"));
            Events(line.Poll(tr), "vanish 1");
            Events(line.Poll(tr), "vanish 2");
            Events(line.Poll(tr, "carriage:2=" + S1), "reappears in the same slot = nothing");
            Eq(0, tr.State.Parts[S1].Missing, "miss counter reset");
            Events(line.Poll(tr), "vanish 1");
            Events(line.Poll(tr), "vanish 2");
            Events(line.Poll(tr, "station:3.1=" + S1), "after 2 misses still moved", Moved(S1, "carriage:2", "station:3.1"));
        }

        static void TestSlotSwap()
        {
            Line line = StdLine();
            Tracker tr = Started(line);
            line.Poll(tr, "buffer:1.1=" + S1);
            Events(line.Poll(tr, "buffer:1.1=" + S2), "A -> B directly", Seen(S2, "buffer:1.1", false));
            Events(line.Poll(tr, "buffer:1.1=" + S2), "B stays");
            Events(line.Poll(tr, "buffer:1.1=" + S2), "A gone after 3", Gone(S1, "buffer:1.1"));
            Events(line.Poll(tr, "buffer:1.1=0"), "\"0\" is empty");
            Events(line.Poll(tr, "buffer:1.1=00000000000000"), "all zeros is empty");
            Events(line.Poll(tr, "buffer:1.1=  "), "blank is empty", Gone(S2, "buffer:1.1"));
            Events(line.Poll(tr, "infeed= " + S3 + " "), "Scan_ID is trimmed", Seen(S3, "infeed", false));
        }

        static void TestDuplicate()
        {
            Line line = StdLine();
            // Both slots at once with no history: the most downstream one, logged.
            Tracker tr = NewTracker();
            Events(line.Poll(tr, "buffer:27.1=" + S1, "carriage:1=" + S1), "dup at first sight", Seen(S1, "carriage:1", true));
            Check(tr.Messages.Count == 0, "old buffer copy + downstream slot is the expected pattern: not logged");
            Events(line.Poll(tr, "buffer:27.1=" + S1, "carriage:1=" + S1), "dup persists");
            Events(line.Poll(tr, "carriage:1=" + S1), "buffer copy cleared");
            // An unexpected duplicate (two transport slots) is logged once.
            Events(line.Poll(tr, "carriage:1=" + S1, "station:1.2=" + S1), "carriage + station", Moved(S1, "carriage:1", "station:1.2"));
            Check(tr.Messages.Count == 1 && tr.Messages[0].Contains("is in 2 slots"), "unexpected duplicate logged");
            Events(line.Poll(tr, "carriage:1=" + S1, "station:1.2=" + S1), "persists");
            Check(tr.Messages.Count == 0, "same duplicate not logged again");

            // Retrieval: in buffer, then also on the carriage (buffer not cleared yet) -> carriage.
            Tracker t2 = Started(line);
            line.Poll(t2, "buffer:6.1=" + S2);
            Events(line.Poll(t2, "buffer:6.1=" + S2, "carriage:1=" + S2), "retrieval", Moved(S2, "buffer:6.1", "carriage:1"));
            Events(line.Poll(t2, "carriage:1=" + S2), "buffer cleared");
            // Output: carriage and station both -> station.
            Events(line.Poll(t2, "carriage:1=" + S2, "station:1.2=" + S2), "handover to station", Moved(S2, "carriage:1", "station:1.2"));

            // Storing: on the carriage, then also in the buffer (carriage copy not cleared yet) -> the new slot.
            Tracker t3 = Started(line);
            line.Poll(t3, "carriage:2=" + S3);
            Events(line.Poll(t3, "carriage:2=" + S3, "buffer:21.1=" + S3), "storing: new slot wins", Moved(S3, "carriage:2", "buffer:21.1"));
            Events(line.Poll(t3, "carriage:2=" + S3, "buffer:21.1=" + S3), "stale carriage copy: stays");
            Events(line.Poll(t3, "buffer:21.1=" + S3), "carriage cleared");
        }

        static void TestUnreadable()
        {
            Line line = StdLine();
            Tracker tr = Started(line);
            line.Poll(tr, "buffer:5.1=" + S1);
            for (int i = 0; i < 5; i++) Events(line.Poll(tr, "buffer:5.1=<null>"), "slot unreadable " + i);
            Events(line.Poll(tr, "buffer:5.1=" + S1), "readable again: nothing");

            // A new Scan_ID whose record cannot be read: waits, then reported without a record.
            Tracker t2 = Started(line);
            Events(line.Poll(t2, "infeed=99999999999999"), "no record 1");
            Events(line.Poll(t2, "infeed=99999999999999"), "no record 2");
            Events(line.Poll(t2, "infeed=99999999999999"), "no record 3 -> seen without", Seen("99999999999999", "infeed", false));
        }

        static PartRecord Rec(string scan, string order, string pos, string element, int func, int h, int w)
        {
            return new PartRecord { Scan = scan, Order = order, Pos = pos, Element = element, Func = func, H = h, W = w, Side = h, Sashes = 1 };
        }

        static string SeenRec(PartRecord r, string where, bool initial)
        {
            return "{\"kind\":\"part_seen\",\"scan\":\"" + r.Scan + "\",\"element\":" + Json.Str(r.Element) + ",\"order\":" + Json.Str(r.Order) +
                   ",\"pos\":" + Json.Str(r.Pos) + ",\"func\":" + r.Func + ",\"h\":" + r.H + ",\"w\":" + r.W + ",\"side\":" + r.Side +
                   ",\"where\":\"" + where + "\"" + (initial ? ",\"initial\":true" : "") + "}";
        }

        sealed class LivePoller
        {
            public Line L;
            public Tracker Tr;
            int _poll;

            /// <summary>One poll; buffer slots are read only every 5th poll (the others drop their buffer pairs).</summary>
            public List<Ev> Next(params string[] pairs)
            {
                L.ReadBuffer = _poll % 5 == 0;
                _poll++;
                var keep = new List<string>();
                foreach (string pr in pairs) if (L.ReadBuffer || !pr.StartsWith("buffer:", StringComparison.Ordinal)) keep.Add(pr);
                return L.Poll(Tr, keep.ToArray());
            }
        }

        /// <summary>
        /// README "Live check 2026-12-01": Scan 05898202010112 in buffer:20.1, also in bcarriage:1 for ~10 s, then
        /// buffer cleared + carriage:1, then bcarriage:1, then station:1.1 overwriting 05898201010112.
        /// </summary>
        static void TestLiveOutput()
        {
            const string X = "05898202010112", Y = "05898201010112";
            var line = new Line();
            PartRecord rx = Rec(X, "58982", "2", "58982_2_001", 200, 1100, 800), ry = Rec(Y, "58982", "1", "58982_1_001", 200, 1200, 900);
            line.Add(rx); line.Add(ry);
            var lp = new LivePoller { L = line, Tr = NewTracker() };
            Tracker tr = lp.Tr;

            Events(lp.Next("buffer:20.1=" + X, "station:1.1=" + Y), "first poll", SeenRec(rx, "buffer:20.1", true), SeenRec(ry, "station:1.1", true));
            DateTime pickUp = line.T;
            Events(lp.Next("buffer:20.1=" + X, "bcarriage:1=" + X, "station:1.1=" + Y), "first downstream sighting", Moved(X, "buffer:20.1", "bcarriage:1"));
            var quiet = new List<Ev>();
            for (int i = 0; i < 9; i++) quiet.AddRange(lp.Next("buffer:20.1=" + X, "bcarriage:1=" + X, "station:1.1=" + Y));
            Events(quiet, "buffer + bcarriage together for 10 s: nothing more");
            Events(lp.Next("carriage:1=" + X, "station:1.1=" + Y), "buffer cleared + carriage:1", Moved(X, "bcarriage:1", "carriage:1"));
            quiet.Clear();
            for (int i = 0; i < 9; i++) quiet.AddRange(lp.Next("carriage:1=" + X, "station:1.1=" + Y));
            Events(quiet, "on the carriage");
            Events(lp.Next("bcarriage:1=" + X, "station:1.1=" + Y), "back on bcarriage:1", Moved(X, "carriage:1", "bcarriage:1"));
            for (int i = 0; i < 10; i++) lp.Next("bcarriage:1=" + X, "station:1.1=" + Y);
            List<Ev> arrive = lp.Next("station:1.1=" + X);
            Events(arrive, "arrives at station:1.1, overwriting the previous part",
                Moved(X, "bcarriage:1", "station:1.1"),
                "{\"kind\":\"part_gone\",\"scan\":\"" + Y + "\",\"from\":\"station:1.1\",\"overwritten\":true}");
            if (arrive.Count == 2) Eq(arrive[0].T, arrive[1].T, "overwritten part gone at the arrival poll");
            quiet.Clear();
            for (int i = 0; i < 300; i++) quiet.AddRange(lp.Next("station:1.1=" + X));
            Events(quiet, "station slot never cleared: the part just stays");
            Part p = tr.State.Parts[X];
            Eq(T0, p.EnteredBuffer, "entered buffer");
            Eq(pickUp, p.LeftBuffer, "left buffer = first sighting outside it");
            Eq("buffer:20.1>bcarriage:1>carriage:1>bcarriage:1>station:1.1", string.Join(">", p.Path.ConvertAll(delegate(PathStep st) { return st.Where; }).ToArray()), "path");
            Check(!tr.State.Parts.ContainsKey(Y), "overwritten part dropped");
        }

        static void TestStationOverwrite()
        {
            Line line = StdLine();
            Tracker tr = Started(line);
            line.Poll(tr, "station:2.1=" + S1);
            var l = new List<Ev>();
            for (int i = 0; i < 100; i++) l.AddRange(line.Poll(tr, "station:2.1=" + S1));
            Events(l, "old part stays in the station slot");
            Events(line.Poll(tr, "station:2.1=" + S2), "overwritten directly (new part not seen before)",
                Seen(S2, "station:2.1", false), "{\"kind\":\"part_gone\",\"scan\":\"" + S1 + "\",\"from\":\"station:2.1\",\"overwritten\":true}");
            // If a station slot is cleared after all, the normal rule applies (no "overwritten").
            Events(line.Poll(tr), "cleared 1");
            Events(line.Poll(tr), "cleared 2");
            Events(line.Poll(tr), "cleared 3", Gone(S2, "station:2.1"));
        }

        static void TestStaleBuffer()
        {
            Line line = StdLine();
            var tr = new Tracker(new TrackerOptions { FillMinSeconds = 0 }, new TrackerState());
            tr.Process(line.Snap(tr));
            line.Poll(tr, "buffer:5.1=" + S1, "buffer:6.1=" + S2);
            Snapshot s = line.Snap(tr, "buffer:5.1=" + S1, "buffer:6.1=" + S2, "bcarriage:1=" + S1);
            List<Ev> ev = tr.Process(s);
            Events(OfKind(ev, Ev.PartMoved), "pick-up", Moved(S1, "buffer:5.1", "bcarriage:1"));
            Events(OfKind(ev, Ev.Fill), "lingering copy is not buffer stock", "{\"kind\":\"fill\",\"percent\":null,\"free\":null,\"parts\":1,\"elements\":1}");
            // A hand-over gap in which only the old buffer copy shows it: no move back, no miss.
            var l = new List<Ev>();
            for (int i = 0; i < 60; i++) l.AddRange(line.Poll(tr, "buffer:5.1=" + S1, "buffer:6.1=" + S2));
            Events(l, "only the old buffer copy for 60 polls (< 60 s)");
            Eq(0, tr.State.Parts[S1].Missing, "no miss counted");
            Events(line.Poll(tr, "buffer:5.1=" + S1, "buffer:6.1=" + S2), "after 60 s: taken as back in the buffer", Moved(S1, "bcarriage:1", "buffer:5.1"));
            Events(line.Poll(tr, "buffer:5.1=" + S1, "buffer:6.1=" + S2, "bcarriage:2=" + S1), "picked up again", Moved(S1, "buffer:5.1", "bcarriage:2"));
            Events(line.Poll(tr, "buffer:5.1=" + S1, "buffer:6.1=" + S2, "carriage:1=" + S1), "hand-over to the carriage", Moved(S1, "bcarriage:2", "carriage:1"));
        }

        /// <summary>
        /// Buffer slots are read only every 5th poll. A part stored from the carriage into a buffer slot with no overlap
        /// is in no slot read for up to 4 polls: no gone + seen, exactly one move. One empty buffer read is no gone.
        /// </summary>
        static void TestBufferPollGaps()
        {
            Line line = StdLine();
            var lp = new LivePoller { L = line, Tr = NewTracker() };
            Tracker tr = lp.Tr;
            Events(lp.Next(), "poll 0 (full): empty line");
            var all = new List<Ev>();
            all.AddRange(lp.Next("carriage:1=" + S1));                        // 1: on the carriage
            for (int i = 2; i <= 4; i++) all.AddRange(lp.Next());             // 2-4: stored, buffer not read yet
            all.AddRange(lp.Next("buffer:12.3=" + S1));                       // 5: buffer read shows it
            for (int i = 6; i <= 20; i++) all.AddRange(lp.Next("buffer:12.3=" + S1));
            Events(all, "carriage -> buffer without overlap", Seen(S1, "carriage:1", false), Moved(S1, "carriage:1", "buffer:12.3"));
            Eq(0, tr.State.Parts[S1].Missing, "no miss left");

            // Storing slower than one buffer period: one miss at a buffer read, then the move.
            all.Clear();
            all.AddRange(lp.Next("carriage:2=" + S2, "buffer:12.3=" + S1));   // 21: seen
            for (int i = 22; i <= 29; i++) all.AddRange(lp.Next("buffer:12.3=" + S1));   // 25 = buffer read: a miss
            all.AddRange(lp.Next("buffer:30.1=" + S2, "buffer:12.3=" + S1));  // 30: buffer read shows it
            Events(OfKind(all, Ev.PartGone), "slow store: no gone");
            Events(OfKind(all, Ev.PartMoved), "slow store: one move", Moved(S2, "carriage:2", "buffer:30.1"));

            // One empty buffer read (glitch): no gone, no move, nothing.
            all.Clear();
            for (int i = 31; i <= 34; i++) all.AddRange(lp.Next("buffer:12.3=" + S1, "buffer:30.1=" + S2));
            all.AddRange(lp.Next("buffer:30.1=" + S2));                       // 35: buffer:12.3 read empty
            for (int i = 36; i <= 39; i++) all.AddRange(lp.Next("buffer:30.1=" + S2));
            for (int i = 40; i <= 50; i++) all.AddRange(lp.Next("buffer:12.3=" + S1, "buffer:30.1=" + S2));
            Events(all, "one empty buffer read");
            Eq(0, tr.State.Parts[S1].Missing, "miss cleared at the next buffer read");

            // Really gone from the buffer: part_gone at the 3rd empty buffer read, t = the first one.
            all.Clear();
            DateTime firstMiss = DateTime.MinValue;
            List<Ev> gone = null;
            for (int i = 51; i <= 70; i++)
            {
                if (i == 55) firstMiss = line.T;
                List<Ev> ev = lp.Next("buffer:30.1=" + S2);
                if (i == 65) gone = ev;
                all.AddRange(ev);
            }
            Events(all, "gone after 3 buffer reads", Gone(S1, "buffer:12.3"));
            Check(gone != null && gone.Count == 1, "gone at the 3rd empty buffer read (poll 65)");
            if (gone != null && gone.Count == 1) Eq(firstMiss, gone[0].T, "gone time = first buffer read without it");
        }

        static void TestRecordRetry()
        {
            // The record read at the first buffer read fails: retried at the next buffer read, not reported without.
            Line line = StdLine();
            line.FailRecord[S2] = 1;
            var lp = new LivePoller { L = line, Tr = NewTracker() };
            var all = new List<Ev>();
            for (int i = 0; i <= 4; i++) all.AddRange(lp.Next("buffer:3.1=" + S2));
            Events(all, "record failed at poll 0, transport polls 1-4 do not count");
            Events(lp.Next("buffer:3.1=" + S2), "poll 5 (buffer read): record read, part_seen with it (first poll of the run: initial)", Seen(S2, "buffer:3.1", true));

            // A record that never reads: reported without it after 3 buffer reads (polls 5, 10, 15), not 3 polls.
            Line l2 = StdLine();
            l2.FailRecord[S3] = 1000;
            var lp2 = new LivePoller { L = l2, Tr = NewTracker() };
            lp2.Next();
            all.Clear();
            List<Ev> at15 = null;
            for (int i = 1; i <= 15; i++)
            {
                List<Ev> ev = lp2.Next("buffer:4.1=" + S3);
                if (i == 15) at15 = ev; else all.AddRange(ev);
            }
            Events(all, "polls 1-14: still waiting for the record");
            Events(at15, "poll 15: third failed read -> seen without record", "{\"kind\":\"part_seen\",\"scan\":\"" + S3 + "\",\"element\":null,\"order\":null,\"pos\":null,\"func\":null,\"h\":null,\"w\":null,\"side\":null,\"where\":\"buffer:4.1\"}");
        }

        static void TestFormats()
        {
            var line = new Line();
            PartRecord a = Rec("00263501010112", "2635", "1", "2635_1_001", 200, 1000, 700);
            PartRecord b = Rec("05899501010102", "58995", "1", "58995_1", 101, 1500, 1500);
            line.Add(a); line.Add(b);
            Tracker tr = Started(line);
            Events(line.Poll(tr, "infeed=" + a.Scan, "carriage:1=" + b.Scan), "order/pos from the record only",
                SeenRec(a, "infeed", false), SeenRec(b, "carriage:1", false));
        }

        static void TestClock()
        {
            Line line = StdLine();
            Tracker tr = Started(line);
            DateTime pc = new DateTime(2026, 12, 1, 9, 0, 0);
            Snapshot s = line.Snap(tr);
            s.PcUtc = pc; s.PlcClock = pc.AddSeconds(204.04);
            s.Complete = new List<CompleteEntry> { Entry("58982_2_001", 200, "2026-12-01T09:03:24.000", 20) };
            List<Ev> ev = tr.Process(s);
            Events(OfKind(ev, Ev.Clock), "first reading", "{\"kind\":\"clock\",\"plcOffsetSec\":204,\"plcTime\":\"2026-12-01T09:03:24.040\"}");
            List<Ev> c = OfKind(ev, Ev.ElementComplete);
            string expectedLocal = Json.Time(DateTime.SpecifyKind(pc, DateTimeKind.Utc).ToLocalTime());
            Check(c.Count == 1 && (string)c[0].Get("time") == expectedLocal && (string)c[0].Get("plcTime") == "2026-12-01T09:03:24.000",
                "element_complete time corrected by the offset (" + (c.Count == 1 ? c[0].Body() : "none") + ", expected time " + expectedLocal + ")");
            Snapshot s2 = line.Snap(tr);
            s2.PcUtc = pc.AddSeconds(60); s2.PlcClock = s2.PcUtc.AddSeconds(205.9);
            Events(OfKind(tr.Process(s2), Ev.Clock), "drift <= 2 s: no event");
            Snapshot s3 = line.Snap(tr);
            s3.PcUtc = pc.AddSeconds(120); s3.PlcClock = s3.PcUtc.AddSeconds(-0.5);
            Events(OfKind(tr.Process(s3), Ev.Clock), "PLC clock set", "{\"kind\":\"clock\",\"plcOffsetSec\":-0.5,\"plcTime\":\"2026-12-01T09:01:59.500\"}");
            var st = new TrackerState();
            StateCodec.LoadState(StateCodec.StateToJson(tr.State), st);
            Eq(-0.5, st.PlcOffsetSec, "plcOffsetSec in state.json");
        }

        static void TestRestart()
        {
            Line line = StdLine();
            Tracker tr = Started(line);
            tr.Process(Counters(line, tr, 100, 50, true));
            line.Poll(tr, "buffer:27.1=" + S1, "buffer:3.1=" + S2, "carriage:1=" + S3);
            line.Poll(tr, "buffer:27.1=" + S1, "buffer:3.1=" + S2, "carriage:1=" + S3);

            // Save as the store would, then "restart" with a fresh tracker from the saved text.
            string parts = StateCodec.PartsToJson(tr.State, line.T);
            tr.State.Seq = 1234;
            string state = StateCodec.StateToJson(tr.State);
            var st = new TrackerState();
            StateCodec.LoadState(state, st);
            StateCodec.LoadParts(parts, st);
            Eq(1234, st.Seq, "seq reloaded");
            Eq(3, st.Parts.Count, "parts reloaded");
            Part p1 = st.Parts[S1];
            Eq("buffer:27.1", p1.Where, "where reloaded");
            Eq(tr.State.Parts[S1].FirstSeen, p1.FirstSeen, "firstSeen reloaded");
            Eq(tr.State.Parts[S1].EnteredBuffer, p1.EnteredBuffer, "enteredBuffer reloaded");
            Eq("58955_1_001", p1.Rec.Element, "record reloaded");
            Eq(200, p1.Rec.Func, "func reloaded");

            Tracker t2 = new Tracker(new TrackerOptions(), st);
            line.T = line.T.AddMinutes(10);   // collector was down 10 minutes
            DateTime restart = line.T;
            string s4 = "05894901010102";
            line.Add(s4, "58949", "1", "58949_1_001", 100, 2000, 900);
            // S1 still there, S2 moved to a station while we were down, S3 left, a new part on the infeed.
            List<Ev> ev = t2.Process(Counters(line, t2, 100, 51, true, "buffer:27.1=" + S1, "station:4.1=" + S2, "infeed=" + s4));
            var partEv = new List<Ev>();
            foreach (Ev e in ev) if (e.Kind != Ev.Fill) partEv.Add(e);
            Events(partEv, "first poll after restart",
                "{\"kind\":\"part_seen\",\"scan\":\"" + s4 + "\",\"element\":\"58949_1_001\",\"order\":\"58949\",\"pos\":\"1\",\"func\":100,\"h\":2000,\"w\":900,\"side\":2000,\"where\":\"infeed\",\"initial\":true}",
                Moved(S2, "buffer:3.1", "station:4.1"),
                "{\"kind\":\"counter\",\"name\":\"DB_HMI.Produktionsdaten.Stueckzahl_Vollstaendiges Element_Gesamt\",\"total\":51}");
            Events(line.Poll(t2, "buffer:27.1=" + S1, "station:4.1=" + S2, "infeed=" + s4), "2nd poll after restart");
            List<Ev> ev3 = line.Poll(t2, "buffer:27.1=" + S1, "station:4.1=" + S2, "infeed=" + s4);
            Events(ev3, "missing part gone after restart", Gone(S3, "carriage:1"));
            if (ev3.Count == 1) Eq(restart, ev3[0].T, "gone time = restart time");
            Eq(1, t2.State.Parts[S1].Path.Count, "continuing part keeps its path, no extra step");
            Eq(2, t2.State.Parts[S2].Path.Count, "moved part path grows");
        }

        /// <summary>A snapshot with slots plus a state bit and two counters.</summary>
        static Snapshot Counters(Line line, Tracker tr, long single, long complete, bool auto, params string[] pairs)
        {
            Snapshot s = line.Snap(tr, pairs);
            s.Counters["DB_HMI.Produktionsdaten.Stueckzahl_Einzelelement_Gesamt"] = single;
            s.Counters["DB_HMI.Produktionsdaten.Stueckzahl_Vollstaendiges Element_Gesamt"] = complete;
            s.States["DB_Allgemein.Betriebsart_Anlage.Automatik.Status.Aktiv"] = auto;
            return s;
        }

        static CompleteEntry Entry(string element, int func, string plcTime, params int[] fachs)
        {
            return new CompleteEntry { Element = element, Func = func, PlcTime = plcTime, Fachs = fachs };
        }

        static void TestComplete()
        {
            Line line = StdLine();
            Tracker tr = Started(line);
            line.Poll(tr, "buffer:27.1=" + S1, "buffer:6.1=" + S2);
            Snapshot s = line.Snap(tr, "buffer:27.1=" + S1, "buffer:6.1=" + S2);
            s.Complete = new List<CompleteEntry> { Entry("58955_1_001", 801, "2026-12-01T09:00:01.000", 6, 27), Entry("0", 0, null) };
            List<Ev> ev = tr.Process(s);
            Events(OfKind(ev, Ev.ElementComplete), "complete",
                "{\"kind\":\"element_complete\",\"element\":\"58955_1_001\",\"func\":801,\"fachs\":[6,27],\"plcTime\":\"2026-12-01T09:00:01.000\",\"time\":null}");
            Check(tr.State.Parts[S1].Complete == s.Time && tr.State.Parts[S2].Complete == s.Time, "parts of the element get the complete time");
            Eq("2026-12-01T09:00:01.000", tr.State.Parts[S1].CompletePlc, "completePlc");

            Snapshot s2 = line.Snap(tr, "buffer:27.1=" + S1, "buffer:6.1=" + S2);
            s2.Complete = new List<CompleteEntry> { Entry("58955_1_001", 801, "2026-12-01T09:00:01.000", 6, 27) };
            Events(OfKind(tr.Process(s2), Ev.ElementComplete), "same entry again: deduped");

            Snapshot s3 = line.Snap(tr);
            s3.Complete = new List<CompleteEntry> { Entry("58955_1_001", 801, "2026-12-01T11:30:00.000", 2), Entry("58955_1_001", 801, "2026-12-01T09:00:01.000", 6, 27) };
            Events(OfKind(tr.Process(s3), Ev.ElementComplete), "same element, new PLC time = new entry",
                "{\"kind\":\"element_complete\",\"element\":\"58955_1_001\",\"func\":801,\"fachs\":[2],\"plcTime\":\"2026-12-01T11:30:00.000\",\"time\":null}");

            // Dedupe survives a restart.
            var st = new TrackerState();
            StateCodec.LoadState(StateCodec.StateToJson(tr.State), st);
            Tracker t2 = new Tracker(new TrackerOptions(), st);
            Snapshot s4 = line.Snap(t2);
            s4.Complete = s3.Complete;
            Events(OfKind(t2.Process(s4), Ev.ElementComplete), "after restart: deduped");
        }

        static void TestStateCounterAlarm()
        {
            Line line = StdLine();
            Tracker tr = NewTracker();
            Snapshot s = line.Snap(tr);
            s.States["DB_Status.Gesamt.Stoerung"] = true;
            s.Counters["DB_HMI.Produktionsdaten.Stueckzahl_Einzelelement_Gesamt"] = 34343;
            s.Alarms["Stoer[0]"] = 0;
            s.Alarms["Stoer[24]"] = 8;
            var ev = new List<Ev>();
            foreach (Ev e in tr.Process(s)) if (e.Kind != Ev.Fill) ev.Add(e);
            Events(ev, "first values",
                "{\"kind\":\"state\",\"name\":\"DB_Status.Gesamt.Stoerung\",\"value\":true}",
                "{\"kind\":\"counter\",\"name\":\"DB_HMI.Produktionsdaten.Stueckzahl_Einzelelement_Gesamt\",\"total\":34343}",
                "{\"kind\":\"alarm\",\"word\":\"Stoer[24]\",\"bits\":[3]}");

            Snapshot s2 = line.Snap(tr);
            s2.States["DB_Status.Gesamt.Stoerung"] = true;
            s2.Counters["DB_HMI.Produktionsdaten.Stueckzahl_Einzelelement_Gesamt"] = 34343;
            s2.Alarms["Stoer[24]"] = 8;
            Events(tr.Process(s2), "unchanged");

            Snapshot s3 = line.Snap(tr);
            s3.States["DB_Status.Gesamt.Stoerung"] = false;
            s3.Counters["DB_HMI.Produktionsdaten.Stueckzahl_Einzelelement_Gesamt"] = 34345;
            s3.Alarms["Stoer[24]"] = 0;
            s3.Alarms["Warnung[1]"] = 0x8001;
            Events(tr.Process(s3), "changes",
                "{\"kind\":\"state\",\"name\":\"DB_Status.Gesamt.Stoerung\",\"value\":false}",
                "{\"kind\":\"counter\",\"name\":\"DB_HMI.Produktionsdaten.Stueckzahl_Einzelelement_Gesamt\",\"total\":34345}",
                "{\"kind\":\"alarm\",\"word\":\"Stoer[24]\",\"bits\":[]}",
                "{\"kind\":\"alarm\",\"word\":\"Warnung[1]\",\"bits\":[0,15]}");

            Snapshot s4 = line.Snap(tr);   // nothing readable: no events, values kept
            Events(tr.Process(s4), "unreadable values");
            Eq(false, tr.State.States["DB_Status.Gesamt.Stoerung"], "kept state");
        }

        static void TestFill()
        {
            Line line = StdLine();
            Tracker tr = NewTracker();
            Snapshot s = line.Snap(tr, "buffer:1.1=" + S1, "buffer:2.1=" + S2);
            s.FillPercent = 4; s.FillFree = 45;
            Events(OfKind(tr.Process(s), Ev.Fill), "first fill", "{\"kind\":\"fill\",\"percent\":4,\"free\":45,\"parts\":2,\"elements\":1}");
            Snapshot s2 = line.Snap(tr, "buffer:1.1=" + S1, "buffer:2.1=" + S2, "buffer:3.1=" + S3);
            s2.FillPercent = 6; s2.FillFree = 44;
            Events(OfKind(tr.Process(s2), Ev.Fill), "change within 60 s: held back");
            line.T = line.T.AddSeconds(60);
            Snapshot s3 = line.Snap(tr, "buffer:1.1=" + S1, "buffer:2.1=" + S2, "buffer:3.1=" + S3);
            s3.FillPercent = 6; s3.FillFree = 44;
            Events(OfKind(tr.Process(s3), Ev.Fill), "after 60 s", "{\"kind\":\"fill\",\"percent\":6,\"free\":44,\"parts\":3,\"elements\":2}");
            line.T = line.T.AddSeconds(120);
            Snapshot s4 = line.Snap(tr, "buffer:1.1=" + S1, "buffer:2.1=" + S2, "buffer:3.1=" + S3);
            s4.FillPercent = 6; s4.FillFree = 44;
            Events(OfKind(tr.Process(s4), Ev.Fill), "unchanged: none");
        }

        static void TestStore()
        {
            string dir = TempDir("store");
            try
            {
                string events = Path.Combine(dir, "events");
                Directory.CreateDirectory(events);
                var store = new Store(events, Path.Combine(dir, "parts.json"), Path.Combine(dir, "state.json"));
                TrackerState st = store.Load();
                Eq(0, store.Seq, "empty store seq");
                var day1 = new DateTime(2026, 12, 1, 23, 59, 59);
                store.Append(new List<Ev> { new Ev(day1, Ev.Collector).Set("msg", "a"), new Ev(day1, Ev.Collector).Set("msg", "b") }, day1);
                store.Append(new List<Ev> { new Ev(day1.AddSeconds(2), Ev.Collector).Set("msg", "c") }, day1.AddSeconds(2));
                Eq(3, store.Seq, "seq after appends");
                Check(File.Exists(Path.Combine(events, "2026-12-01.jsonl")) && File.Exists(Path.Combine(events, "2026-12-02.jsonl")), "one file per PC day");
                Eq("{\"seq\":3,\"t\":\"" + Json.Time(day1.AddSeconds(2)) + "\",\"kind\":\"collector\",\"msg\":\"c\"}", File.ReadAllText(Path.Combine(events, "2026-12-02.jsonl")).TrimEnd('\n'), "line text");
                store.Save(st, day1);

                // Lost state.json (seq 0) must not reuse seq numbers: the last line on disk wins.
                File.Delete(Path.Combine(dir, "state.json"));
                var store2 = new Store(events, Path.Combine(dir, "parts.json"), Path.Combine(dir, "state.json"));
                store2.Load();
                Eq(3, store2.Seq, "seq recovered from event files");
                // Damaged parts.json is ignored, not fatal.
                File.WriteAllText(Path.Combine(dir, "parts.json"), "{ broken");
                var store3 = new Store(events, Path.Combine(dir, "parts.json"), Path.Combine(dir, "state.json"));
                Eq(0, store3.Load().Parts.Count, "damaged parts.json -> no parts");

                // Retention: only own yyyy-MM-dd.jsonl files older than the window.
                File.WriteAllText(Path.Combine(events, "2026-10-30.jsonl"), "");
                File.WriteAllText(Path.Combine(events, "2026-10-31.jsonl"), "");
                File.WriteAllText(Path.Combine(events, "notes.txt"), "");
                File.WriteAllText(Path.Combine(events, "2026-01-01.jsonl.bak"), "");
                store2.Prune(new DateTime(2026, 12, 1), 31);
                Check(!File.Exists(Path.Combine(events, "2026-10-30.jsonl")), "old file removed");
                Check(File.Exists(Path.Combine(events, "2026-10-31.jsonl")), "file inside the window kept");
                Check(File.Exists(Path.Combine(events, "notes.txt")) && File.Exists(Path.Combine(events, "2026-01-01.jsonl.bak")), "foreign files kept");

                bool threw = false;
                try { CollectorConfig.GuardDataDir(@"C:\Windows\Temp\kmw"); } catch (InvalidOperationException) { threw = true; }
                Check(threw, "DataDir guard refuses C:\\Windows");
                threw = false;
                try { CollectorConfig.GuardDataDir(@"D:\"); } catch (InvalidOperationException) { threw = true; }
                Check(threw, "DataDir guard refuses a drive root");
            }
            finally { try { Directory.Delete(dir, true); } catch (Exception) { } }
        }

        static void TestStoreTornLine()
        {
            string dir = TempDir("torn");
            try
            {
                string events = Path.Combine(dir, "events");
                Directory.CreateDirectory(events);
                var day = new DateTime(2026, 12, 1, 12, 0, 0);
                string file = Path.Combine(events, "2026-12-01.jsonl");
                File.WriteAllText(file, "{\"seq\":1,\"t\":\"x\",\"kind\":\"collector\",\"msg\":\"a\"}\n{\"seq\":2,\"t\":\"2026-12-", new UTF8Encoding(false));
                var store = new Store(events, Path.Combine(dir, "parts.json"), Path.Combine(dir, "state.json"));
                store.Load();
                Eq(2, store.Seq, "seq of the torn line still counted");
                store.Append(new List<Ev> { new Ev(day, Ev.Collector).Set("msg", "b") }, day);
                store.Append(new List<Ev> { new Ev(day, Ev.Collector).Set("msg", "c") }, day);
                string[] lines = File.ReadAllText(file, Encoding.UTF8).Split('\n');
                Eq(5, lines.Length, "torn line ended, 2 new lines, final newline (" + string.Join(" | ", lines) + ")");
                if (lines.Length == 5)
                {
                    Eq("{\"seq\":2,\"t\":\"2026-12-", lines[1], "torn line kept as its own line");
                    Check(lines[2].StartsWith("{\"seq\":3,", StringComparison.Ordinal) && lines[2].EndsWith("\"msg\":\"b\"}", StringComparison.Ordinal), "first new line whole: " + lines[2]);
                    Check(lines[3].StartsWith("{\"seq\":4,", StringComparison.Ordinal), "second new line: " + lines[3]);
                    Eq("", lines[4], "ends with a newline");
                }
                // A clean file gets no extra blank line.
                var store2 = new Store(events, Path.Combine(dir, "parts.json"), Path.Combine(dir, "state.json"));
                store2.Load();
                store2.Append(new List<Ev> { new Ev(day, Ev.Collector).Set("msg", "d") }, day);
                Eq(6, File.ReadAllText(file, Encoding.UTF8).Split('\n').Length, "no blank line after a clean end");
            }
            finally { try { Directory.Delete(dir, true); } catch (Exception) { } }
        }

        static void TestBackoff()
        {
            string dir = TempDir("backoff");
            try
            {
                int connects = 0;
                bool failReads = true;
                ReaderFactory factory = delegate(string url, int timeout)
                {
                    connects++;
                    var f = new FakeReader(new Dictionary<string, object>(StringComparer.Ordinal));
                    if (failReads) f.FailOnCall = 1;
                    return f;
                };
                var loop = new CollectorLoop(TestConfig(dir), factory);
                loop.Open();
                DateTime t = DateTime.Now;
                Check(!loop.Step(t), "connect ok, read fails");
                Eq(1, connects, "connected once");
                Eq(t.AddSeconds(5), loop.NextConnect, "first retry after 5 s");
                Check(!loop.Step(t.AddSeconds(5)), "again: connect ok, read fails");
                Eq(t.AddSeconds(15), loop.NextConnect, "second retry after 10 s (not reset to 5 by the connect)");
                Check(!loop.Step(t.AddSeconds(10)), "not due yet");
                Eq(2, connects, "no connect before it is due");
                loop.Step(t.AddSeconds(15));
                Eq(t.AddSeconds(35), loop.NextConnect, "third retry after 20 s");
                failReads = false;
                Check(loop.Step(t.AddSeconds(35)), "connect + good poll");
                Eq(5, loop.Backoff, "back-off reset after a good poll");
                var msgs = new List<string>();
                foreach (string line in EventLines(dir))
                    if (line.Contains("\"kind\":\"collector\"")) msgs.Add(line.Substring(line.IndexOf("\"msg\":", StringComparison.Ordinal)));
                Eq("\"msg\":\"connection lost: read failed: fake: connection reset\"} | \"msg\":\"connection back\"}", string.Join(" | ", msgs.ToArray()),
                   "one lost event over the failing connects, back after the good poll");
            }
            finally { try { Directory.Delete(dir, true); } catch (Exception) { } }
        }

        static void TestValues()
        {
            object[] dtl = { (ushort)2026, (byte)11, (byte)25, (byte)13, (byte)19, (byte)18, (uint)992000000 };
            Eq("2026-11-25T13:19:18.992", Val.Dtl(dtl, 0), "DTL");
            Eq(null, Val.Dtl(new object[] { (ushort)1999, (byte)9, (byte)9, (byte)0, (byte)0, (byte)0, (uint)0 }, 0), "dummy 1999-09-09");
            Eq(null, Val.Dtl(new object[] { (ushort)2070, (byte)1, (byte)1, (byte)0, (byte)0, (byte)0, (uint)0 }, 0), "dummy 2070-01-01");
            Eq(null, Val.Dtl(new object[] { (ushort)2099, (byte)1, (byte)1, (byte)0, (byte)0, (byte)0, (uint)0 }, 0), "dummy 2099-01-01");
            Eq(null, Val.Dtl(new object[] { new NodeError(0x80340000, null), (byte)1, (byte)1, (byte)0, (byte)0, (byte)0, (uint)0 }, 0), "unreadable DTL");
            Eq(-1, Val.Int(new NodeError(1, null)), "NodeError -> -1");
            Eq(65535, Val.Int((ushort)65535), "ushort");
            Check(Snapshot.IsEmptyScan(null) && Snapshot.IsEmptyScan("") && Snapshot.IsEmptyScan("0") && Snapshot.IsEmptyScan(" 000 "), "empty Scan_IDs");
            Check(!Snapshot.IsEmptyScan("05895501010112"), "real Scan_ID not empty");
        }
    }
}
