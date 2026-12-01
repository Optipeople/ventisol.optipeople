using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace OptipeopleKmw.Sender.Tests
{
    /// <summary>
    /// Robustness tests (review 2026-12-01): the sender's own files held by someone else for a while, a corrupt
    /// state.json, the PC clock set back across midnight, a torn last line, clock offset in the envelope, IoT pace
    /// across a restart. No network.
    /// </summary>
    static partial class TestProgram
    {
        static DateTimeOffset At(string s) { return DateTimeOffset.Parse(s, CultureInfo.InvariantCulture); }

        /// <summary>Holds files exclusively (as antivirus or a backup would) during given windows of fake time.</summary>
        sealed class Holder : IDisposable
        {
            sealed class W { public string Path; public DateTimeOffset From, To; }
            readonly List<W> _w = new List<W>();
            readonly Dictionary<string, FileStream> _open = new Dictionary<string, FileStream>();
            public int Held; // how many times a hold was taken

            public Holder Add(string path, DateTimeOffset from, DateTimeOffset to) { _w.Add(new W { Path = path, From = from, To = to }); return this; }

            public void Update(DateTimeOffset now)
            {
                foreach (W w in _w)
                {
                    bool on = now >= w.From && now < w.To;
                    FileStream fs;
                    bool have = _open.TryGetValue(w.Path, out fs);
                    if (on && !have && File.Exists(w.Path))
                    {
                        try { _open[w.Path] = new FileStream(w.Path, FileMode.Open, FileAccess.ReadWrite, FileShare.None); Held++; }
                        catch (IOException) { } // the sender is replacing it right now: next step
                    }
                    else if (!on && have) { fs.Dispose(); _open.Remove(w.Path); }
                }
            }

            public void Dispose() { foreach (FileStream fs in _open.Values) fs.Dispose(); _open.Clear(); }
        }

        static void TestDiskFaults()
        {
            SenderConfig c = NewConfig("disk");
            c.RowIntervalMs = 1000;
            var clock = new FakeClock { Now = At("2026-12-01T21:59:50+01:00") };
            var hub = new FakeHub(clock);
            var poster = new FakePoster(clock);
            List<Ev> feed = Script();
            var eng = new SenderEngine(c, hub, poster, null);
            eng.Open();

            DateTimeOffset sentFrom = At("2026-12-01T23:40:20+01:00"), sentTo = At("2026-12-01T23:43:00+01:00");
            using (var hold = new Holder()
                .Add(c.SentFile, sentFrom, sentTo)                                                         // sending confirmations
                .Add(c.StateFile, At("2026-12-01T23:50:05+01:00"), At("2026-12-01T23:53:00+01:00"))       // prepare + reload
                .Add(c.OutboxFile, At("2026-12-01T23:56:00+01:00"), At("2026-12-01T23:57:30+01:00")))     // outbox append + reload
            {
                int sendsBefore = -1, sendsWhileHeld = -1;
                Drive(eng, clock, At("2026-12-02T01:30:00+01:00"), 200, feed, c, delegate(DateTimeOffset now)
                {
                    if (now >= sentFrom && sendsBefore < 0) sendsBefore = DataMessages(hub, 0) + poster.Ok.Count;
                    if (now >= sentTo && sendsWhileHeld < 0) sendsWhileHeld = DataMessages(hub, 0) + poster.Ok.Count - sendsBefore;
                    hold.Update(now);
                });
                Eq(3, hold.Held, "all three files were held once");
                Eq(1, sendsWhileHeld, "while sent.json could not be saved, exactly one message/row went out (then sending paused)");
            }
            Eq(0, eng.Box.Pending, "nothing left waiting at the end");
            Check(!eng.Box.SentDirty, "sent.json saved again");

            var all = new List<Entry>();
            foreach (KeyValuePair<DateTime, string> kv in hub.Sent)
                foreach (Entry en in Entries(kv.Value, kv.Key)) if (en.Type != "Heartbeat") all.Add(en);
            var states = new List<string>();
            var sums = new Dictionary<string, int>();
            foreach (Entry en in all)
            {
                if (en.Type == "MachineState") states.Add(en.Value);
                else { int n; sums.TryGetValue(en.Name, out n); sums[en.Name] = n + int.Parse(en.Value); }
            }
            Eq("Runtime,Downtime,Runtime", string.Join(",", states.ToArray()), "machine states once each despite the failed writes");
            foreach (string name in new[] { "Ind", "Ud", "Element", "Einzel" })
                Eq(1, sums.ContainsKey(name) ? sums[name] : 0, name + " total once");
            Dictionary<string, object> lastA = null;
            var slots = new HashSet<string>();
            int dupSlots = 0;
            foreach (Posted p in poster.Ok)
            {
                var v = Values(p.Body);
                if (p.Table == "buffer-table") { if (!slots.Add(V(v, "Time"))) dupSlots++; }
                else if (V(v, "ScanId") == A) lastA = v;
            }
            CheckFinalA(lastA, "disk faults A");
            Eq(0, dupSlots, "no buffer slot sent twice");
            int missing = 0;
            for (DateTime s = new DateTime(2026, 12, 1, 21, 0, 0, DateTimeKind.Utc); s <= new DateTime(2026, 12, 2, 0, 25, 0, DateTimeKind.Utc); s = s.AddMinutes(5))
                if (!slots.Contains(Times.Iso(s))) missing++;
            Eq(0, missing, "every 5 min slot sent");

            // A crash while sent.json is behind: at most the one unsaved message/row is sent again.
            SenderConfig c2 = NewConfig("disk-crash");
            clock.Now = At("2026-12-01T23:39:50+01:00");
            var hub2 = new FakeHub(clock);
            var poster2 = new FakePoster(clock);
            feed = Script();
            eng = new SenderEngine(c2, hub2, poster2, null);
            eng.Open();
            Drive(eng, clock, At("2026-12-01T23:40:00+01:00"), 200, feed, c2, null); // the history is being sent (one row per s)
            Check(eng.Box.Rows.Count > 0, "rows waiting when sent.json gets held");
            int m0 = hub2.Sent.Count, r0 = poster2.Ok.Count;
            using (var hold = new Holder().Add(c2.SentFile, clock.Now, At("2026-12-01T23:45:00+01:00")))
            {
                Drive(eng, clock, At("2026-12-01T23:41:00+01:00"), 200, feed, c2, hold.Update);
                Check(eng.Box.SentDirty, "sent.json behind memory while held");
            }
            int msgsDuring = 0;
            for (int i = m0; i < hub2.Sent.Count; i++) if (!hub2.Sent[i].Value.Contains("\"Heartbeat\"")) msgsDuring++;
            int rowsDuring = poster2.Ok.Count - r0;
            Eq(1, msgsDuring + rowsDuring, "one message/row sent before sending paused");
            hub2.Close();
            eng = new SenderEngine(c2, hub2, poster2, null); // crash: the unsaved confirmation is lost
            eng.Open();
            Drive(eng, clock, At("2026-12-01T23:50:00+01:00"), 200, feed, c2, null);
            var seenEntries = new Dictionary<string, int>();
            int dupEntries = 0;
            foreach (KeyValuePair<DateTime, string> kv in hub2.Sent)
                foreach (Entry en in Entries(kv.Value, kv.Key))
                {
                    if (en.Type == "Heartbeat") continue;
                    string k = en.Type + "|" + en.Name + "|" + en.Value + "|" + Times.Iso(en.Time);
                    int n;
                    seenEntries.TryGetValue(k, out n);
                    seenEntries[k] = n + 1;
                    if (n > 0) dupEntries++;
                }
            var bodies = new HashSet<string>();
            int dupRows = 0;
            foreach (Posted p in poster2.Ok) if (!bodies.Add(p.Body)) dupRows++;
            if (rowsDuring == 1) { Eq(1, dupRows, "the unsaved row sent once more"); Eq(0, dupEntries, "no IoT entry twice"); }
            else
            {
                Eq(0, dupRows, "no row twice");
                string during = null;
                for (int i = m0; i < hub2.Sent.Count && during == null; i++) if (!hub2.Sent[i].Value.Contains("\"Heartbeat\"")) during = hub2.Sent[i].Value;
                int inMsg = during == null ? 0 : Entries(during, DateTime.MinValue).Count;
                Check(dupEntries >= 1 && dupEntries <= inMsg, "at worst the entries of the one unsaved message twice (" + dupEntries + " of " + inMsg + ")");
            }
        }

        static int DataMessages(FakeHub hub, int from)
        {
            int n = 0;
            for (int i = from; i < hub.Sent.Count; i++) if (!hub.Sent[i].Value.Contains("\"Heartbeat\"")) n++;
            return n;
        }

        static void TestCorruptState()
        {
            SenderConfig c = NewConfig("corrupt");
            var clock = new FakeClock { Now = At("2026-12-02T02:00:00+01:00") };
            var hub = new FakeHub(clock);
            var poster = new FakePoster(clock);
            List<Ev> evs = Script();
            evs.RemoveRange(20, evs.Count - 20); // up to seq 20
            WriteAll(c, evs);
            var eng = new SenderEngine(c, hub, poster, null);
            eng.Open();
            Drive(eng, clock, clock.Now.AddMinutes(1), 100, null, c, null);
            Eq(20L, eng.Tail.LastSeq, "events read");

            Generator gen0 = eng.Gen;
            EventTail tail0 = eng.Tail;
            Outbox box0 = eng.Box;
            long commit0 = eng.Commit;
            File.WriteAllText(c.StateFile, "{\"version\":1,\"commit\":3,\"tail\":{\"file\":\"2026-12-0", new UTF8Encoding(false));
            string msg = null;
            try { eng.Open(); }
            catch (CorruptStateException ex) { msg = ex.Message; }
            Check(msg != null && msg.Contains("state.json"), "Open on a corrupt state.json fails clearly (" + msg + ")");
            Check(ReferenceEquals(gen0, eng.Gen) && ReferenceEquals(tail0, eng.Tail) && ReferenceEquals(box0, eng.Box) && commit0 == eng.Commit,
                  "a failed Open leaves the engine as it was");
            Eq(20L, eng.Tail.LastSeq, "tail not replayed from seq 0");

            // In the running loop: a prepare step fails (outbox held) and the reload finds the corrupt state.json -> Step throws.
            Append(c, E(21, "2026-12-02T02:01:00.000+01:00", "part_seen", Seen("33333333333333", "e3", 100, 1, 1, "buffer:5.1", false)));
            msg = null;
            using (var fs = new FileStream(c.OutboxFile, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                try { Drive(eng, clock, clock.Now.AddSeconds(30), 100, null, c, null); }
                catch (CorruptStateException ex) { msg = ex.Message; }
            }
            Check(msg != null && msg.Contains("state.json"), "Step stops with the corrupt state.json instead of replaying (" + msg + ")");

            // At start the same; and a corrupt sent.json too.
            msg = null;
            try { new SenderEngine(c, hub, poster, null).Open(); }
            catch (CorruptStateException ex) { msg = ex.Message; }
            Check(msg != null, "start with a corrupt state.json fails clearly");
            SenderConfig c2 = NewConfig("corrupt-sent");
            File.WriteAllText(c2.SentFile, "{\"iot\":12,\"ro", new UTF8Encoding(false));
            msg = null;
            try { new SenderEngine(c2, hub, poster, null).Open(); }
            catch (CorruptStateException ex) { msg = ex.Message; }
            Check(msg != null && msg.Contains("sent.json"), "corrupt sent.json fails clearly (" + msg + ")");
        }

        static string Line(long seq, string t) { return E(seq, t, "collector", "\"msg\":\"" + seq + "\"").Line() + "\n"; }

        static string Seqs(List<KEvent> evs)
        {
            var s = new List<string>();
            foreach (KEvent e in evs) s.Add(e.Seq.ToString(CultureInfo.InvariantCulture));
            return string.Join(",", s.ToArray());
        }

        static void TestTailClockBack()
        {
            SenderConfig c = NewConfig("tail-clockback");
            string d1 = Path.Combine(c.EventsDir, "2026-12-01.jsonl"), d2 = Path.Combine(c.EventsDir, "2026-12-02.jsonl");
            var enc = new UTF8Encoding(false);
            File.WriteAllText(d1, Line(1, "2026-12-01T23:59:00.000+01:00") + Line(2, "2026-12-01T23:59:30.000+01:00") + Line(3, "2026-12-01T23:59:59.000+01:00"), enc);
            var tail = new EventTail(c.EventsDir);
            bool more;
            Eq("1,2,3", Seqs(tail.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "day 1");
            File.WriteAllText(d2, Line(4, "2026-12-02T00:00:05.000+01:00"), enc);
            Eq("4", Seqs(tail.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "day 2");
            Eq("2026-12-02.jsonl", tail.File, "moved to day 2");

            // PC clock set back to 23:58 of day 1: the collector appends there, then (clock forward again) to day 2.
            File.AppendAllText(d1, Line(5, "2026-12-01T23:58:00.000+01:00") + Line(6, "2026-12-01T23:59:00.000+01:00"), enc);
            File.AppendAllText(d2, Line(7, "2026-12-02T00:00:01.000+01:00"), enc);
            Eq("5,6,7", Seqs(tail.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "growth of the day left is read, merged by seq");
            File.AppendAllText(d2, Line(8, "2026-12-02T00:00:02.000+01:00"), enc);
            File.AppendAllText(d1, Line(9, "2026-12-01T23:59:10.000+01:00"), enc);
            Eq("8,9", Seqs(tail.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "interleaved");
            Eq("", Seqs(tail.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "nothing read twice");

            // Saved and loaded (restart): day 1 is still watched.
            var g = new Generator(c);
            var tail2 = new EventTail(c.EventsDir);
            StateStore.Load(StateStore.ToJson(g, tail, 0), new Generator(c), tail2);
            Eq(tail.Offset, tail2.Offset, "offset kept");
            Check(tail2.Earlier.ContainsKey("2026-12-01.jsonl"), "watched earlier file kept in state.json");
            File.AppendAllText(d1, Line(10, "2026-12-01T23:59:20.000+01:00"), enc);
            Eq("10", Seqs(tail2.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "after a restart");

            // A day file that appears before the current one while running (clock set back by days).
            string d0 = Path.Combine(c.EventsDir, "2026-11-30.jsonl");
            File.WriteAllText(d0, Line(11, "2026-11-30T12:00:00.000+01:00") + Line(3, "2026-11-30T12:00:00.000+01:00"), enc);
            Eq("11", Seqs(tail2.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "new earlier file read; old seq skipped");

            // Batch limit across files, and hold.
            File.AppendAllText(d0, Line(12, "2026-11-30T12:00:01.000+01:00") + Line(13, "2026-11-30T12:00:02.000+01:00"), enc);
            File.AppendAllText(d2, Line(14, "2026-12-02T09:00:00.000+01:00"), enc);
            Eq("12,13", Seqs(tail2.ReadNew(2, DateTimeOffset.MaxValue, out more)), "batch of 2");
            Check(more, "more after a full batch");
            Eq("", Seqs(tail2.ReadNew(1000, At("2026-12-02T08:00:00+01:00"), out more)), "held");
            Eq("14", Seqs(tail2.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "rest");

            // Retention removes a watched file: no error, no longer watched.
            File.Delete(d1);
            Eq("", Seqs(tail2.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "after retention");
            Check(!tail2.Earlier.ContainsKey("2026-12-01.jsonl"), "removed file no longer watched");
            Eq(0, tail2.BadLines, "no unreadable lines");
        }

        static void TestTornLine()
        {
            SenderConfig c = NewConfig("tail-torn");
            string f = Path.Combine(c.EventsDir, "2026-12-01.jsonl");
            var enc = new UTF8Encoding(false);
            File.WriteAllText(f, Line(1, "2026-12-01T10:00:00.000+01:00") + "{\"seq\":2,\"t\":\"2026-12-01T10:00:0", enc);
            var tail = new EventTail(c.EventsDir);
            bool more;
            Eq("1", Seqs(tail.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "torn line waits (could still be completed)");
            Eq(0, tail.BadLines, "not counted yet");
            // The collector restarts after a crash and starts a new line after the torn one.
            File.AppendAllText(f, "\n" + Line(2, "2026-12-01T10:05:00.000+01:00") + Line(3, "2026-12-01T10:05:01.000+01:00"), enc);
            Eq("2,3", Seqs(tail.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "lines after the torn one are read");
            Eq(1, tail.BadLines, "torn line skipped once");
            Check(tail.LastBadLine != null && tail.LastBadLine.StartsWith("2026-12-01.jsonl@") && tail.LastBadLine.Contains("\"seq\":2"), "torn line logged: " + tail.LastBadLine);
            Eq("", Seqs(tail.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "nothing more");
            Eq(1, tail.BadLines, "not counted again");

            // A torn line in front of a held event: skipped once, the held event is read later.
            File.AppendAllText(f, "{\"seq\":4,\"t\":\n" + Line(4, "2026-12-01T12:00:00.000+01:00"), enc);
            Eq("", Seqs(tail.ReadNew(1000, At("2026-12-01T11:00:00+01:00"), out more)), "held");
            Eq("4", Seqs(tail.ReadNew(1000, DateTimeOffset.MaxValue, out more)), "held event read later");
            Eq(2, tail.BadLines, "second torn line counted once");
        }

        static void TestRestartPacing()
        {
            SenderConfig c = NewConfig("restart-pacing");
            var clock = new FakeClock { Now = At("2026-12-01T21:59:58+01:00") };
            var hub = new FakeHub(clock);
            var poster = new FakePoster(clock);
            List<Ev> feed = Script();
            var eng = new SenderEngine(c, hub, poster, null);
            eng.Open();
            while (DataMessages(hub, 0) < 1)
            {
                while (feed.Count > 0 && feed[0].Time <= clock.Now) { Append(c, feed[0]); feed.RemoveAt(0); }
                eng.Step(clock.Now);
                clock.Now = clock.Now.AddMilliseconds(50);
            }
            // Restart right after a publish (new process, new connection).
            hub.Close();
            eng = new SenderEngine(c, hub, poster, null);
            eng.Open();
            Drive(eng, clock, clock.Now.AddMinutes(2), 50, feed, c, null);
            double minGap = double.MaxValue;
            for (int i = 1; i < hub.Sent.Count; i++) minGap = Math.Min(minGap, (hub.Sent[i].Key - hub.Sent[i - 1].Key).TotalMilliseconds);
            Check(hub.Sent.Count >= 3, "messages after the restart (" + hub.Sent.Count + ")");
            Check(minGap >= 5000, "IoT messages >= 5 s apart across a quick restart (min " + minGap + " ms)");
        }

        /// <summary>Envelope and heartbeat times carry the clock offset (checked inside TestClock's run).</summary>
        static void CheckEnvelopeTimes(FakeHub hub, double offsetSec)
        {
            int bad = 0, n = 0;
            foreach (KeyValuePair<DateTime, string> kv in hub.Sent)
            {
                var d = Js.Deserialize<Dictionary<string, object>>(kv.Value);
                DateTime top = DateTime.Parse(Convert.ToString(d["time"]), CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal);
                DateTime want = kv.Key.AddSeconds(offsetSec);
                n++;
                if (Math.Abs((top - want).TotalMilliseconds) > 1) bad++;
                if (Convert.ToString(d["inputType"]) == "Heartbeat")
                    foreach (Entry en in Entries(kv.Value, kv.Key)) if (Math.Abs((en.Time - want).TotalMilliseconds) > 1) bad++;
            }
            Check(n > 0, "messages to check");
            Eq(0, bad, "envelope 'time' and heartbeat times = send time + offset");
        }
    }
}
