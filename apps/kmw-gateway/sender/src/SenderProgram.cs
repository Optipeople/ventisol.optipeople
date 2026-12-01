using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Reflection;
using System.ServiceProcess;
using System.Threading;

[assembly: AssemblyTitle("Optipeople KMW Sender")]
[assembly: AssemblyDescription("Sends the KMW buffer line data of the Optipeople KMW collector to OptiCloud")]
[assembly: AssemblyVersion("1.0.0.0")]

namespace OptipeopleKmw.Sender
{
    static class Program
    {
        public const string ServiceName = "OptipeopleKmwSender";
        public const string MutexName = @"Global\OptipeopleKmwSender";

        /// <summary>
        /// OptipeopleKmwSender.exe --dry-run     prepare everything, write it to data\dryrun\, send nothing, exit
        /// OptipeopleKmwSender.exe               run in a console window until Ctrl+C
        /// OptipeopleKmwSender.exe --run-for=N   run for N seconds, then stop cleanly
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

            if (dry)
            {
                Log.Echo = true;
                try
                {
                    SenderLoop.LowPriority();
                    SenderConfig cfg = SenderConfig.Load();
                    DryRun.Result r = DryRun.Run(cfg, DateTimeOffset.Now);
                    DryRun.Write(cfg, r, Console.Out);
                    return 0;
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("Dry run failed: " + ex);
                    return 1;
                }
            }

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
            ServiceName = Program.ServiceName;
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
        public static void LowPriority()
        {
            try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.Idle; } catch (Exception) { }
            try { Thread.CurrentThread.Priority = ThreadPriority.Lowest; } catch (Exception) { }
        }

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
                single = new Mutex(true, Program.MutexName, out created);
                if (!created) { Log.Write("Another KMW sender is already running - exiting."); return 2; }
            }
            catch (Exception)
            {
                Log.Write("Another KMW sender is already running (different account) - exiting.");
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
                    Log.Write("KMW sender started but NOT sending: " + (missing.Length > 0 ? "missing setting(s) " + missing : "SendEnabled is false") + ".");
                    stop.WaitOne();
                    return 0;
                }

                using (var hub = new IotHubClient(cfg.HubHost, cfg.DeviceId, cfg.DeviceKey))
                {
                    var engine = new SenderEngine(cfg, hub, new HttpRowPoster(cfg.ExternalBaseUrl, cfg.AccessCode), new HttpServerClock(cfg.ExternalBaseUrl));
                    // Files held by antivirus/backup for a moment: try again with back-off. An unusable state.json or
                    // sent.json (CorruptStateException) is fatal: never start over from the first event silently.
                    for (int tries = 0; ; tries++)
                    {
                        try { engine.Open(); break; }
                        catch (CorruptStateException) { throw; }
                        catch (Exception ex)
                        {
                            int wait = SenderEngine.DiskBackoff[Math.Min(tries, SenderEngine.DiskBackoff.Length - 1)];
                            Log.Write("Loading the saved state failed: " + ex.Message + " - trying again in " + wait + " s");
                            if (stop.WaitOne(wait * 1000)) { Log.Write("KMW sender stopped."); return 0; }
                        }
                    }
                    Log.Write("KMW sender started (" + (Environment.UserInteractive ? "console" : "service") + "), device " + cfg.DeviceId +
                              ", collector data " + cfg.CollectorDataDir + ", state folder " + cfg.StateDir +
                              (cfg.HoldAfter != DateTime.MaxValue ? ", holding after " + Times.Local(cfg.HoldAfter) : "") +
                              "; continuing after event seq " + engine.Tail.LastSeq + ", waiting " + engine.Box.Iot.Count +
                              " IoT entr(ies), " + engine.Box.Rows.Count + " row(s)");
                    DateTime lastReport = DateTime.UtcNow;
                    try
                    {
                        int wait = 0;
                        while (!stop.WaitOne(wait))
                        {
                            wait = engine.Step(DateTimeOffset.Now);
                            if ((DateTime.UtcNow - lastReport).TotalMinutes >= 30)
                            {
                                Log.Write("Status: " + engine.Status());
                                lastReport = DateTime.UtcNow;
                                engine.Box.CompactIfLarge();
                            }
                        }
                    }
                    finally
                    {
                        engine.SaveQuietly();
                    }
                }
                Log.Write("KMW sender stopped.");
                return 0;
            }
            catch (Exception ex)
            {
                Log.Write("Fatal: " + ex);
                return 1;
            }
            finally
            {
                if (single != null)
                {
                    try { single.ReleaseMutex(); } catch (Exception) { }
                    single.Dispose();
                }
            }
        }
    }

    /// <summary>--dry-run: everything from the first event (or BackfillFrom) to now, into data\dryrun\. Sends nothing, touches no state.</summary>
    static class DryRun
    {
        public sealed class Result
        {
            public List<Unit> Iot = new List<Unit>();
            public List<Unit> Rows = new List<Unit>();
            public List<string> Messages = new List<string>();
            public int Events, BadLines, PartsOnLine, UnknownScans;
            public DateTimeOffset First = DateTimeOffset.MinValue, Last = DateTimeOffset.MinValue, Limit;
            public Generator Gen;
        }

        public static Result Run(SenderConfig cfg, DateTimeOffset now)
        {
            var r = new Result();
            Generator g = SenderEngine.NewGenerator(cfg);
            // The PC clock offset last measured by the running sender (read only); the dry run itself does not go online.
            try
            {
                if (File.Exists(cfg.StateFile))
                    g.PcOffsetSec = StateStore.ReadOffset(new System.Web.Script.Serialization.JavaScriptSerializer { MaxJsonLength = int.MaxValue }
                        .Deserialize<Dictionary<string, object>>(File.ReadAllText(cfg.StateFile, Io.Utf8)));
            }
            catch (Exception) { }
            Dictionary<string, Dictionary<string, object>> collectorParts = SenderEngine.ReadCollectorParts(cfg.PartsFile);
            g.Lookup = delegate(string scan)
            {
                Dictionary<string, object> d;
                return collectorParts.TryGetValue(scan, out d) ? d : null;
            };
            var tail = new EventTail(cfg.EventsDir);
            DateTimeOffset hold = cfg.HoldAfter == DateTime.MaxValue ? DateTimeOffset.MaxValue : Times.FromLocal(cfg.HoldAfter);
            var units = new List<Unit>();
            while (true)
            {
                bool more;
                List<KEvent> evs = tail.ReadNew(cfg.ReadBatch, hold, out more);
                foreach (KEvent e in evs)
                {
                    if (r.First == DateTimeOffset.MinValue) r.First = e.T;
                    r.Last = e.T;
                    g.Apply(e, units);
                }
                r.Events += evs.Count;
                if (!more) break;
                g.EndGroup(units);
            }
            DateTimeOffset limit = now.AddSeconds(-cfg.SettleSeconds);
            if (limit > hold) limit = hold;
            r.Limit = limit;
            g.Tick(limit, now, units);

            foreach (Unit u in units) { if (u.Ch == Unit.Iot) r.Iot.Add(u); else r.Rows.Add(u); }
            int at = 0;
            while (at < r.Iot.Count)
            {
                var view = r.Iot.GetRange(at, r.Iot.Count - at);
                int n = Envelope.GroupSize(view, cfg.MaxEntriesPerMessage);
                r.Messages.Add(Envelope.Build(Name(cfg.DeviceId), view, n, view[n - 1].TimeUtc));
                at += n;
            }
            r.BadLines = tail.BadLines;
            r.PartsOnLine = g.Parts.Count;
            r.UnknownScans = g.UnknownScans;
            r.Gen = g;
            return r;
        }

        static string Name(string deviceId) { return string.IsNullOrEmpty(deviceId) ? "(device not set)" : deviceId; }

        public static void Write(SenderConfig cfg, Result r, TextWriter con)
        {
            string dir = cfg.DryRunDir;
            Directory.CreateDirectory(dir);
            using (var wr = new StreamWriter(Path.Combine(dir, "preview-iot.jsonl"), false, Io.Utf8))
                foreach (string m in r.Messages) { wr.Write(m); wr.Write('\n'); }
            int partsRows = 0, bufferRows = 0;
            using (var wr = new StreamWriter(Path.Combine(dir, "preview-rows.jsonl"), false, Io.Utf8))
                foreach (Unit u in r.Rows)
                {
                    bool buf = u.Table == Unit.BufferTable;
                    if (buf) bufferRows++; else partsRows++;
                    wr.Write("{\"list\":" + Json.Str(buf ? "VentisolKmwBuffer" : "VentisolKmwParts") + ",\"key\":" + Json.Str(u.Key) + ",\"body\":" + u.Body + "}\n");
                }

            var counters = new SortedDictionary<string, long>(StringComparer.Ordinal);
            int states = 0;
            foreach (Unit u in r.Iot)
            {
                if (u.Type == Unit.State) { states++; continue; }
                long v;
                counters.TryGetValue(u.Name, out v);
                counters[u.Name] = v + long.Parse(u.Value, CultureInfo.InvariantCulture);
            }
            con.WriteLine("DRY RUN - nothing was sent. Events " + r.Events + (r.Events > 0 ? " (" + Times.Full(r.First) + " .. " + Times.Full(r.Last) + ")" : "") +
                          ", prepared up to " + Times.Full(r.Limit) + (r.BadLines > 0 ? ", unreadable lines " + r.BadLines : ""));
            con.WriteLine("IoT entries: " + r.Iot.Count + " (state changes " + states + ")  -> " + r.Messages.Count + " message(s), about " +
                          (r.Messages.Count * (cfg.IotIntervalMs / 1000.0) / 60.0).ToString("0", CultureInfo.InvariantCulture) + " min at one per " + cfg.IotIntervalMs + " ms");
            foreach (KeyValuePair<string, long> kv in counters) con.WriteLine("  counter " + kv.Key + " = " + kv.Value);
            con.WriteLine("Rows: VentisolKmwParts " + partsRows + " (refreshes " + r.Gen.Refreshes + "), VentisolKmwBuffer " + bufferRows +
                          "  -> about " + (r.Rows.Count * (cfg.RowIntervalMs / 1000.0) / 60.0).ToString("0", CultureInfo.InvariantCulture) + " min");
            if (r.Gen.Corr != 0) con.WriteLine("PC clock correction applied: " + r.Gen.Corr.ToString("0.0", CultureInfo.InvariantCulture) + " s (from state.json)");
            con.WriteLine("Parts on the line now: " + r.PartsOnLine + (r.UnknownScans > 0 ? "; parts seen only by a move/gone (history unknown): " + r.UnknownScans : ""));
            con.WriteLine("Written: " + Path.Combine(dir, "preview-iot.jsonl") + " and preview-rows.jsonl");
        }
    }
}
