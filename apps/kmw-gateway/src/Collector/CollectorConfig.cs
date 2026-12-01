using System;
using System.Configuration;
using System.Globalization;
using System.IO;

namespace OptipeopleKmw
{
    /// <summary>Settings, read from OptipeopleKmwCollector.exe.config (appSettings). Every value has a default.</summary>
    sealed class CollectorConfig
    {
        /// <summary>The PLC's OPC UA endpoint. Read only; security None, anonymous.</summary>
        public string EndpointUrl = "opc.tcp://127.0.0.1:4840";
        public string DataDir;
        /// <summary>Transport slots (31), state, counters, fill: every PollMs.</summary>
        public int PollMs = 1000;
        /// <summary>The 235 buffer slots: every BufferPollMs (reading all 266 slots takes ~0.94 s on the PLC).</summary>
        public int BufferPollMs = 5000;
        /// <summary>Complete-elements list and PLC clock are read this often.</summary>
        public int ListSeconds = 60;
        public int ConnectTimeoutMs = 10000;
        public int BatchSize = 100;
        /// <summary>part_gone after this many consecutive buffer polls (polls that read every slot) without the part.</summary>
        public int GoneAfterPolls = 3;
        public int FillMinSeconds = 60;
        public int RetentionDays = 31;

        public string EventsDir { get { return Path.Combine(DataDir, "events"); } }
        public string PartsFile { get { return Path.Combine(DataDir, "parts.json"); } }
        public string StateFile { get { return Path.Combine(DataDir, "state.json"); } }
        public string LogFile { get { return Path.Combine(DataDir, "collector.log"); } }

        public static CollectorConfig Load()
        {
            var c = new CollectorConfig();
            c.DataDir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "data");
            c.EndpointUrl = Get("EndpointUrl", c.EndpointUrl);
            c.DataDir = Path.GetFullPath(Get("DataDir", c.DataDir));
            c.PollMs = Clamp(GetInt("PollMs", c.PollMs), 250, 60000);
            c.BufferPollMs = Clamp(GetInt("BufferPollMs", c.BufferPollMs), c.PollMs, 600000);
            c.ListSeconds = Clamp(GetInt("ListSeconds", c.ListSeconds), 5, 3600);
            c.ConnectTimeoutMs = Clamp(GetInt("ConnectTimeoutMs", c.ConnectTimeoutMs), 1000, 60000);
            c.BatchSize = Clamp(GetInt("BatchSize", c.BatchSize), 1, 100);
            c.GoneAfterPolls = Clamp(GetInt("GoneAfterPolls", c.GoneAfterPolls), 1, 3600);
            c.FillMinSeconds = Clamp(GetInt("FillMinSeconds", c.FillMinSeconds), 0, 3600);
            c.RetentionDays = Clamp(GetInt("RetentionDays", c.RetentionDays), 1, 366);
            if (!c.EndpointUrl.StartsWith("opc.tcp://", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("EndpointUrl must start with opc.tcp:// (got " + c.EndpointUrl + ")");
            GuardDataDir(c.DataDir);
            return c;
        }

        /// <summary>
        /// The collector writes and prunes files in DataDir. Refuse to start if DataDir points at system or Siemens
        /// folders, a drive root or a network share, so a typo in the config can never touch them.
        /// </summary>
        public static void GuardDataDir(string dataDir)
        {
            string full = dataDir.TrimEnd('\\') + "\\";
            string[] forbidden =
            {
                @"C:\Windows\", @"C:\Program Files\", @"C:\Program Files (x86)\", @"C:\ProgramData\",
                @"C:\Siemens\", @"C:\OrdnerTC\"
            };
            foreach (string f in forbidden)
                if (full.StartsWith(f, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("DataDir must not be inside " + f + " (got " + dataDir + ")");
            if (full.StartsWith(@"\\", StringComparison.Ordinal))
                throw new InvalidOperationException("DataDir must be a local folder (got " + dataDir + ")");
            if (Path.GetPathRoot(full).Equals(full, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("DataDir must not be a drive root (got " + dataDir + ")");
        }

        static string Get(string key, string dflt)
        {
            string v = ConfigurationManager.AppSettings[key];
            return string.IsNullOrWhiteSpace(v) ? dflt : v.Trim();
        }

        static int GetInt(string key, int dflt)
        {
            int n;
            string v = ConfigurationManager.AppSettings[key];
            if (v != null && int.TryParse(v.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out n)) return n;
            return dflt;
        }

        static int Clamp(int v, int min, int max)
        {
            return v < min ? min : (v > max ? max : v);
        }
    }
}
