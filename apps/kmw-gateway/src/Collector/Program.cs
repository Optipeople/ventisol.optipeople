using System;
using System.Reflection;
using System.ServiceProcess;
using System.Threading;

[assembly: AssemblyTitle("Optipeople KMW Collector")]
[assembly: AssemblyDescription("Read-only collector of buffer line data from the KMW S7-1500 over OPC UA")]
[assembly: AssemblyVersion("1.0.0.0")]

namespace OptipeopleKmw
{
    static class Program
    {
        /// <summary>
        /// OptipeopleKmwCollector.exe              run in a console window until Ctrl+C (when started by a person)
        /// OptipeopleKmwCollector.exe --once       connect, poll once, write events, exit (exit code 3 = no connection)
        /// OptipeopleKmwCollector.exe --run-for=N  run the normal loop for N seconds, then stop cleanly (for testing)
        /// (started by the Windows service manager it runs as the service OptipeopleKmwCollector)
        /// </summary>
        static int Main(string[] args)
        {
            bool once = false;
            int runFor = 0;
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
                string mode = once ? "once" : runFor > 0 ? "run-for " + runFor + " s" : "console";
                int rc = CollectorHost.Run(stop, once, mode, UaReaderFactory.Connect);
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
            ServiceName = "OptipeopleKmwCollector";
            CanStop = true;
            CanShutdown = true;
            CanPauseAndContinue = false;
            AutoLog = false;
        }

        protected override void OnStart(string[] args)
        {
            _worker = new Thread(delegate()
            {
                int rc;
                try { rc = CollectorHost.Run(_stop, false, "service", UaReaderFactory.Connect); }
                catch (Exception ex) { rc = 1; CollectorHost.StartError = "Fatal: " + ex.Message; Log.Write("Fatal: " + ex); }
                // If the work ended by itself (bad config, another collector running, first write failed, fatal
                // error), the service must not stay "Running" while doing nothing: log why and stop with an error.
                if (!_stop.WaitOne(0))
                {
                    string why = "Collector ended by itself (exit code " + rc + ")" +
                                 (CollectorHost.StartError != null ? ": " + CollectorHost.StartError : "; see collector.log") +
                                 " - stopping the service.";
                    Log.Write(why);
                    // The log file may not be known (config failed): the Windows Application log as well.
                    try { EventLog.WriteEntry(why, System.Diagnostics.EventLogEntryType.Error); } catch (Exception) { }
                    ExitCode = rc == 0 ? 1 : rc;
                    try { Stop(); } catch (Exception) { }
                }
            });
            _worker.IsBackground = true;
            _worker.Name = "collector";
            _worker.Start();
        }

        protected override void OnStop()
        {
            _stop.Set();
            if (_worker != null && _worker != Thread.CurrentThread) _worker.Join(8000);
        }

        protected override void OnShutdown()
        {
            OnStop();
        }
    }

    /// <summary>The production reader: the read-only OPC UA client in src/Ua.</summary>
    static class UaReaderFactory
    {
        public static INodeReader Connect(string endpointUrl, int timeoutMs)
        {
            var c = new OptipeopleKmw.Ua.UaClient();
            try
            {
                c.Connect(endpointUrl, timeoutMs);
                return c;
            }
            catch
            {
                c.Dispose();
                throw;
            }
        }
    }
}
