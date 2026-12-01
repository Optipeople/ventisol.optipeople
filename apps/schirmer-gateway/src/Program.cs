using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.ServiceProcess;
using System.Threading;

[assembly: AssemblyTitle("Optipeople Collector")]
[assembly: AssemblyDescription("Read-only collector of order start/stop data from the Schirmer BAZ logs")]
[assembly: AssemblyVersion("1.0.0.0")]

namespace OptipeopleCollector
{
    static class Program
    {
        /// <summary>
        /// OptipeopleCollector.exe            run in a console window until Ctrl+C (when started by a person)
        /// OptipeopleCollector.exe --once     back-fill / catch up once, then exit
        /// (started by the Windows service manager it runs as a service)
        /// </summary>
        static int Main(string[] args)
        {
            bool once = false;
            int runFor = 0; // --run-for=N : run the normal loop for N seconds, then stop cleanly (for testing)
            foreach (string a in args)
            {
                if (string.Equals(a, "--once", StringComparison.OrdinalIgnoreCase)) once = true;
                if (a.StartsWith("--run-for=", StringComparison.OrdinalIgnoreCase)) int.TryParse(a.Substring(10), out runFor);
            }

            if (Environment.UserInteractive || once || runFor > 0)
            {
                var stop = new ManualResetEvent(false);
                Console.CancelKeyPress += delegate(object s, ConsoleCancelEventArgs e) { e.Cancel = true; stop.Set(); };
                Timer timer = null;
                if (runFor > 0) timer = new Timer(delegate { stop.Set(); }, null, runFor * 1000, Timeout.Infinite);
                Log.Echo = true;
                int rc = Collector.Run(stop, once);
                if (timer != null) timer.Dispose();
                return rc;
            }

            ServiceBase.Run(new CollectorService());
            return 0;
        }
    }

    sealed class CollectorService : ServiceBase
    {
        readonly ManualResetEvent _stop = new ManualResetEvent(false);
        Thread _worker;

        public CollectorService()
        {
            ServiceName = "OptipeopleCollector";
            CanStop = true;
            CanShutdown = true;
            CanPauseAndContinue = false;
            AutoLog = false;
        }

        protected override void OnStart(string[] args)
        {
            _worker = new Thread(delegate() { Collector.Run(_stop, false); });
            _worker.IsBackground = true;
            _worker.Name = "collector";
            _worker.Start();
        }

        protected override void OnStop()
        {
            _stop.Set();
            if (_worker != null) _worker.Join(8000);
        }

        protected override void OnShutdown()
        {
            OnStop();
        }
    }

    static class Collector
    {
        public static int Run(WaitHandle stop, bool once)
        {
            Config cfg;
            try
            {
                cfg = Config.Load();
                Directory.CreateDirectory(cfg.DataDir);
                Directory.CreateDirectory(cfg.EventsDir);
                Directory.CreateDirectory(cfg.DailyDir);
                Log.Init(cfg.LogFile);
            }
            catch (Exception ex)
            {
                try { Console.Error.WriteLine("Cannot start: " + ex.Message); } catch (Exception) { }
                return 1;
            }

            // Only one collector may write to the data folder.
            Mutex single = null;
            try
            {
                bool created;
                single = new Mutex(true, @"Global\OptipeopleCollector", out created);
                if (!created)
                {
                    Log.Write("Another collector is already running - exiting.");
                    return 2;
                }
            }
            catch (Exception)
            {
                Log.Write("Another collector is already running (different account) - exiting.");
                return 2;
            }

            try
            {
                // Lowest scheduling priority: the PLC and the Schirmer programs always go first.
                try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.Idle; } catch (Exception) { }
                try { Thread.CurrentThread.Priority = ThreadPriority.Lowest; } catch (Exception) { }

                Log.Write("Collector started (" + (once ? "once" : Environment.UserInteractive ? "console" : "service") +
                          "), data folder " + cfg.DataDir + ", window " + cfg.RetentionDays + " days, poll " + cfg.PollSeconds + " s");
                Loop(cfg, stop, once);
                Process me = Process.GetCurrentProcess();
                Log.Write("Collector stopped. CPU used " + me.TotalProcessorTime.TotalSeconds.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) +
                          " s, peak memory " + (me.PeakWorkingSet64 / (1024 * 1024)) + " MB");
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

        static void Loop(Config cfg, WaitHandle stop, bool once)
        {
            var bab = new DatTail("bab", cfg.BabFile, cfg.BabBakDir);
            var print = new DatTail("print", cfg.PrintFile, cfg.PrintBakDir);
            var xml = new DatTail("xml", cfg.XmlLogFile, cfg.XmlLogBakDir);
            var tails = new DatTail[] { bab, print, xml };
            var evt = new EventLogSource(cfg);
            var lots = new LotMap();
            var store = new Store(cfg);

            DateTime windowStart = DateTime.Today.AddDays(-cfg.RetentionDays);
            State.Load(cfg.StateFile, tails, evt);
            store.Load(windowStart);
            Log.Write("Loaded " + store.Count + " stored events from " + store.Days.Count + " day(s)");

            lots.LoadCache(cfg.LotsFile);

            DateTime lastLotScan = DateTime.MinValue, lastSeedScan = DateTime.MinValue, lastExportScan = DateTime.MinValue, lastPrune = DateTime.MinValue;
            bool first = true;
            int errors = 0;

            while (true)
            {
                try
                {
                    DateTime now = DateTime.Now;
                    windowStart = now.Date.AddDays(-cfg.RetentionDays);
                    var fresh = new List<Ev>();
                    bool lotsChanged = false;

                    // Order files are produced up to a few weeks before their lot runs.
                    DateTime minFileTime = windowStart.AddDays(-45);
                    if ((now - lastLotScan).TotalSeconds >= 60)
                    {
                        lotsChanged = lots.Scan(cfg.OrderXmlDirs, minFileTime, stop);
                        lastLotScan = now;
                    }
                    if (cfg.OrderXmlSeedDirs.Length > 0 && (now - lastSeedScan).TotalMinutes >= 60)
                    {
                        if (lots.Scan(cfg.OrderXmlSeedDirs, minFileTime, stop)) lotsChanged = true;
                        lastSeedScan = now;
                    }
                    if (lotsChanged || first)
                    {
                        lots.SaveCache(cfg.LotsFile, minFileTime.AddDays(-30));
                        int fixedCount = store.Reenrich(lots);
                        if (first || fixedCount > 0)
                            Log.Write("Order files: " + lots.Count + " lot(s) known" + (fixedCount > 0 ? ", order filled in on " + fixedCount + " stored label(s)" : ""));
                    }

                    Guarded("bar-request log", delegate { Parsers.Bab(bab.ReadNew(windowStart), fresh); });
                    Guarded("label-print log", delegate { Parsers.Print(print.ReadNew(windowStart), fresh); });
                    Guarded("job-load log", delegate { Parsers.XmlLog(xml.ReadNew(windowStart), fresh); });

                    if ((now - lastExportScan).TotalMinutes >= 10)
                    {
                        Guarded("event-log exports", delegate { evt.ReadExports(windowStart, fresh, stop); });
                        lastExportScan = now;
                    }
                    Guarded("live event log", delegate { evt.ReadLive(windowStart, fresh, stop); });

                    foreach (Ev e in fresh)
                    {
                        if (e.Type == T.PartLabelled)
                        {
                            LotInfo li = lots.Get(e.Lot);
                            PartInfo pi;
                            if (li != null && li.Parts.TryGetValue(e.Part, out pi) && !string.IsNullOrEmpty(pi.Order)) e.Order = pi.Order;
                        }
                        else if (e.Type == T.JobLoaded)
                        {
                            e.Lot = lots.LotForFile(e.File);
                        }
                    }

                    int added = store.Add(fresh, windowStart);
                    State.Save(cfg.StateFile, tails, evt);

                    if (now.Date != lastPrune)
                    {
                        store.Prune(windowStart);
                        lastPrune = now.Date;
                    }

                    if (added > 0 || lotsChanged || first)
                    {
                        Summary.WriteAll(cfg, store, lots);
                        if (first || added >= 50) Log.Write("Stored " + added + " new event(s); " + store.Count + " in window");
                    }
                    first = false;
                    errors = 0;
                }
                catch (Exception ex)
                {
                    // Never let one bad poll end the service; log sparingly and try again next round.
                    if (errors++ < 5 || errors % 240 == 0) Log.Write("Poll failed: " + ex);
                }

                if (once) break;
                if (stop.WaitOne(TimeSpan.FromSeconds(cfg.PollSeconds))) break;
            }
        }

        static readonly Dictionary<string, DateTime> LastComplaint = new Dictionary<string, DateTime>();

        /// <summary>Runs one source; a failure in one source (file briefly unavailable, log missing) does not affect the others.</summary>
        static void Guarded(string what, Action action)
        {
            try { action(); }
            catch (Exception ex)
            {
                DateTime last;
                if (LastComplaint.TryGetValue(what, out last) && (DateTime.Now - last).TotalMinutes < 60) return;
                LastComplaint[what] = DateTime.Now;
                Log.Write("Source '" + what + "' failed: " + ex.Message);
            }
        }
    }
}
