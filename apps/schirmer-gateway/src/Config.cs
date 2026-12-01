using System;
using System.Collections.Generic;
using System.Configuration;
using System.Globalization;
using System.IO;

namespace OptipeopleCollector
{
    /// <summary>Settings, read from OptipeopleCollector.exe.config (appSettings). Every value has a default.</summary>
    sealed class Config
    {
        const string Server = @"C:\OrdnerTC\Server";
        const string Projekt = @"C:\OrdnerTC\Schirmer\SE-0001-0807-2645-Ventisol\Projekt";

        public string MachineId = "SE-0001-0807-2645";
        public string DataDir;

        public string BabFile = Server + @"\BABcomm-P_LoadProdData.fbProdManager-.dat";
        public string BabBakDir = Server + @"\BAB-P_LoadProdData.fbProdManager-bak";
        public string PrintFile = Server + @"\PrintServerComm-Call_Printing.fbPrinting1-.dat";
        public string PrintBakDir = Server + @"\PrintServer-Call_Printing.fbPrinting1-bak";
        public string XmlLogFile = Server + @"\ServerXML.dat";
        public string XmlLogBakDir = Server + @"\ServerXML-bak";

        public string EventLogName = "Application";
        public string EventProvider = "projNetSchirmer";
        public string EvtxDir = Projekt + @"\OldLogfiles";

        public string[] OrderXmlDirs = new string[] { Server + @"\prog.bak", Projekt + @"\Prod" };
        /// <summary>Extra places to look for order files (checked at start and once an hour); skipped when not reachable.</summary>
        public string[] OrderXmlSeedDirs = new string[0];

        public int PollSeconds = 15;
        public int IdleLimitMinutes = 10;
        public int RetentionDays = 31;

        public string EventsDir { get { return Path.Combine(DataDir, "events"); } }
        public string DailyDir { get { return Path.Combine(DataDir, "daily"); } }
        public string TotalsFile { get { return Path.Combine(DataDir, "totals.json"); } }
        public string StateFile { get { return Path.Combine(DataDir, "state.json"); } }
        public string LotsFile { get { return Path.Combine(DataDir, "lots.json"); } }
        public string LogFile { get { return Path.Combine(DataDir, "collector.log"); } }

        public static Config Load()
        {
            var c = new Config();
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            c.DataDir = Path.Combine(exeDir, "data");

            c.MachineId = Get("MachineId", c.MachineId);
            c.DataDir = Path.GetFullPath(Get("DataDir", c.DataDir));
            c.BabFile = Get("BabFile", c.BabFile);
            c.BabBakDir = Get("BabBakDir", c.BabBakDir);
            c.PrintFile = Get("PrintFile", c.PrintFile);
            c.PrintBakDir = Get("PrintBakDir", c.PrintBakDir);
            c.XmlLogFile = Get("XmlLogFile", c.XmlLogFile);
            c.XmlLogBakDir = Get("XmlLogBakDir", c.XmlLogBakDir);
            c.EventLogName = Get("EventLogName", c.EventLogName);
            c.EventProvider = Get("EventProvider", c.EventProvider);
            c.EvtxDir = Get("EvtxDir", c.EvtxDir);
            c.PollSeconds = Clamp(GetInt("PollSeconds", c.PollSeconds), 5, 3600);
            c.IdleLimitMinutes = Clamp(GetInt("IdleLimitMinutes", c.IdleLimitMinutes), 1, 240);
            c.RetentionDays = Clamp(GetInt("RetentionDays", c.RetentionDays), 1, 366);

            c.OrderXmlDirs = GetList("OrderXmlDirs", c.OrderXmlDirs);
            c.OrderXmlSeedDirs = GetList("OrderXmlSeedDirs", c.OrderXmlSeedDirs);

            c.GuardDataDir();
            return c;
        }

        /// <summary>
        /// This program writes and prunes files in DataDir. Refuse to start if DataDir points anywhere
        /// near production or system folders, so a typo in the config can never touch them.
        /// </summary>
        void GuardDataDir()
        {
            string full = DataDir.TrimEnd('\\') + "\\";
            string[] forbidden =
            {
                @"C:\OrdnerTC\", @"C:\TwinCAT\", @"C:\Windows\", @"C:\Program Files\", @"C:\Program Files (x86)\",
                @"C:\ProgramData\", @"D:\", @"V:\"
            };
            foreach (string f in forbidden)
                if (full.StartsWith(f, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("DataDir must not be inside " + f + " (got " + DataDir + ")");
            if (full.StartsWith(@"\\", StringComparison.Ordinal))
                throw new InvalidOperationException("DataDir must be a local folder (got " + DataDir + ")");
            if (Path.GetPathRoot(full).Equals(full, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("DataDir must not be a drive root (got " + DataDir + ")");
        }

        static string Get(string key, string dflt)
        {
            string v = ConfigurationManager.AppSettings[key];
            return string.IsNullOrWhiteSpace(v) ? dflt : v.Trim();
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

        static int Clamp(int v, int min, int max)
        {
            return v < min ? min : (v > max ? max : v);
        }
    }
}
