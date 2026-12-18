using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Reflection;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

[assembly: AssemblyTitle("Optipeople Sender")]
[assembly: AssemblyDescription("Sends the Optipeople Collector's data for the Schirmer BAZ to OptiCloud")]
[assembly: AssemblyVersion("1.0.0.0")]

namespace OptipeopleCollector.Sender
{
    static class Program
    {
        /// <summary>
        /// OptipeopleSender.exe --dry-run     prepare everything, write it to data\dryrun\, send nothing, exit
        /// OptipeopleSender.exe               run in a console window until Ctrl+C
        /// OptipeopleSender.exe --run-for=N   run for N seconds, then stop cleanly
        /// (started by the Windows service manager it runs as a service)
        /// </summary>
        static int Main(string[] args)
        {
            bool dry = false;
            int runFor = 0;
            foreach (string a in args)
            {
                if (string.Equals(a, "--dry-run", StringComparison.OrdinalIgnoreCase)) dry = true;
                if (a.StartsWith("--run-for=", StringComparison.OrdinalIgnoreCase)) int.TryParse(a.Substring(10), out runFor);
            }

            if (dry) { Log.Echo = true; return SenderLoop.DryRun(); }

            if (Environment.UserInteractive || runFor > 0)
            {
                var stop = new ManualResetEvent(false);
                Console.CancelKeyPress += delegate(object s, ConsoleCancelEventArgs e) { e.Cancel = true; stop.Set(); };
                Timer timer = null;
                if (runFor > 0) timer = new Timer(delegate { stop.Set(); }, null, runFor * 1000, Timeout.Infinite);
                Log.Echo = true;
                int rc = SenderLoop.Run(stop);
                if (timer != null) timer.Dispose();
                return rc;
            }

            ServiceBase.Run(new SenderService());
            return 0;
        }
    }

    sealed class SenderService : ServiceBase
    {
        readonly ManualResetEvent _stop = new ManualResetEvent(false);
        Thread _worker;

        public SenderService()
        {
            ServiceName = "OptipeopleSender";
            CanStop = true;
            CanShutdown = true;
            CanPauseAndContinue = false;
            AutoLog = false;
        }

        protected override void OnStart(string[] args)
        {
            _worker = new Thread(delegate()
            {
                int rc = SenderLoop.Run(_stop);
                // If the work ended by itself (another sender running, fatal error), the service must not
                // stay "Running" while doing nothing: report it as stopped with an error.
                if (!_stop.WaitOne(0))
                {
                    ExitCode = rc == 0 ? 1 : rc;
                    try { Stop(); } catch (Exception) { }
                }
            });
            _worker.IsBackground = true;
            _worker.Name = "sender";
            _worker.Start();
        }

        protected override void OnStop()
        {
            _stop.Set();
            if (_worker != null && _worker != Thread.CurrentThread) _worker.Join(8000);
        }

        protected override void OnShutdown() { OnStop(); }
    }

    static class SenderLoop
    {
        static readonly int[] Backoff = { 5, 10, 20, 40, 80, 120 };
        const int MaxPending = 20000;

        static void LowPriority()
        {
            try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.Idle; } catch (Exception) { }
            try { Thread.CurrentThread.Priority = ThreadPriority.Lowest; } catch (Exception) { }
        }

        static DateTime Floor(DateTime t, int seconds)
        {
            long ticks = seconds * TimeSpan.TicksPerSecond;
            return new DateTime(t.Ticks / ticks * ticks, DateTimeKind.Unspecified);
        }

        static DateTime StartOf(SenderConfig cfg)
        {
            if (cfg.BackfillFrom != DateTime.MinValue) return cfg.BackfillFrom;
            DateTime e = EventReader.EarliestDay(cfg.EventsDir);
            return e == DateTime.MaxValue ? DateTime.Today : e;
        }

        // ------------------------------------------------------------------ dry run

        public static int DryRun()
        {
            try
            {
                LowPriority();
                SenderConfig cfg = SenderConfig.Load();
                string dir = Path.Combine(cfg.StateDir, "dryrun");
                Directory.CreateDirectory(dir);
                if (cfg.PartsTableId.Length == 0) cfg.PartsTableId = "(not set)";

                var catalog = new PartsCatalog();
                DateTime start = StartOf(cfg);
                catalog.Scan(cfg.OrderXmlDirs, start.AddDays(-60), null);
                catalog.Scan(cfg.OrderXmlSeedDirs, start.AddDays(-60), null);
                catalog.LoadCollectorCache(Path.Combine(cfg.CollectorDataDir, "lots.json"));

                var gen = new Generator(cfg, catalog);
                var units = new List<Unit>();
                DateTime limit = Floor(DateTime.Now.AddSeconds(-cfg.SettleSeconds), cfg.BucketSeconds);
                if (limit > cfg.HoldAfter) limit = cfg.HoldAfter;
                DateTime w = start;
                while (w < limit)
                {
                    DateTime t = w.Date.AddDays(1);
                    if (t > limit) t = limit;
                    gen.Process(EventReader.Load(cfg.EventsDir, w, t), t, units);
                    w = t;
                }

                var iot = new List<Unit>();
                var rows = new List<Unit>();
                foreach (Unit u in units) { if (u.Ch == Unit.Iot) iot.Add(u); else rows.Add(u); }

                // Per-day overview (machine local date of the event time).
                var perDay = new SortedDictionary<string, int[]>(StringComparer.Ordinal);
                int nBatch = 0, nState = 0, nCounter = 0;
                long parts = 0, bars = 0;
                foreach (Unit u in iot)
                {
                    string day = Json.Date(u.TimeUtc.ToLocalTime());
                    int[] c;
                    if (!perDay.TryGetValue(day, out c)) { c = new int[5]; perDay[day] = c; }
                    if (u.Type == Unit.Batch) { nBatch++; c[0]++; }
                    else if (u.Type == Unit.State) { nState++; c[1]++; }
                    else
                    {
                        nCounter++;
                        int n = int.Parse(u.Value, CultureInfo.InvariantCulture);
                        if (u.Name == cfg.CounterParts) { parts += n; c[2] += n; } else { bars += n; c[3] += n; }
                    }
                }

                int messages = 0;
                using (var wr = new StreamWriter(Path.Combine(dir, "preview-iot.jsonl"), false, Io.Utf8))
                {
                    var rest = new List<Unit>(iot);
                    DateTime now = DateTime.UtcNow;
                    int at = 0;
                    while (at < rest.Count)
                    {
                        var view = rest.GetRange(at, Math.Min(cfg.MaxEntriesPerMessage, rest.Count - at));
                        int n = Envelope.GroupSize(view, cfg.MaxEntriesPerMessage);
                        wr.Write(Envelope.Build(cfg.DeviceId, view, n, now));
                        wr.Write('\n');
                        string day = Json.Date(view[0].TimeUtc.ToLocalTime());
                        perDay[day][4]++;
                        at += n;
                        messages++;
                    }
                }
                using (var wr = new StreamWriter(Path.Combine(dir, "preview-rows.jsonl"), false, Io.Utf8))
                    foreach (Unit u in rows) { wr.Write(u.Body); wr.Write('\n'); }

                Console.WriteLine("DRY RUN - nothing was sent. Range " + Times.Local(start) + " .. " + Times.Local(limit));
                Console.WriteLine("Order files known: " + catalog.Count + " lot(s)");
                Console.WriteLine("IoT entries: " + iot.Count + "  (order starts " + nBatch + ", state changes " + nState + ", counter entries " + nCounter + ")");
                Console.WriteLine("Counter totals: " + cfg.CounterParts + " = " + parts + " part(s), " + cfg.CounterBars + " = " + bars + " bar(s)");
                Console.WriteLine("IoT messages after grouping: " + messages + "  -> about " +
                                  (messages * (cfg.MinSendIntervalMs / 1000.0) / 60.0).ToString("0", CultureInfo.InvariantCulture) + " min at one per " + cfg.MinSendIntervalMs + " ms");
                Console.WriteLine("List rows: " + rows.Count + " (without barcode: " + gen.RowsWithoutBarcode + ")  -> about " +
                                  (rows.Count * (cfg.RowIntervalMs / 1000.0) / 60.0).ToString("0", CultureInfo.InvariantCulture) + " min");
                Console.WriteLine();
                Console.WriteLine("day         orderStarts  stateChanges  parts  bars  messages");
                foreach (KeyValuePair<string, int[]> kv in perDay)
                    Console.WriteLine(kv.Key + "  " + kv.Value[0].ToString().PadLeft(11) + "  " + kv.Value[1].ToString().PadLeft(12) + "  " +
                                      kv.Value[2].ToString().PadLeft(5) + "  " + kv.Value[3].ToString().PadLeft(4) + "  " + kv.Value[4].ToString().PadLeft(8));
                Console.WriteLine();
                Console.WriteLine("Written: " + Path.Combine(dir, "preview-iot.jsonl") + " and preview-rows.jsonl");
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Dry run failed: " + ex);
                return 1;
            }
        }

        // ------------------------------------------------------------------ normal run

        public static int Run(WaitHandle stop)
        {
            SenderConfig cfg;
            try
            {
                cfg = SenderConfig.Load();
                Directory.CreateDirectory(cfg.StateDir);
                Log.Init(cfg.LogFile);
            }
            catch (Exception ex)
            {
                try { Console.Error.WriteLine("Cannot start: " + ex.Message); } catch (Exception) { }
                return 1;
            }

            Mutex single = null;
            try
            {
                bool created;
                single = new Mutex(true, @"Global\OptipeopleSender", out created);
                if (!created) { Log.Write("Another sender is already running - exiting."); return 2; }
            }
            catch (Exception)
            {
                Log.Write("Another sender is already running (different account) - exiting.");
                return 2;
            }

            try
            {
                LowPriority();
                ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
                ServicePointManager.Expect100Continue = false;

                string missing = cfg.Missing();
                if (!cfg.SendEnabled || missing.Length > 0)
                {
                    Log.Write("Sender started but NOT sending: " + (missing.Length > 0 ? "missing setting(s) " + missing : "SendEnabled is false") + ".");
                    stop.WaitOne();
                    return 0;
                }

                Log.Write("Sender started (" + (Environment.UserInteractive ? "console" : "service") + "), device " + cfg.DeviceId +
                          ", state folder " + cfg.StateDir + (cfg.HoldAfter != DateTime.MaxValue ? ", holding after " + Times.Local(cfg.HoldAfter) : ""));
                Loop(cfg, stop);
                Log.Write("Sender stopped.");
                return 0;
            }
            catch (Exception ex)
            {
                Log.Write("Fatal: " + ex);
                return 1;
            }
            finally
            {
                try { single.ReleaseMutex(); } catch (Exception) { }
                single.Dispose();
            }
        }

        sealed class Ctx
        {
            public SenderConfig Cfg;
            public Outbox Box;
            public Generator Gen;
            public PartsCatalog Catalog;
            public DateTime Start, W;
            public DateTime LastStateSave = DateTime.MinValue, LastCatalogScan = DateTime.MinValue;
            public List<Ev> DayEvents;
            public DateTime DayLoaded = DateTime.MinValue;
            public string DayStamp;
            public long IotMessages, RowsSent, Dead;
        }

        static void Loop(SenderConfig cfg, WaitHandle stop)
        {
            var c = new Ctx();
            c.Cfg = cfg;
            c.Box = new Outbox(cfg);
            c.Box.Load();

            // state.json: where the back-fill started, and how far events were looked at when nothing had to be sent.
            DateTime stateW = DateTime.MinValue;
            long stateSeq = 0;
            if (File.Exists(cfg.StateFile))
            {
                var d = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(cfg.StateFile, Io.Utf8));
                c.Start = Times.ParseLocal(Json.GetStr(d, "start"));
                stateW = Times.ParseLocal(Json.GetStr(d, "w"));
                stateSeq = Json.GetLong(d, "seq", 0);
            }
            if (c.Start == DateTime.MinValue) c.Start = StartOf(cfg);
            c.W = c.Start;
            if (c.Box.Watermark > c.W) c.W = c.Box.Watermark;
            if (stateW > c.W) c.W = stateW;

            c.Catalog = new PartsCatalog();
            ScanCatalog(c, stop, true);

            c.Gen = new Generator(cfg, c.Catalog);
            c.Gen.Seq = Math.Max(Math.Max(c.Box.Seq, stateSeq), Math.Max(c.Box.SentIot, c.Box.SentRow));
            if (c.W > c.Start) c.Gen.Process(EventReader.Load(cfg.EventsDir, c.Start, c.W), c.W, null); // replay, no output
            SaveState(c);
            Log.Write("Back-fill start " + Times.Local(c.Start) + ", prepared up to " + Times.Local(c.W) + ", waiting: " +
                      c.Box.Iot.Count + " IoT entr(ies), " + c.Box.Rows.Count + " row(s); order files: " + c.Catalog.Count + " lot(s)");

            var hub = new IotHubClient(cfg.HubHost, cfg.DeviceId, cfg.DeviceKey);
            DateTime nextGen = DateTime.MinValue, nextIot = DateTime.MinValue, nextRow = DateTime.MinValue;
            DateTime lastHeartbeat = DateTime.MinValue, lastReport = DateTime.Now;
            int iotFails = 0, rowFails = 0, genFails = 0;
            string lastRowError = null;
            int sameRowError = 0;

            try
            {
                // Tick once a second when idle; faster only while there is something waiting to be sent.
                while (!stop.WaitOne(c.Box.Pending > 0 ? 50 : 1000))
                {
                    DateTime now = DateTime.Now;

                    // 1. Prepare: turn new collector events into outbox lines.
                    if (now >= nextGen)
                    {
                        try
                        {
                            if ((now - c.LastCatalogScan).TotalSeconds >= 60) ScanCatalog(c, stop, false);
                            bool more = Generate(c, now);
                            // Idle: look again in 1 s. Generate returns at once until the next slot is settled.
                            nextGen = more ? now : now.AddSeconds(1);
                            genFails = 0;
                        }
                        catch (Exception ex)
                        {
                            if (genFails++ < 3 || genFails % 100 == 0) Log.Write("Preparing failed: " + ex.Message);
                            nextGen = now.AddSeconds(30);
                        }
                    }

                    // 2. IoT Hub: heartbeat, then the waiting entries, one message per interval.
                    if (now >= nextIot)
                    {
                        try
                        {
                            bool heartbeatDue = (now - lastHeartbeat).TotalMinutes >= cfg.HeartbeatMinutes;
                            if (hub.TokenNearExpiry) hub.Close();
                            if (!hub.Connected && (heartbeatDue || c.Box.Iot.Count > 0))
                            {
                                hub.Connect();
                                Log.Write("Connected to " + cfg.HubHost);
                            }
                            if (hub.Connected)
                            {
                                if (heartbeatDue)
                                {
                                    hub.Publish(Envelope.Heartbeat(cfg.DeviceId, DateTime.UtcNow));
                                    lastHeartbeat = now;
                                    nextIot = now.AddMilliseconds(cfg.MinSendIntervalMs);
                                }
                                else if (c.Box.Iot.Count > 0)
                                {
                                    int n = Envelope.GroupSize(c.Box.Iot, cfg.MaxEntriesPerMessage);
                                    hub.Publish(Envelope.Build(cfg.DeviceId, c.Box.Iot, n, DateTime.UtcNow));
                                    c.Box.MarkSent(Unit.Iot, c.Box.Iot[n - 1].Seq);
                                    c.Box.Iot.RemoveRange(0, n);
                                    c.IotMessages++;
                                    nextIot = now.AddMilliseconds(cfg.MinSendIntervalMs);
                                }
                                else if ((DateTime.UtcNow - hub.LastTrafficUtc).TotalSeconds >= 120) hub.Ping();
                            }
                            iotFails = 0;
                        }
                        catch (Exception ex)
                        {
                            hub.Close();
                            int wait = Backoff[Math.Min(iotFails, Backoff.Length - 1)];
                            if (iotFails++ < 3 || iotFails % 30 == 0) Log.Write("IoT Hub: " + ex.Message + " - trying again in " + wait + " s");
                            nextIot = now.AddSeconds(wait);
                        }
                    }

                    // 3. List rows: one per interval, oldest first.
                    if (now >= nextRow && c.Box.Rows.Count > 0)
                    {
                        Unit u = c.Box.Rows[0];
                        string error;
                        int result = PostRow(cfg, u.Body, out error);
                        if (result == RowOk)
                        {
                            c.Box.MarkSent(Unit.Row, u.Seq);
                            c.Box.Rows.RemoveAt(0);
                            c.RowsSent++;
                            rowFails = 0;
                            sameRowError = 0;
                            lastRowError = null;
                            nextRow = now.AddMilliseconds(cfg.RowIntervalMs);
                        }
                        else
                        {
                            if (result == RowRejected && error == lastRowError) sameRowError++; else sameRowError = result == RowRejected ? 1 : 0;
                            lastRowError = error;
                            if (result == RowRejected && sameRowError >= 3)
                            {
                                // OptiCloud refuses this row itself: set it aside so it cannot block the rows behind it.
                                try { File.AppendAllText(cfg.DeadFile, "{\"error\":" + Json.Str(error) + ",\"row\":" + u.Body + "}\n", Io.Utf8); } catch (Exception) { }
                                Log.Write("Row set aside after 3 refusals (see dead.jsonl): " + error);
                                c.Box.MarkSent(Unit.Row, u.Seq);
                                c.Box.Rows.RemoveAt(0);
                                c.Dead++;
                                sameRowError = 0;
                                nextRow = now.AddMilliseconds(cfg.RowIntervalMs);
                            }
                            else
                            {
                                int wait = Backoff[Math.Min(rowFails, Backoff.Length - 1)];
                                if (rowFails++ < 3 || rowFails % 30 == 0) Log.Write("List row not accepted: " + error + " - trying again in " + wait + " s");
                                nextRow = now.AddSeconds(wait);
                            }
                        }
                    }

                    if ((now - lastReport).TotalMinutes >= 30)
                    {
                        Log.Write("Status: sent " + c.IotMessages + " IoT message(s), " + c.RowsSent + " row(s), set aside " + c.Dead +
                                  "; waiting " + c.Box.Iot.Count + " IoT entr(ies), " + c.Box.Rows.Count + " row(s); prepared up to " + Times.Local(c.W));
                        lastReport = now;
                        c.Box.CompactIfLarge();
                    }
                }
            }
            finally
            {
                try { SaveState(c); } catch (Exception) { }
                hub.Close();
            }
        }

        static void ScanCatalog(Ctx c, WaitHandle stop, bool withSeed)
        {
            DateTime min = c.Start.AddDays(-60);
            c.Catalog.Scan(c.Cfg.OrderXmlDirs, min, stop);
            c.Catalog.LoadCollectorCache(Path.Combine(c.Cfg.CollectorDataDir, "lots.json"));
            if (withSeed && c.Cfg.OrderXmlSeedDirs.Length > 0) c.Catalog.Scan(c.Cfg.OrderXmlSeedDirs, min, stop);
            c.LastCatalogScan = DateTime.Now;
        }

        static void SaveState(Ctx c)
        {
            Io.WriteAtomic(c.Cfg.StateFile, "{\"start\":" + Json.Str(Times.Local(c.Start)) + ",\"w\":" + Json.Str(Times.Local(c.W)) +
                                            ",\"seq\":" + c.Gen.Seq.ToString(CultureInfo.InvariantCulture) + "}");
            c.LastStateSave = DateTime.Now;
        }

        /// <summary>Prepares at most one day of events. Returns true when there is more to catch up on.</summary>
        static bool Generate(Ctx c, DateTime now)
        {
            SenderConfig cfg = c.Cfg;
            DateTime limit = Floor(now.AddSeconds(-cfg.SettleSeconds), cfg.BucketSeconds);
            if (limit > cfg.HoldAfter) limit = cfg.HoldAfter;
            if (limit <= c.W) return false;
            if (c.Box.Pending > MaxPending) return false; // let the sending catch up first; nothing is lost

            DateTime day = c.W.Date;
            DateTime t = day.AddDays(1);
            if (t > limit) t = limit;

            // Read the day's file only when the collector changed it.
            string stamp = EventReader.Stamp(cfg.EventsDir, day);
            if (c.DayEvents == null || c.DayLoaded != day || c.DayStamp != stamp)
            {
                c.DayEvents = EventReader.Load(cfg.EventsDir, day.AddTicks(-1), day.AddDays(1));
                c.DayLoaded = day;
                c.DayStamp = stamp;
            }
            var evs = new List<Ev>();
            foreach (Ev e in c.DayEvents)
                if (e.Time > c.W && e.Time <= t) evs.Add(e);

            var units = new List<Unit>();
            c.Gen.Process(evs, t, units);
            if (units.Count > 0) c.Box.Append(units, t, c.Gen.Seq);
            c.W = t;
            if (units.Count > 0 || (now - c.LastStateSave).TotalMinutes >= 5) SaveState(c);
            return t < limit;
        }

        // ------------------------------------------------------------------ list rows (External API)

        const int RowOk = 0, RowRetry = 1, RowRejected = 2;

        /// <summary>
        /// Creates or updates one row (upsert by the key column, so repeating it is harmless).
        /// RowRetry = network, time-out, server or access problem: keep and try again.
        /// RowRejected = OptiCloud says this row itself is wrong.
        /// </summary>
        static int PostRow(SenderConfig cfg, string body, out string error)
        {
            error = null;
            int status = 0;
            string text = "";
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(cfg.ExternalBaseUrl + "/MasterData/ExternalCreateOrUpdateRow/" + cfg.PartsTableId);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Headers["Authorization"] = "Opti " + cfg.AccessCode;
                req.Timeout = 15000;
                req.ReadWriteTimeout = 15000;
                req.AllowAutoRedirect = false;
                byte[] bytes = Io.Utf8.GetBytes(body);
                req.ContentLength = bytes.Length;
                using (Stream s = req.GetRequestStream()) s.Write(bytes, 0, bytes.Length);
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    status = (int)resp.StatusCode;
                    using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8)) text = sr.ReadToEnd();
                }
            }
            catch (WebException wex)
            {
                var resp = wex.Response as HttpWebResponse;
                if (resp == null) { error = "network: " + wex.Message; return RowRetry; }
                status = (int)resp.StatusCode;
                try { using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8)) text = sr.ReadToEnd(); } catch (Exception) { }
                resp.Close();
            }
            catch (Exception ex)
            {
                error = "network: " + ex.Message;
                return RowRetry;
            }

            if (text.Length > 300) text = text.Substring(0, 300);
            if (status >= 200 && status < 300)
            {
                // HTTP 200 with a non-empty "errors" list is still a failure.
                try
                {
                    var d = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
                    object errs;
                    if (d != null && d.TryGetValue("errors", out errs) && errs is ICollection && ((ICollection)errs).Count > 0)
                    {
                        error = "refused: " + text;
                        return RowRejected;
                    }
                }
                catch (Exception) { }
                return RowOk;
            }
            error = "HTTP " + status + " " + text;
            if (status == 401 || status == 403 || status == 408 || status == 429 || status >= 500) return RowRetry;
            return RowRejected;
        }
    }
}
