using System;
using System.Collections.Generic;
using System.Configuration;
using System.Globalization;
using System.IO;

namespace OptipeopleCollector.Sender
{
    /// <summary>Settings, read from OptipeopleSender.exe.config (appSettings).</summary>
    sealed class SenderConfig
    {
        const string Server = @"C:\OrdnerTC\Server";
        const string Projekt = @"C:\OrdnerTC\Schirmer\SE-0001-0807-2645-Ventisol\Projekt";

        /// <summary>The collector's data folder. Only ever read.</summary>
        public string CollectorDataDir;
        /// <summary>The sender's own folder (outbox, state, log). The only place it writes.</summary>
        public string StateDir;

        public string HubHost = "", DeviceId = "", DeviceKey = "";
        public string MachineId = "";
        public string ExternalBaseUrl = "https://dataexport.optipeople.dk/api";
        public string AccessCode = "";
        public string PartsTableId = "";

        /// <summary>Counter that gets one unit per labelled part; empty = not sent.</summary>
        public string CounterParts = "Snit";
        /// <summary>Counter that gets one unit per bar (Stav) the first time the PLC requests it; empty = not sent.</summary>
        public string CounterBars = "lot";

        public int IdleLimitMinutes = 10;
        /// <summary>Counts are summed per slot of this many seconds. Each slot gives at most one entry per counter.</summary>
        public int BucketSeconds = 5;
        /// <summary>
        /// Events are prepared only once they are this old. The collector reads the .dat logs every 15 s (PollSeconds),
        /// and an event that reaches its daily file after this point is never sent, so this must stay above the poll.
        /// </summary>
        public int SettleSeconds = 20;
        /// <summary>Pause between two IoT Hub messages. OptiCloud's general guidance is 5000; faster was approved by Optipeople on 2026-11-25.</summary>
        public int MinSendIntervalMs = 5000;
        public int MaxEntriesPerMessage = 100;
        public int RowIntervalMs = 1000;
        public int HeartbeatMinutes = 10;

        /// <summary>Events before this time are never sent. MinValue = from the oldest stored event.</summary>
        public DateTime BackfillFrom = DateTime.MinValue;
        /// <summary>Nothing after this time is prepared or sent (used to send one day first and check it). MaxValue = no hold.</summary>
        public DateTime HoldAfter = DateTime.MaxValue;
        /// <summary>Master switch. While false the program prepares and sends nothing.</summary>
        public bool SendEnabled;

        public string[] OrderXmlDirs = new string[] { Server + @"\prog.bak", Projekt + @"\Prod" };
        public string[] OrderXmlSeedDirs = new string[0];

        public string EventsDir { get { return Path.Combine(CollectorDataDir, "events"); } }
        public string OutboxFile { get { return Path.Combine(StateDir, "outbox.jsonl"); } }
        public string SentFile { get { return Path.Combine(StateDir, "sent.json"); } }
        public string StateFile { get { return Path.Combine(StateDir, "state.json"); } }
        public string DeadFile { get { return Path.Combine(StateDir, "dead.jsonl"); } }
        public string LogFile { get { return Path.Combine(StateDir, "sender.log"); } }

        public static SenderConfig Load()
        {
            var c = new SenderConfig();
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            c.CollectorDataDir = Path.GetFullPath(Get("CollectorDataDir", Path.Combine(exeDir, @"..\..\data")));
            c.StateDir = Path.GetFullPath(Get("StateDir", Path.Combine(exeDir, @"..\data")));

            foreach (string part in Get("DeviceConnectionString", "").Split(';'))
            {
                int i = part.IndexOf('=');
                if (i <= 0) continue;
                string k = part.Substring(0, i).Trim(), v = part.Substring(i + 1).Trim();
                if (k.Equals("HostName", StringComparison.OrdinalIgnoreCase)) c.HubHost = v;
                else if (k.Equals("DeviceId", StringComparison.OrdinalIgnoreCase)) c.DeviceId = v;
                else if (k.Equals("SharedAccessKey", StringComparison.OrdinalIgnoreCase)) c.DeviceKey = v;
            }

            c.MachineId = Get("MachineId", c.MachineId);
            c.ExternalBaseUrl = Get("ExternalBaseUrl", c.ExternalBaseUrl).TrimEnd('/');
            c.AccessCode = Get("ExternalAccessCode", c.AccessCode);
            c.PartsTableId = Get("PartsTableId", c.PartsTableId);
            c.CounterParts = GetRaw("CounterParts", c.CounterParts);
            c.CounterBars = GetRaw("CounterBars", c.CounterBars);

            c.IdleLimitMinutes = Clamp(GetInt("IdleLimitMinutes", c.IdleLimitMinutes), 1, 240);
            c.BucketSeconds = Clamp(GetInt("BucketSeconds", c.BucketSeconds), 5, 600);
            c.SettleSeconds = Clamp(GetInt("SettleSeconds", c.SettleSeconds), 20, 3600);
            c.MinSendIntervalMs = Clamp(GetInt("MinSendIntervalMs", c.MinSendIntervalMs), 250, 600000);
            c.MaxEntriesPerMessage = Clamp(GetInt("MaxEntriesPerMessage", c.MaxEntriesPerMessage), 1, 500);
            c.RowIntervalMs = Clamp(GetInt("RowIntervalMs", c.RowIntervalMs), 0, 60000);
            c.HeartbeatMinutes = Clamp(GetInt("HeartbeatMinutes", c.HeartbeatMinutes), 1, 60);

            c.BackfillFrom = GetTime("BackfillFrom", c.BackfillFrom);
            c.HoldAfter = GetTime("HoldAfter", c.HoldAfter);
            c.SendEnabled = Get("SendEnabled", "false").Equals("true", StringComparison.OrdinalIgnoreCase);

            c.OrderXmlDirs = GetList("OrderXmlDirs", c.OrderXmlDirs);
            c.OrderXmlSeedDirs = GetList("OrderXmlSeedDirs", c.OrderXmlSeedDirs);

            c.GuardStateDir();
            return c;
        }

        /// <summary>The sender writes only in StateDir; refuse to start if that points near production or system folders.</summary>
        void GuardStateDir()
        {
            string full = StateDir.TrimEnd('\\') + "\\";
            string[] forbidden =
            {
                @"C:\OrdnerTC\", @"C:\TwinCAT\", @"C:\Windows\", @"C:\Program Files\", @"C:\Program Files (x86)\",
                @"C:\ProgramData\", @"D:\", @"V:\"
            };
            foreach (string f in forbidden)
                if (full.StartsWith(f, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("StateDir must not be inside " + f + " (got " + StateDir + ")");
            if (full.StartsWith(@"\\", StringComparison.Ordinal))
                throw new InvalidOperationException("StateDir must be a local folder (got " + StateDir + ")");
            if (Path.GetPathRoot(full).Equals(full, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("StateDir must not be a drive root (got " + StateDir + ")");
            if (full.Equals(CollectorDataDir.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("StateDir must not be the collector's data folder");
        }

        /// <summary>What must be filled in before anything can be sent; empty = complete.</summary>
        public string Missing()
        {
            var m = new List<string>();
            if (HubHost.Length == 0 || DeviceId.Length == 0 || DeviceKey.Length == 0) m.Add("DeviceConnectionString");
            if (AccessCode.Length == 0) m.Add("ExternalAccessCode");
            if (PartsTableId.Length == 0) m.Add("PartsTableId");
            if (MachineId.Length == 0) m.Add("MachineId");
            return string.Join(", ", m.ToArray());
        }

        static string Get(string key, string dflt)
        {
            string v = ConfigurationManager.AppSettings[key];
            return string.IsNullOrWhiteSpace(v) ? dflt : v.Trim();
        }

        /// <summary>Like Get, but an explicitly empty value stays empty (used to switch a counter off).</summary>
        static string GetRaw(string key, string dflt)
        {
            string v = ConfigurationManager.AppSettings[key];
            return v == null ? dflt : v.Trim();
        }

        static string[] GetList(string key, string[] dflt)
        {
            string v = ConfigurationManager.AppSettings[key];
            if (string.IsNullOrWhiteSpace(v)) return dflt;
            var list = new List<string>();
            foreach (string d in v.Split(';'))
                if (d.Trim().Length > 0) list.Add(d.Trim());
            return list.ToArray();
        }

        static int GetInt(string key, int dflt)
        {
            int n;
            string v = ConfigurationManager.AppSettings[key];
            if (v != null && int.TryParse(v.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out n)) return n;
            return dflt;
        }

        /// <summary>Local machine time, e.g. 2026-10-26 or 2026-10-27T00:00:00.</summary>
        static DateTime GetTime(string key, DateTime dflt)
        {
            DateTime t;
            string v = ConfigurationManager.AppSettings[key];
            if (!string.IsNullOrWhiteSpace(v) &&
                DateTime.TryParse(v.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.None, out t))
                return DateTime.SpecifyKind(t, DateTimeKind.Unspecified);
            return dflt;
        }

        static int Clamp(int v, int min, int max)
        {
            return v < min ? min : (v > max ? max : v);
        }
    }
}
