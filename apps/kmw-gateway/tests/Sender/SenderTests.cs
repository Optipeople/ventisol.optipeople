using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace OptipeopleKmw.Sender.Tests
{
    /// <summary>
    /// Self-tests of the KMW sender. No network: the IoT Hub and the External API are fakes, the clock is fake,
    /// every file lives in a fresh temp folder. Exit code = number of failed checks.
    /// </summary>
    static partial class TestProgram
    {
        static int _failed, _passed;
        static string _root;
        static readonly JavaScriptSerializer Js = new JavaScriptSerializer();

        static int Main(string[] args)
        {
            Log.Echo = Environment.GetEnvironmentVariable("KMW_TEST_LOG") == "1";
            _root = Path.Combine(Path.GetTempPath(), "kmw-sender-tests-" + DateTime.Now.ToString("yyyyMMdd-HHmmss-fff", CultureInfo.InvariantCulture));
            Directory.CreateDirectory(_root);
            Run("tail: seq order, partial lines, chunks, day files", TestTail);
            Run("dry run: part rows, initial part, IoT, buffer rows", TestDryRun);
            Run("live engine: restart mid-way + hub offline, nothing lost or doubled", TestLiveWithRestart);
            Run("pacing: IoT >= 5 s (floor), rows >= RowIntervalMs, counters >= 1 s apart", TestPacing);
            Run("outbox: survives restart, orphan commit dropped, superseded rows, dead rows", TestOutbox);
            Run("backfill: events before BackfillFrom send nothing, then one sync row", TestBackfill);
            Run("clock: PC offset measured (median of 3), added to every time sent, kept over a restart", TestClock);
            Run("misc: HTTP classification, config floor, element barcode, part type", TestMisc);
            Run("disk: sent/state/outbox held for a while, back-off, nothing lost or doubled, crash repeats at most one", TestDiskFaults);
            Run("corrupt state.json: Open is all-or-nothing, fails clearly, no replay from seq 0", TestCorruptState);
            Run("tail: PC clock set back across midnight, earlier day files watched, merged by seq", TestTailClockBack);
            Run("tail: torn last line (collector crash) skipped once, logged, later lines read", TestTornLine);
            Run("pacing: IoT >= 5 s across a quick restart", TestRestartPacing);
            Console.WriteLine();
            Console.WriteLine(_passed + " check(s) passed, " + _failed + " failed. Files: " + _root);
            if (_failed == 0) { try { Directory.Delete(_root, true); } catch (Exception) { } }
            return _failed;
        }

        static void Run(string name, Action test)
        {
            Console.WriteLine("== " + name);
            try { test(); }
            catch (Exception ex) { Fail("threw " + ex); }
        }

        static void Check(bool ok, string what)
        {
            if (ok) _passed++;
            else Fail(what);
        }

        static void Fail(string what)
        {
            _failed++;
            Console.WriteLine("   FAIL: " + what);
        }

        static void Eq(object expected, object actual, string what)
        {
            bool ok = Equals(Convert.ToString(expected, CultureInfo.InvariantCulture), Convert.ToString(actual, CultureInfo.InvariantCulture));
            if (ok) _passed++;
            else Fail(what + ": expected <" + expected + "> got <" + actual + ">");
        }

        // ------------------------------------------------------------------ fixtures

        const string A = "05855605010301", B = "05855605020102";
        const string Auto = "DB_Allgemein.Betriebsart_Anlage.Automatik.Status.Aktiv", Fault = "DB_Status.Gesamt.Stoerung";

        sealed class Ev
        {
            public long Seq;
            public string T, Kind, Extra;
            public DateTimeOffset Time { get { return DateTimeOffset.Parse(T, CultureInfo.InvariantCulture); } }
            public string Line()
            {
                return "{\"seq\":" + Seq + ",\"t\":\"" + T + "\",\"kind\":\"" + Kind + "\"" + (Extra.Length > 0 ? "," + Extra : "") + "}";
            }
            public string Day { get { return T.Substring(0, 10); } }
        }

        static Ev E(long seq, string t, string kind, string extra)
        {
            return new Ev { Seq = seq, T = t, Kind = kind, Extra = extra };
        }

        static string Seen(string scan, string element, int func, int h, int w, string where, bool initial)
        {
            return "\"scan\":\"" + scan + "\",\"element\":\"" + element + "\",\"order\":\"58556\",\"pos\":\"5\",\"func\":" + func +
                   ",\"h\":" + h + ",\"w\":" + w + ",\"side\":1,\"where\":\"" + where + "\"" + (initial ? ",\"initial\":true" : "");
        }

        static string Moved(string scan, string from, string to) { return "\"scan\":\"" + scan + "\",\"from\":\"" + from + "\",\"to\":\"" + to + "\""; }
        static string State(string name, bool v) { return "\"name\":\"" + name + "\",\"value\":" + (v ? "true" : "false"); }
        static string Fill(int pct, int free, int parts, int els) { return "\"percent\":" + pct + ",\"free\":" + free + ",\"parts\":" + parts + ",\"elements\":" + els; }

        /// <summary>
        /// The scripted day: an initial part B already in buffer:3.2 at the collector's start; part A comes in at the
        /// infeed, goes into buffer:27.1, its element becomes complete, after midnight it goes to station:2.1 and leaves.
        /// The line is in automatic, has a fault 23:50-23:58.
        /// </summary>
        const string ElTotal = "DB_HMI.Produktionsdaten.Stueckzahl_Vollstaendiges Element_Gesamt";
        const string SingleTotal = "DB_HMI.Produktionsdaten.Stueckzahl_Einzelelement_Gesamt";
        const string PufferFault = "DB_Status.Puffer.Stoerung";

        static string Counter(string name, long total) { return "\"name\":\"" + name + "\",\"total\":" + total; }

        /// <summary>
        /// The scripted night (README contract incl. "Live check 2026-12-01"): an initial part B already in buffer:3.2
        /// at the collector's start; part A comes in at the infeed, goes into buffer:27.1, its element becomes complete,
        /// after midnight it takes the output route bcarriage > carriage > bcarriage > station:2.1, and is overwritten
        /// there. Line in automatic, a Puffer fault 23:50-23:58. PLC totals: Einzel +1 at A's infeed, Element +1 at output.
        /// </summary>
        static List<Ev> Script()
        {
            return new List<Ev>
            {
                E(1, "2026-12-01T22:00:00.000+01:00", "collector", "\"msg\":\"start\""),
                E(2, "2026-12-01T22:00:00.000+01:00", "state", State(Auto, true)),
                E(3, "2026-12-01T22:00:00.000+01:00", "state", State(Fault, false)),
                E(4, "2026-12-01T22:00:00.000+01:00", "part_seen", Seen(B, "58556_5_002", 200, 900, 600, "buffer:3.2", true)),
                E(5, "2026-12-01T22:00:00.000+01:00", "fill", Fill(12, 40, 1, 1)),
                E(6, "2026-12-01T22:00:00.000+01:00", "counter", Counter(ElTotal, 100)),
                E(7, "2026-12-01T22:00:00.000+01:00", "counter", Counter(SingleTotal, 500)),
                E(8, "2026-12-01T23:40:00.000+01:00", "part_seen", Seen(A, "58556_5_001", 100, 1200, 800, "infeed", false)),
                E(9, "2026-12-01T23:40:00.000+01:00", "counter", Counter(SingleTotal, 501)),
                E(10, "2026-12-01T23:40:30.000+01:00", "part_moved", Moved(A, "infeed", "carriage:1")),
                E(11, "2026-12-01T23:41:00.000+01:00", "part_moved", Moved(A, "carriage:1", "buffer:27.1")),
                E(12, "2026-12-01T23:41:00.000+01:00", "fill", Fill(15, 39, 2, 2)),
                E(13, "2026-12-01T23:50:00.000+01:00", "state", State(PufferFault, true)),
                E(14, "2026-12-01T23:56:00.000+01:00", "element_complete", "\"element\":\"58556_5_001\",\"func\":100,\"fachs\":[27],\"plcTime\":\"2026-12-01T22:58:24.000\",\"time\":\"2026-12-01T23:55:00.000+01:00\""),
                E(15, "2026-12-01T23:58:00.000+01:00", "state", State(PufferFault, false)),
                E(16, "2026-12-02T00:20:00.000+01:00", "part_moved", Moved(A, "buffer:27.1", "bcarriage:1")),
                E(17, "2026-12-02T00:20:10.000+01:00", "part_moved", Moved(A, "bcarriage:1", "carriage:1")),
                E(18, "2026-12-02T00:20:20.000+01:00", "part_moved", Moved(A, "carriage:1", "bcarriage:1")),
                E(19, "2026-12-02T00:20:21.000+01:00", "counter", Counter(ElTotal, 101)),
                E(20, "2026-12-02T00:20:30.000+01:00", "part_moved", Moved(A, "bcarriage:1", "station:2.1")),
                E(21, "2026-12-02T00:40:00.000+01:00", "part_gone", "\"scan\":\"" + A + "\",\"from\":\"station:2.1\",\"overwritten\":true"),
                E(22, "2026-12-02T00:41:00.000+01:00", "fill", Fill(12, 40, 1, 1)),
                E(23, "2026-12-02T00:41:00.000+01:00", "clock", "\"plcOffsetSec\":204.2"),
            };
        }

        static SenderConfig NewConfig(string name)
        {
            string dir = Path.Combine(_root, name);
            var c = new SenderConfig();
            c.CollectorDataDir = Path.Combine(dir, "collector");
            c.StateDir = Path.Combine(dir, "sender");
            Directory.CreateDirectory(c.EventsDir);
            Directory.CreateDirectory(c.StateDir);
            c.HubHost = "hub.invalid";
            c.DeviceId = "OM01488";
            c.DeviceKey = "dGVzdA==";
            c.MachineId = "machine-1";
            c.AccessCode = "test";
            c.PartsTableId = "parts-table";
            c.BufferTableId = "buffer-table";
            c.SendEnabled = true;
            return c;
        }

        static void WriteAll(SenderConfig c, List<Ev> evs)
        {
            foreach (Ev e in evs) Append(c, e);
        }

        static void Append(SenderConfig c, Ev e)
        {
            File.AppendAllText(Path.Combine(c.EventsDir, e.Day + ".jsonl"), e.Line() + "\n", new UTF8Encoding(false));
        }

        static Dictionary<string, object> Values(string body)
        {
            var d = Js.Deserialize<Dictionary<string, object>>(body);
            return (Dictionary<string, object>)d["values"];
        }

        static string V(Dictionary<string, object> v, string k)
        {
            object o;
            return v.TryGetValue(k, out o) && o != null ? Convert.ToString(o, CultureInfo.InvariantCulture) : "(absent)";
        }

        sealed class Entry
        {
            public string Type, Name, Value;
            public DateTime Time;
            public DateTime SentAt;
        }

        static List<Entry> Entries(string message, DateTime sentAt)
        {
            var list = new List<Entry>();
            var d = Js.Deserialize<Dictionary<string, object>>(message);
            string type = Convert.ToString(d["inputType"]);
            foreach (object o in (System.Collections.IEnumerable)d["functions"])
            {
                var f = (Dictionary<string, object>)o;
                list.Add(new Entry
                {
                    Type = type,
                    Name = Convert.ToString(f["name"]),
                    Value = Convert.ToString(f["value"]),
                    Time = DateTime.Parse(Convert.ToString(f["time"]), CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal),
                    SentAt = sentAt
                });
                if (Convert.ToString(f["deviceId"]) != "OM01488" && Convert.ToString(f["deviceId"]) != "(device not set)") Fail("deviceId in message: " + f["deviceId"]);
            }
            return list;
        }

        // ------------------------------------------------------------------ fakes

        sealed class FakeClock
        {
            public DateTimeOffset Now;
        }

        sealed class FakeHub : IIotTransport
        {
            readonly FakeClock _clock;
            public bool Online = true;
            bool _conn;
            public readonly List<KeyValuePair<DateTime, string>> Sent = new List<KeyValuePair<DateTime, string>>();
            public int Connects;
            public FakeHub(FakeClock clock) { _clock = clock; }
            public bool Connected { get { return _conn; } }
            public bool TokenNearExpiry { get { return false; } }
            public DateTime LastTrafficUtc { get; private set; }
            public void Connect()
            {
                if (!Online) throw new IOException("offline (test)");
                _conn = true;
                Connects++;
                LastTrafficUtc = _clock.Now.UtcDateTime;
            }
            public void Publish(string payload)
            {
                if (!Online || !_conn) { _conn = false; throw new IOException("offline (test)"); }
                Sent.Add(new KeyValuePair<DateTime, string>(_clock.Now.UtcDateTime, payload));
                LastTrafficUtc = _clock.Now.UtcDateTime;
            }
            public void Ping() { if (!Online) throw new IOException("offline (test)"); LastTrafficUtc = _clock.Now.UtcDateTime; }
            public void Close() { _conn = false; }
            public void Dispose() { }
        }

        sealed class Posted
        {
            public DateTime At;
            public string Table, Body;
        }

        sealed class FakePoster : IRowPoster
        {
            readonly FakeClock _clock;
            public bool Online = true;
            public Func<string, bool> Reject;
            public readonly List<Posted> Ok = new List<Posted>();
            public int Calls;
            public FakePoster(FakeClock clock) { _clock = clock; }
            public int Post(string tableId, string body, out string error)
            {
                Calls++;
                error = null;
                if (!Online) { error = "network: offline (test)"; return RowResult.Retry; }
                if (Reject != null && Reject(body)) { error = "HTTP 400 bad row (test)"; return RowResult.Rejected; }
                Ok.Add(new Posted { At = _clock.Now.UtcDateTime, Table = tableId, Body = body });
                return RowResult.Ok;
            }
        }

        /// <summary>Steps the engine every stepMs of fake time until 'until'; appends scripted events when their time has come.</summary>
        static void Drive(SenderEngine eng, FakeClock clock, DateTimeOffset until, int stepMs, List<Ev> feed, SenderConfig c, Action<DateTimeOffset> each)
        {
            while (clock.Now < until)
            {
                if (feed != null)
                    while (feed.Count > 0 && feed[0].Time <= clock.Now) { Append(c, feed[0]); feed.RemoveAt(0); }
                if (each != null) each(clock.Now);
                eng.Step(clock.Now);
                clock.Now = clock.Now.AddMilliseconds(stepMs);
            }
        }

        // ------------------------------------------------------------------ tests

        static void TestTail()
        {
            SenderConfig c = NewConfig("tail");
            string f1 = Path.Combine(c.EventsDir, "2026-12-01.jsonl");
            var sb = new StringBuilder();
            for (int i = 1; i <= 20; i++) sb.Append(E(i, "2026-12-01T10:00:00.000+01:00", "collector", "\"msg\":\"line " + i + "\"").Line()).Append('\n');
            sb.Append(E(5, "2026-12-01T10:00:00.000+01:00", "collector", "\"msg\":\"old seq again\"").Line()).Append('\n');
            sb.Append("not json\n");
            File.WriteAllText(f1, sb.ToString() + "{\"seq\":21,\"t\":\"2026-12-01T10:00:01.000+01:00\",\"ki", new UTF8Encoding(false));

            var tail = new EventTail(c.EventsDir);
            tail.ChunkBytes = 300; // several chunks per file
            bool more;
            // The file stays open for appending (as the collector does) while it is read.
            using (var w = new FileStream(f1, FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
            {
                List<KEvent> got = tail.ReadNew(7, DateTimeOffset.MaxValue, out more);
                Eq(7, got.Count, "first batch size");
                Check(more, "more after a full batch");
                got = tail.ReadNew(1000, DateTimeOffset.MaxValue, out more);
                Eq(13, got.Count, "rest of the complete lines (seq 8..20; the repeated seq 5 skipped)");
                Eq(20L, tail.LastSeq, "last seq");
                Eq(1, tail.BadLines, "unreadable line counted");

                byte[] rest = Encoding.UTF8.GetBytes("nd\":\"collector\",\"msg\":\"x\"}\n");
                w.Write(rest, 0, rest.Length);
                w.Flush();
            }
            // Next day's file appears; the end of the old file is read first.
            File.WriteAllText(Path.Combine(c.EventsDir, "2026-12-02.jsonl"), E(22, "2026-12-02T00:00:01.000+01:00", "collector", "\"msg\":\"day 2\"").Line() + "\n");
            List<KEvent> g2 = tail.ReadNew(1000, DateTimeOffset.MaxValue, out more);
            Eq(2, g2.Count, "completed line + next day's line");
            if (g2.Count == 2) { Eq(21L, g2[0].Seq, "completed half line"); Eq(22L, g2[1].Seq, "day 2 line"); }
            Eq("2026-12-02.jsonl", tail.File, "moved to the next day file");

            // HoldAfter: an event later than the hold stays unread.
            File.AppendAllText(Path.Combine(c.EventsDir, "2026-12-02.jsonl"), E(23, "2026-12-02T08:00:00.000+01:00", "collector", "\"msg\":\"later\"").Line() + "\n");
            List<KEvent> g3 = tail.ReadNew(1000, DateTimeOffset.Parse("2026-12-02T07:00:00+01:00", CultureInfo.InvariantCulture), out more);
            Eq(0, g3.Count, "held event not read");
            g3 = tail.ReadNew(1000, DateTimeOffset.MaxValue, out more);
            Eq(1, g3.Count, "held event read after the hold is lifted");
        }

        static DryRun.Result DryRunScript(SenderConfig c)
        {
            WriteAll(c, Script());
            return DryRun.Run(c, DateTimeOffset.Parse("2026-12-02T01:00:00+01:00", CultureInfo.InvariantCulture));
        }

        static Dictionary<string, object> LastRow(List<Unit> rows, string scan)
        {
            Dictionary<string, object> last = null;
            foreach (Unit u in rows)
                if (u.Table == Unit.PartsTable && u.Key.StartsWith(scan + "@", StringComparison.Ordinal)) last = Values(u.Body);
            return last;
        }

        const string APath = "infeed 23:40 > carriage:1 23:40 > buffer:27.1 23:41 > bcarriage:1 12-02 00:20 > carriage:1 00:20 > bcarriage:1 00:20 > station:2.1 00:20 > gone 00:40";

        static void CheckFinalA(Dictionary<string, object> a, string label)
        {
            if (a == null) { Fail(label + ": no row for A"); return; }
            Eq(A + "@20261201234000", V(a, "PartKey"), label + " PartKey");
            Eq(A, V(a, "ScanId"), label + " ScanId");
            Eq("058556050103", V(a, "ElementBarcode"), label + " ElementBarcode");
            Eq("58556_5_001", V(a, "ElementId"), label + " ElementId");
            Eq("58556", V(a, "OrderNo"), label + " OrderNo");
            Eq("5", V(a, "OrderPos"), label + " OrderPos");
            Eq("100", V(a, "Function"), label + " Function");
            Eq("Frame", V(a, "PartType"), label + " PartType");
            Eq("1200", V(a, "HeightMm"), label + " HeightMm");
            Eq("800", V(a, "WidthMm"), label + " WidthMm");
            Eq("Gone", V(a, "Status"), label + " Status");
            Eq("station:2.1", V(a, "Location"), label + " Location");
            Eq("2026-12-01T22:40:00.000Z", V(a, "FirstSeen"), label + " FirstSeen");
            Eq("2026-12-01T22:41:00.000Z", V(a, "EnteredBuffer"), label + " EnteredBuffer");
            Eq("2026-12-01T22:55:00.000Z", V(a, "ElementComplete"), label + " ElementComplete");
            Eq("2026-12-01T23:20:00.000Z", V(a, "LeftBuffer"), label + " LeftBuffer");
            Eq("2026-12-01T23:20:30.000Z", V(a, "ArrivedStation"), label + " ArrivedStation");
            Eq("2", V(a, "Station"), label + " Station");
            Eq("2026-12-01T23:40:00.000Z", V(a, "LeftLine"), label + " LeftLine");
            Eq("39", V(a, "BufferMinutes"), label + " BufferMinutes");
            Eq(APath, V(a, "Path"), label + " Path");
            Eq("machine-1", V(a, "MachineId"), label + " MachineId");
        }

        static void TestDryRun()
        {
            SenderConfig c = NewConfig("dryrun");
            DryRun.Result r = DryRunScript(c);
            Eq(23, r.Events, "events read");

            CheckFinalA(LastRow(r.Rows, A), "dry run A");

            // A while in the buffer (row prepared at 23:41).
            Dictionary<string, object> aIn = null;
            foreach (Unit u in r.Rows)
                if (u.Table == Unit.PartsTable && u.Key.StartsWith(A, StringComparison.Ordinal) && V(Values(u.Body), "Status") == "Buffer") { aIn = Values(u.Body); break; }
            if (aIn == null) Fail("no Buffer row for A");
            else
            {
                Eq("buffer:27.1", V(aIn, "Location"), "A in buffer: Location");
                Eq("0", V(aIn, "BufferMinutes"), "A in buffer: BufferMinutes at entry");
                Eq("(absent)", V(aIn, "LeftBuffer"), "A in buffer: no LeftBuffer");
                Eq("(absent)", V(aIn, "ElementComplete"), "A in buffer: not complete yet");
            }

            Dictionary<string, object> b = LastRow(r.Rows, B);
            if (b == null) Fail("no row for B");
            else
            {
                Eq(B + "@20261201220000", V(b, "PartKey"), "B PartKey");
                Eq("Sash", V(b, "PartType"), "B PartType (func 200)");
                Eq("Buffer", V(b, "Status"), "B Status");
                Eq("(absent)", V(b, "EnteredBuffer"), "B (initial) EnteredBuffer unknown");
                Eq("(already in buffer at start) buffer:3.2", V(b, "Path"), "B Path");
                Eq("179", V(b, "BufferMinutes"), "B BufferMinutes (lower bound from first seen, refreshed at 00:59:50)");
                Eq("2026-12-01T21:00:00.000Z", V(b, "FirstSeen"), "B FirstSeen");
            }
            int bRows = 0;
            foreach (Unit u in r.Rows) if (u.Table == Unit.PartsTable && u.Key.StartsWith(B, StringComparison.Ordinal)) bRows++;
            Eq(2, bRows, "B rows: seen + one refresh at the end (no refresh for history being caught up)");
            Eq(1, r.Gen.Refreshes, "refresh count");

            // IoT entries
            var states = new List<string>();
            var counters = new Dictionary<string, int>();
            var counterTimes = new Dictionary<string, string>();
            foreach (Unit u in r.Iot)
            {
                if (u.Type == Unit.State) states.Add(u.Value + "@" + Times.Iso(u.TimeUtc));
                else
                {
                    int n;
                    counters.TryGetValue(u.Name, out n);
                    counters[u.Name] = n + int.Parse(u.Value);
                    counterTimes[u.Name] = Times.Iso(u.TimeUtc);
                }
            }
            Eq("Runtime@2026-12-01T21:00:00.000Z,Downtime@2026-12-01T22:50:00.000Z,Runtime@2026-12-01T22:58:00.000Z", string.Join(",", states.ToArray()), "machine states");
            Eq(1, counters.ContainsKey("Ind") ? counters["Ind"] : 0, "Ind: only A entered the buffer (B was already there)");
            Eq(1, counters.ContainsKey("Ud") ? counters["Ud"] : 0, "Ud: A arrived at a station");
            Eq(1, counters.ContainsKey("Element") ? counters["Element"] : 0, "Element: PLC total +1 (not element_complete)");
            Eq(1, counters.ContainsKey("Einzel") ? counters["Einzel"] : 0, "Einzel: PLC total +1, first value only a baseline");
            Eq("2026-12-01T23:20:21.000Z", counterTimes.ContainsKey("Element") ? counterTimes["Element"] : "", "Element time");
            Eq("2026-12-01T22:40:00.000Z", counterTimes.ContainsKey("Einzel") ? counterTimes["Einzel"] : "", "Einzel time");
            Eq("2026-12-01T22:41:00.000Z", counterTimes.ContainsKey("Ind") ? counterTimes["Ind"] : "", "Ind time");
            Eq("2026-12-01T23:20:30.000Z", counterTimes.ContainsKey("Ud") ? counterTimes["Ud"] : "", "Ud time = arrival at the station");
            foreach (string m in r.Messages)
            {
                var d = Js.Deserialize<Dictionary<string, object>>(m);
                string type = Convert.ToString(d["inputType"]);
                foreach (object o in (System.Collections.IEnumerable)d["functions"])
                    if (type != Convert.ToString(((Dictionary<string, object>)o)["name"]) && type == "Heartbeat") Fail("heartbeat in a data message");
                Check(type == "MachineState" || type == "PartCounter", "message type " + type);
            }

            // Buffer rows: every 5 min from 21:00Z to 23:55Z (limit 23:59:50Z).
            var buf = new List<Unit>();
            foreach (Unit u in r.Rows) if (u.Table == Unit.BufferTable) buf.Add(u);
            Eq(36, buf.Count, "buffer rows 21:00Z..23:55Z");
            if (buf.Count > 0)
            {
                Eq("2026-12-01T21:00:00.000Z", buf[0].Key, "first buffer slot");
                Eq("2026-12-01T23:55:00.000Z", buf[buf.Count - 1].Key, "last buffer slot");
            }
            Unit midnight = buf.Find(delegate(Unit u) { return u.Key == "2026-12-01T23:00:00.000Z"; });
            if (midnight == null) Fail("no buffer row at 23:00Z");
            else
            {
                var v = Values(midnight.Body);
                Eq("2026-12-01T23:00:00.000Z", V(v, "Time"), "slot Time");
                Eq("15", V(v, "PercentOccupied"), "slot PercentOccupied");
                Eq("39", V(v, "FreeCompartments"), "slot FreeCompartments");
                Eq("2", V(v, "Parts"), "slot Parts");
                Eq("2", V(v, "Elements"), "slot Elements");
                Eq("1", V(v, "Orders"), "slot Orders");
                Eq("120", V(v, "OldestPartMinutes"), "slot OldestPartMinutes (B since 21:00Z)");
                Eq("58556", V(v, "OldestOrderNo"), "slot OldestOrderNo");
                Eq("0", V(v, "PartsOver4h"), "slot PartsOver4h");
                Eq("0", V(v, "PartsOver24h"), "slot PartsOver24h");
                Eq("machine-1", V(v, "MachineId"), "slot MachineId");
            }
            Unit late = buf.Find(delegate(Unit u) { return u.Key == "2026-12-01T23:45:00.000Z"; });
            if (late != null) Eq("1", V(Values(late.Body), "Parts"), "after A left: one part in the buffer");

            // Preview files
            var sw = new StringWriter();
            DryRun.Write(c, r, sw);
            Check(File.Exists(Path.Combine(c.DryRunDir, "preview-iot.jsonl")), "preview-iot.jsonl written");
            Check(File.Exists(Path.Combine(c.DryRunDir, "preview-rows.jsonl")), "preview-rows.jsonl written");
            Check(!File.Exists(c.OutboxFile) && !File.Exists(c.StateFile) && !File.Exists(c.SentFile), "dry run leaves no outbox/state/sent");
        }

        static void TestLiveWithRestart()
        {
            SenderConfig c = NewConfig("live");
            c.RowIntervalMs = 1000;
            var clock = new FakeClock { Now = DateTimeOffset.Parse("2026-12-01T21:59:50+01:00", CultureInfo.InvariantCulture) };
            var hub = new FakeHub(clock);
            var poster = new FakePoster(clock);
            List<Ev> feed = Script();

            var eng = new SenderEngine(c, hub, poster, null);
            eng.Open();
            // Hub offline 23:30-23:52 (entries pile up in the outbox); "crash" at 23:45 with no clean stop.
            Action<DateTimeOffset> net = delegate(DateTimeOffset now)
            {
                hub.Online = !(now >= DateTimeOffset.Parse("2026-12-01T23:30:00+01:00", CultureInfo.InvariantCulture) &&
                               now < DateTimeOffset.Parse("2026-12-01T23:52:00+01:00", CultureInfo.InvariantCulture));
            };
            Drive(eng, clock, DateTimeOffset.Parse("2026-12-01T23:45:00+01:00", CultureInfo.InvariantCulture), 200, feed, c, net);
            int pendingAtCrash = eng.Box.Iot.Count;
            Check(pendingAtCrash > 0, "IoT entries waiting while the hub is offline (" + pendingAtCrash + ")");

            eng = new SenderEngine(c, hub, poster, null); // restart: everything from disk
            eng.Open();
            Eq(pendingAtCrash, eng.Box.Iot.Count, "waiting IoT entries survived the restart");
            Drive(eng, clock, DateTimeOffset.Parse("2026-12-02T01:30:00+01:00", CultureInfo.InvariantCulture), 200, feed, c, net);
            Eq(0, eng.Box.Pending, "nothing left waiting at the end");

            // IoT: every entry once, states in order, counters summed exactly once.
            var all = new List<Entry>();
            int heartbeats = 0;
            DateTime prev = DateTime.MinValue;
            double minGap = double.MaxValue;
            foreach (KeyValuePair<DateTime, string> kv in hub.Sent)
            {
                if (prev != DateTime.MinValue) minGap = Math.Min(minGap, (kv.Key - prev).TotalMilliseconds);
                prev = kv.Key;
                foreach (Entry en in Entries(kv.Value, kv.Key))
                {
                    if (en.Type == "Heartbeat") heartbeats++;
                    else all.Add(en);
                }
            }
            Check(minGap >= 5000, "IoT messages at least 5 s apart (min " + minGap + " ms)");
            Check(heartbeats >= 18, "heartbeats at connect and every 10 min (" + heartbeats + ")");
            var states = new List<string>();
            var sums = new Dictionary<string, int>();
            foreach (Entry en in all)
            {
                if (en.Type == "MachineState") states.Add(en.Value);
                else { int n; sums.TryGetValue(en.Name, out n); sums[en.Name] = n + int.Parse(en.Value); }
            }
            Eq("Runtime,Downtime,Runtime", string.Join(",", states.ToArray()), "machine states, no duplicates");
            Eq(1, sums.ContainsKey("Ind") ? sums["Ind"] : 0, "Ind total");
            Eq(1, sums.ContainsKey("Ud") ? sums["Ud"] : 0, "Ud total");
            Eq(1, sums.ContainsKey("Element") ? sums["Element"] : 0, "Element total");
            Eq(1, sums.ContainsKey("Einzel") ? sums["Einzel"] : 0, "Einzel total");

            // Rows: same final row for A as the dry run, buffer slots each once and gap-free, row pace kept.
            Dictionary<string, object> lastA = null;
            var slots = new HashSet<string>();
            int dupSlots = 0;
            DateTime prevRow = DateTime.MinValue;
            double minRowGap = double.MaxValue;
            foreach (Posted p in poster.Ok)
            {
                if (prevRow != DateTime.MinValue) minRowGap = Math.Min(minRowGap, (p.At - prevRow).TotalMilliseconds);
                prevRow = p.At;
                var v = Values(p.Body);
                if (p.Table == "buffer-table") { if (!slots.Add(V(v, "Time"))) dupSlots++; }
                else if (p.Table == "parts-table") { if (V(v, "ScanId") == A) lastA = v; }
                else Fail("unknown table id " + p.Table);
            }
            CheckFinalA(lastA, "live A");
            Eq(0, dupSlots, "no buffer slot sent twice");
            DateTime s0 = new DateTime(2026, 12, 1, 21, 0, 0, DateTimeKind.Utc);
            int missing = 0;
            for (DateTime s = s0; s <= new DateTime(2026, 12, 2, 0, 25, 0, DateTimeKind.Utc); s = s.AddMinutes(5))
                if (!slots.Contains(Times.Iso(s))) missing++;
            Eq(0, missing, "every 5 min slot 21:00Z..00:25Z sent");
            Check(minRowGap >= 1000, "rows at least RowIntervalMs apart (min " + minRowGap + " ms)");

            // While B sat in the buffer it was refreshed about every 15 min.
            int bRows = 0;
            foreach (Posted p in poster.Ok) if (p.Body.Contains("\"ScanId\":\"" + B + "\"")) bRows++;
            Check(bRows >= 12 && bRows <= 16, "B refreshed every 15 min over ~3.5 h (" + bRows + " rows)");
        }

        static void TestPacing()
        {
            SenderConfig c = NewConfig("pacing");
            c.MinSendIntervalMs = 1000;   // below the floor on purpose
            c.RowIntervalMs = 1000;
            c.MaxEntriesPerMessage = 3;
            var clock = new FakeClock { Now = DateTimeOffset.Parse("2026-12-01T09:59:59+01:00", CultureInfo.InvariantCulture) };
            var hub = new FakeHub(clock);
            var poster = new FakePoster(clock);
            // 30 parts into the buffer within 15 s, toggling the fault every 2 s: many entries of mixed types.
            var evs = new List<Ev>();
            long seq = 1;
            DateTimeOffset t0 = DateTimeOffset.Parse("2026-12-01T10:00:20+01:00", CultureInfo.InvariantCulture); // crosses a 30 s counter slot
            evs.Add(E(seq++, Ts(t0), "state", State(Auto, true)));
            evs.Add(E(seq++, Ts(t0), "counter", Counter(ElTotal, 100)));
            evs.Add(E(seq++, Ts(t0), "counter", Counter(SingleTotal, 500)));
            for (int i = 0; i < 30; i++)
            {
                DateTimeOffset t = t0.AddMilliseconds(500 * i);
                string scan = "0585560501" + (1000 + i).ToString(CultureInfo.InvariantCulture);
                evs.Add(E(seq++, Ts(t), "part_seen", Seen(scan, "58556_5_" + i, 100, 1000, 700, "buffer:" + (i % 47 + 1) + ".1", false)));
                if (i % 4 == 0) evs.Add(E(seq++, Ts(t), "state", State(Fault, (i / 4) % 2 == 0)));
                if (i % 3 == 0) evs.Add(E(seq++, Ts(t), "counter", Counter(ElTotal, 100 + i / 3 + 1)));
                if (i % 2 == 0) evs.Add(E(seq++, Ts(t), "counter", Counter(SingleTotal, 500 + i / 2 + 1)));
            }
            var eng = new SenderEngine(c, hub, poster, null);
            eng.Open();
            Drive(eng, clock, t0.AddMinutes(8), 50, evs, c, null);
            Eq(0, eng.Box.Pending, "all sent within 8 min");
            Eq(5000, c.IotIntervalMs, "IotIntervalMs floor");

            DateTime prev = DateTime.MinValue;
            double minGap = double.MaxValue;
            var lastByName = new Dictionary<string, DateTime>();
            double minCounterGap = double.MaxValue;
            int ind = 0, el = 0;
            foreach (KeyValuePair<DateTime, string> kv in hub.Sent)
            {
                if (prev != DateTime.MinValue) minGap = Math.Min(minGap, (kv.Key - prev).TotalMilliseconds);
                prev = kv.Key;
                List<Entry> es = Entries(kv.Value, kv.Key);
                Check(es.Count <= 3, "at most MaxEntriesPerMessage entries");
                string type = es[0].Type;
                foreach (Entry en in es)
                {
                    if (en.Type != type) Fail("mixed types in one message");
                    if (en.Type != "PartCounter") continue;
                    if (en.Name == "Ind") ind += int.Parse(en.Value);
                    if (en.Name == "Element") el += int.Parse(en.Value);
                    DateTime last;
                    if (lastByName.TryGetValue(en.Name, out last)) minCounterGap = Math.Min(minCounterGap, (en.Time - last).TotalMilliseconds);
                    lastByName[en.Name] = en.Time;
                }
            }
            Check(hub.Sent.Count > 5, "several messages (" + hub.Sent.Count + ")");
            Check(minGap >= 5000, "IoT messages >= 5000 ms apart although 1000 configured (min " + minGap + ")");
            Check(minCounterGap >= 1000, "entries of one counter >= 1 s apart (min " + minCounterGap + ")");
            Eq(30, ind, "Ind total 30");
            Eq(10, el, "Element total 10 (PLC deltas)");

            // Two counter slots whose entries would be 0.1 s apart: the second is moved to 1 s after the first.
            var g = new Generator(c);
            var js = new JavaScriptSerializer();
            var mini = new List<Unit>();
            g.Apply(KEvent.Parse(js, E(1, "2026-12-01T10:00:29.900+01:00", "part_seen", Seen("11111111111111", "e1", 100, 1, 1, "buffer:1.1", false)).Line()), mini);
            g.Apply(KEvent.Parse(js, E(2, "2026-12-01T10:00:30.000+01:00", "part_seen", Seen("22222222222222", "e2", 100, 1, 1, "buffer:1.2", false)).Line()), mini);
            g.Tick(DateTimeOffset.Parse("2026-12-01T10:01:00+01:00", CultureInfo.InvariantCulture), DateTimeOffset.Parse("2026-12-01T10:01:10+01:00", CultureInfo.InvariantCulture), mini);
            var ct = new List<string>();
            foreach (Unit u in mini) if (u.Type == Unit.Counter) ct.Add(u.Name + "=" + u.Value + "@" + Times.Iso(u.TimeUtc));
            Eq("Ind=1@2026-12-01T09:00:29.900Z,Ind=1@2026-12-01T09:00:30.900Z", string.Join(",", ct.ToArray()), "counter entries spread to 1 s");

            prev = DateTime.MinValue;
            minGap = double.MaxValue;
            foreach (Posted p in poster.Ok)
            {
                if (prev != DateTime.MinValue) minGap = Math.Min(minGap, (p.At - prev).TotalMilliseconds);
                prev = p.At;
            }
            Check(poster.Ok.Count >= 30, "rows posted (" + poster.Ok.Count + ")");
            Check(minGap >= 1000, "rows >= RowIntervalMs apart (min " + minGap + ")");
        }

        static string Ts(DateTimeOffset t) { return t.ToString("yyyy-MM-ddTHH:mm:ss.fffzzz", CultureInfo.InvariantCulture); }

        static void TestOutbox()
        {
            SenderConfig c = NewConfig("outbox");
            var clock = new FakeClock { Now = DateTimeOffset.Parse("2026-12-02T02:00:00+01:00", CultureInfo.InvariantCulture) };
            var hub = new FakeHub(clock) { Online = false };
            var poster = new FakePoster(clock) { Online = false };
            WriteAll(c, Script());

            var eng = new SenderEngine(c, hub, poster, null);
            eng.Open();
            Drive(eng, clock, clock.Now.AddMinutes(2), 100, null, c, null);
            int iot = eng.Box.Iot.Count, rows = eng.Box.Rows.Count;
            Check(iot > 0 && rows > 0, "prepared while offline (" + iot + " IoT, " + rows + " rows)");
            Eq(0, hub.Sent.Count, "nothing reached the hub");

            eng = new SenderEngine(c, hub, poster, null);
            eng.Open();
            Eq(iot, eng.Box.Iot.Count, "IoT entries after restart");
            Eq(rows, eng.Box.Rows.Count, "rows after restart");

            // A prepare step that wrote its outbox lines but died before saving state.json: those lines are dropped.
            string orphan = new Unit { Seq = eng.Gen.Seq + 1, Ch = Unit.Iot, Type = Unit.Counter, Name = "Ind", Value = "99", TimeUtc = DateTime.UtcNow }.ToLine() + "\n" +
                            "{\"commit\":" + (eng.Commit + 1) + ",\"seq\":" + (eng.Gen.Seq + 1) + "}\n" +
                            new Unit { Seq = eng.Gen.Seq + 2, Ch = Unit.Iot, Type = Unit.Counter, Name = "Ind", Value = "98", TimeUtc = DateTime.UtcNow }.ToLine() + "\n";
            File.AppendAllText(c.OutboxFile, orphan + "{\"seq\":12,\"ch\":\"io", new UTF8Encoding(false));
            eng = new SenderEngine(c, hub, poster, null);
            eng.Open();
            Eq(iot, eng.Box.Iot.Count, "orphan commit + half line dropped");
            Eq(2, eng.Box.Dropped, "dropped unit count");
            Check(!File.ReadAllText(c.OutboxFile).Contains("\"99\""), "outbox rewritten without the orphan lines");

            // Back online, one row of A refused by OptiCloud: it goes to dead.jsonl after 3 tries; the rest goes through.
            hub.Online = true;
            poster.Online = true;
            string bKey = B + "@20261201220000";
            poster.Reject = delegate(string body) { return body.Contains("\"PartKey\":\"" + bKey + "\""); };
            Drive(eng, clock, clock.Now.AddMinutes(10), 100, null, c, null);
            Eq(0, eng.Box.Pending, "all delivered after coming back online");
            Check(File.Exists(c.DeadFile) && File.ReadAllText(c.DeadFile).Contains(bKey), "refused row in dead.jsonl");
            Eq(1L, eng.Dead, "one row set aside (B's rows superseded down to one)");
            int aRows = 0;
            foreach (Posted p in poster.Ok) if (p.Body.Contains("\"ScanId\":\"" + A + "\"")) aRows++;
            Eq(1, aRows, "A's waiting rows collapsed to the newest one");
            Check(eng.Superseded > 0, "superseded rows skipped (" + eng.Superseded + ")");
            CheckFinalA(LastRow(PostedUnits(poster), A), "outbox A");
            int sentMessages = hub.Sent.Count;

            // Restart once more: nothing is sent again.
            eng = new SenderEngine(c, hub, poster, null);
            eng.Open();
            Eq(0, eng.Box.Pending, "nothing waiting after restart");
            int okBefore = poster.Ok.Count;
            Drive(eng, clock, clock.Now.AddSeconds(30), 100, null, c, null);
            int dataMessages = 0;
            for (int i = sentMessages; i < hub.Sent.Count; i++) if (!hub.Sent[i].Value.Contains("\"Heartbeat\"")) dataMessages++;
            Eq(0, dataMessages, "no IoT entry sent twice after restart");
            Eq(okBefore, poster.Ok.Count, "no row sent twice after restart");
            var sent = Js.Deserialize<Dictionary<string, object>>(File.ReadAllText(c.SentFile));
            Check(Convert.ToInt64(sent["iot"]) > 0 && Convert.ToInt64(sent["row"]) > 0, "sent.json written");
        }

        static List<Unit> PostedUnits(FakePoster p)
        {
            var list = new List<Unit>();
            foreach (Posted x in p.Ok)
            {
                var v = Values(x.Body);
                list.Add(new Unit { Table = x.Table == "buffer-table" ? Unit.BufferTable : Unit.PartsTable, Key = V(v, x.Table == "buffer-table" ? "Time" : "PartKey"), Body = x.Body });
            }
            return list;
        }

        static void TestBackfill()
        {
            SenderConfig c = NewConfig("backfill");
            // Output from 23:45 (+01:00) on, expressed as PC local time.
            c.BackfillFrom = DateTime.SpecifyKind(DateTimeOffset.Parse("2026-12-01T23:45:00+01:00", CultureInfo.InvariantCulture).LocalDateTime, DateTimeKind.Unspecified);
            DryRun.Result r = DryRunScript(c);
            foreach (Unit u in r.Iot) Check(u.TimeUtc >= new DateTime(2026, 12, 1, 22, 45, 0, DateTimeKind.Utc), "no IoT entry before BackfillFrom (" + Times.Iso(u.TimeUtc) + ")");
            int ind = 0;
            foreach (Unit u in r.Iot) if (u.Name == "Ind") ind += int.Parse(u.Value);
            Eq(0, ind, "Ind of 23:41 not sent");
            var st = new List<string>();
            foreach (Unit u in r.Iot) if (u.Type == Unit.State) st.Add(u.Value + "@" + Times.Iso(u.TimeUtc));
            Eq("Runtime@2026-12-01T22:45:00.000Z,Downtime@2026-12-01T22:50:00.000Z,Runtime@2026-12-01T22:58:00.000Z", string.Join(",", st.ToArray()),
               "state at BackfillFrom announced, then the changes");
            var first = new List<string>();
            foreach (Unit u in r.Rows) if (u.Table == Unit.PartsTable) first.Add(u.Key);
            Check(first.Count >= 2 && first[0].StartsWith(A) && first[1].StartsWith(B), "sync row for every part on the line at the first output");
            foreach (Unit u in r.Rows)
                if (u.Table == Unit.BufferTable) Check(string.CompareOrdinal(u.Key, "2026-12-01T22:45:00.000Z") >= 0, "no buffer row before BackfillFrom (" + u.Key + ")");
            CheckFinalA(LastRow(r.Rows, A), "backfill A");
        }

        sealed class FakeServerClock : IServerClock
        {
            public readonly Queue<double> Offsets = new Queue<double>();
            public bool Online = true;
            public int Calls;
            public bool TryOffset(out double offsetSec, out string error)
            {
                Calls++;
                offsetSec = 0;
                error = null;
                if (!Online || Offsets.Count == 0) { error = "offline (test)"; return false; }
                offsetSec = Offsets.Dequeue();
                return true;
            }
        }

        static void TestClock()
        {
            SenderConfig c = NewConfig("clock");
            var clock = new FakeClock { Now = DateTimeOffset.Parse("2026-12-02T02:00:00+01:00", CultureInfo.InvariantCulture) };
            var hub = new FakeHub(clock);
            var poster = new FakePoster(clock);
            var sc = new FakeServerClock();
            sc.Offsets.Enqueue(240.2); sc.Offsets.Enqueue(239.8); sc.Offsets.Enqueue(400); // median 240.2
            WriteAll(c, Script());
            var eng = new SenderEngine(c, hub, poster, sc);
            eng.Open();
            Drive(eng, clock, clock.Now.AddMinutes(10), 100, null, c, null);
            Eq(3, sc.Calls, "three readings at start, none again within the hour");
            CheckEnvelopeTimes(hub, 240.2);
            Check(eng.LastClockLine != null && eng.LastClockLine.StartsWith("WARNING") && eng.LastClockLine.Contains("240.2"), "warning logged: " + eng.LastClockLine);

            Dictionary<string, object> a = LastRow(PostedUnits(poster), A);
            if (a == null) Fail("no row for A");
            else
            {
                Eq(A + "@20261201234000", V(a, "PartKey"), "PartKey not corrected (stable key)");
                Eq("2026-12-01T22:44:00.200Z", V(a, "FirstSeen"), "FirstSeen + 240.2 s");
                Eq("2026-12-01T22:45:00.200Z", V(a, "EnteredBuffer"), "EnteredBuffer + 240.2 s");
                Eq("2026-12-01T22:59:00.200Z", V(a, "ElementComplete"), "ElementComplete + 240.2 s");
                Eq("2026-12-01T23:44:00.200Z", V(a, "LeftLine"), "LeftLine + 240.2 s");
                Eq("39", V(a, "BufferMinutes"), "durations unchanged");
                Eq("infeed 23:44 > carriage:1 23:44 > buffer:27.1 23:45 > bcarriage:1 12-02 00:24 > carriage:1 00:24 > bcarriage:1 00:24 > station:2.1 00:24 > gone 00:44",
                   V(a, "Path"), "Path times corrected");
            }
            var first = new List<Entry>();
            foreach (KeyValuePair<DateTime, string> kv in hub.Sent)
                foreach (Entry en in Entries(kv.Value, kv.Key)) if (en.Type == "MachineState") first.Add(en);
            Check(first.Count > 0 && first[0].Time == new DateTime(2026, 12, 1, 21, 4, 0, 200, DateTimeKind.Utc), "IoT entry time + 240.2 s");
            int notRound = 0, slots = 0;
            foreach (Posted pz in poster.Ok)
                if (pz.Table == "buffer-table")
                {
                    slots++;
                    DateTime k = DateTime.Parse(V(Values(pz.Body), "Time"), CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal);
                    if (k.Second != 0 || k.Millisecond != 0 || k.Minute % 5 != 0) notRound++;
                }
            Check(slots > 30, "buffer rows sent (" + slots + ")");
            Eq(0, notRound, "buffer slot keys stay on round 5 minutes (corrected clock)");

            var st = Js.Deserialize<Dictionary<string, object>>(File.ReadAllText(c.StateFile));
            Eq("240.2", Convert.ToString(st["pcOffsetSec"], CultureInfo.InvariantCulture), "offset kept in state.json");

            // Restart while OptiCloud's clock cannot be read: the saved offset stays in use.
            sc.Online = false;
            eng = new SenderEngine(c, hub, poster, sc);
            eng.Open();
            Eq("240.2", eng.Gen.Corr.ToString(CultureInfo.InvariantCulture), "offset after restart");
            eng.Step(clock.Now);
            Eq("240.2", eng.Gen.Corr.ToString(CultureInfo.InvariantCulture), "failed reading keeps the offset");

            var g = new Generator(c);
            g.PcOffsetSec = 3;
            Eq("0", g.Corr.ToString(CultureInfo.InvariantCulture), "3 s: not corrected");
            g.PcOffsetSec = -6;
            Eq("-6", g.Corr.ToString(CultureInfo.InvariantCulture), "-6 s: corrected");

            // The dry run uses the offset the running sender saved (read only).
            DryRun.Result r = DryRun.Run(c, clock.Now);
            Dictionary<string, object> da = LastRow(r.Rows, A);
            Eq("2026-12-01T22:44:00.200Z", da == null ? "" : V(da, "FirstSeen"), "dry run applies the saved offset");
        }

        static void TestMisc()
        {
            string err;
            Eq(RowResult.Ok, HttpRowPoster.Classify(200, "{\"data\":{},\"errors\":[]}", out err), "200 no errors");
            Eq(RowResult.Rejected, HttpRowPoster.Classify(200, "{\"errors\":[\"bad column\"]}", out err), "200 with errors");
            Eq(RowResult.Rejected, HttpRowPoster.Classify(400, "bad", out err), "400");
            Eq(RowResult.Retry, HttpRowPoster.Classify(401, "", out err), "401");
            Eq(RowResult.Retry, HttpRowPoster.Classify(404, "", out err), "404 (wrong/missing list id: keep, do not set aside)");
            Eq(RowResult.Retry, HttpRowPoster.Classify(503, "", out err), "503");
            var c = new SenderConfig();
            c.MinSendIntervalMs = 250;
            Eq(5000, c.IotIntervalMs, "floor 5000");
            c.MinSendIntervalMs = 7000;
            Eq(7000, c.IotIntervalMs, "above the floor");
            Eq("058556050103", Generator.ElementBarcode("05855605010301"), "barcode 14 digits");
            Eq("", Generator.ElementBarcode("0585560501030"), "barcode 13 digits");
            Eq("", Generator.ElementBarcode("0585560501030X"), "barcode not digits");
            var g = new Generator(c);
            Eq("Frame", g.PartType(801), "801 Frame");
            Eq("Sash", g.PartType(802), "802 Sash");
            Eq("Unknown", g.PartType(300), "300 Unknown");
            Eq("Unknown", g.PartType(-1), "no func Unknown");
            Eq("(device key missing)", c.Missing().Contains("DeviceConnectionString") ? "(device key missing)" : c.Missing(), "Missing() lists the connection string");
            c.HubHost = "IotHubProdOptipeople.azure-devices.net"; c.DeviceId = "OM01488"; c.DeviceKey = "<DEVICE KEY>";
            Check(c.Missing().Contains("DeviceConnectionString"), "placeholder key counts as missing");
            c.CollectorDataDir = @"C:\x\data";
            c.StateDir = @"C:\x\data\sender";
            bool threw = false;
            try { c.GuardStateDir(); } catch (InvalidOperationException) { threw = true; }
            Check(threw, "StateDir inside the collector's data refused");
        }
    }
}
