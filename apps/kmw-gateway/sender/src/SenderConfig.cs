using System;
using System.Collections.Generic;
using System.Configuration;
using System.Globalization;
using System.IO;

namespace OptipeopleKmw.Sender
{
    /// <summary>Settings, read from OptipeopleKmwSender.exe.config (appSettings). Tests fill the fields directly.</summary>
    sealed class SenderConfig
    {
        /// <summary>Lowest pause between two IoT Hub messages, whatever the config says (Schirmer lesson: faster loses data).</summary>
        public const int MinSendIntervalFloorMs = 5000;

        /// <summary>The collector's data folder. Only ever read.</summary>
        public string CollectorDataDir = "";
        /// <summary>The sender's own folder (outbox, state, log, dry run). The only place it writes.</summary>
        public string StateDir = "";

        public string HubHost = "", DeviceId = "", DeviceKey = "";
        public string MachineId = "";
        public string ExternalBaseUrl = "https://dataexport.optipeople.dk/api";
        public string AccessCode = "";
        /// <summary>OptiCloud list ids of VentisolKmwParts and VentisolKmwBuffer.</summary>
        public string PartsTableId = "", BufferTableId = "";

        /// <summary>Counter names in OptiCloud; empty = that counter is not sent.</summary>
        public string CounterIn = "Ind", CounterOut = "Ud", CounterElement = "Element", CounterSingle = "Einzel";
        /// <summary>The PLC total counters (collector `counter` events, name) whose increase is sent as Element / Einzel.</summary>
        public string ElementTotalName = "DB_HMI.Produktionsdaten.Stueckzahl_Vollstaendiges Element_Gesamt";
        public string SingleTotalName = "DB_HMI.Produktionsdaten.Stueckzahl_Einzelelement_Gesamt";
        /// <summary>A jump of a PLC total larger than this is taken as a reset/new baseline, not counted.</summary>
        public int MaxCounterDelta = 1000;
        /// <summary>PC clock vs OptiCloud server time (HTTP Date): measured hourly, logged as a warning above this many seconds.</summary>
        public int ClockWarnSeconds = 60;
        /// <summary>The measured PC clock offset is added to every time sent once it is larger than this (seconds).</summary>
        public int ClockCorrectMinSeconds = 5;

        /// <summary>State names (from `state` events) that mean "automatic" when true. Any one true = automatic.</summary>
        public string[] AutoStates = new string[] { "DB_Allgemein.Betriebsart_Anlage.Automatik.Status.Aktiv" };
        /// <summary>State names that mean "fault" when true. Any one true = Downtime. (DB_Status.*.Bereit is always false on this PLC: not used.)</summary>
        public string[] FaultStates = new string[]
        {
            "DB_Status.Gesamt.Stoerung", "DB_Status.Uebergabe.Stoerung", "DB_Status.Fahrwagen.Stoerung",
            "DB_Status.Puffer.Stoerung", "DB_Status.Ausgabe.Stoerung"
        };

        /// <summary>Funktionsnummer to part type. Unconfirmed guess from the survey; anything else is "Unknown".</summary>
        public Dictionary<string, string> PartTypes = ParseMap("100=Frame;801=Frame;200=Sash;802=Sash");

        public int BucketSeconds = 30;
        public int MinSendIntervalMs = 5000;
        public int MaxEntriesPerMessage = 100;
        public int RowIntervalMs = 1000;
        public int HeartbeatMinutes = 10;
        public int RefreshMinutes = 15;
        public int SnapshotMinutes = 5;
        /// <summary>When caught up, time-driven output (snapshots, refreshes, counter slots) runs this far behind the clock,
        /// so an event the collector is still writing lands before the snapshot it belongs to.</summary>
        public int SettleSeconds = 10;
        /// <summary>Events read per preparing step.</summary>
        public int ReadBatch = 5000;
        /// <summary>true = an unknown value is sent as null (clears it in OptiCloud); false = the column is left out of the row.</summary>
        public bool SendEmptyAsNull;

        /// <summary>Events before this local time update the part model but produce nothing. MinValue = everything.</summary>
        public DateTime BackfillFrom = DateTime.MinValue;
        /// <summary>No event after this local time is read, and nothing time-driven is prepared after it. MaxValue = no hold.</summary>
        public DateTime HoldAfter = DateTime.MaxValue;
        /// <summary>Master switch. While false the program prepares and sends nothing.</summary>
        public bool SendEnabled;

        public string EventsDir { get { return Path.Combine(CollectorDataDir, "events"); } }
        public string PartsFile { get { return Path.Combine(CollectorDataDir, "parts.json"); } }
        public string OutboxFile { get { return Path.Combine(StateDir, "outbox.jsonl"); } }
        public string SentFile { get { return Path.Combine(StateDir, "sent.json"); } }
        public string StateFile { get { return Path.Combine(StateDir, "state.json"); } }
        public string DeadFile { get { return Path.Combine(StateDir, "dead.jsonl"); } }
        public string LogFile { get { return Path.Combine(StateDir, "sender.log"); } }
        public string DryRunDir { get { return Path.Combine(StateDir, "dryrun"); } }

        /// <summary>The IoT pause actually used: the configured one, never below 5000 ms.</summary>
        public int IotIntervalMs { get { return Math.Max(MinSendIntervalFloorMs, MinSendIntervalMs); } }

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
            c.BufferTableId = Get("BufferTableId", c.BufferTableId);
            c.CounterIn = GetRaw("CounterIn", c.CounterIn);
            c.CounterOut = GetRaw("CounterOut", c.CounterOut);
            c.CounterElement = GetRaw("CounterElement", c.CounterElement);
            c.CounterSingle = GetRaw("CounterSingle", c.CounterSingle);
            c.ElementTotalName = Get("ElementTotalName", c.ElementTotalName);
            c.SingleTotalName = Get("SingleTotalName", c.SingleTotalName);
            c.MaxCounterDelta = Clamp(GetInt("MaxCounterDelta", c.MaxCounterDelta), 1, 1000000);
            c.ClockWarnSeconds = Clamp(GetInt("ClockWarnSeconds", c.ClockWarnSeconds), 1, 3600);
            c.ClockCorrectMinSeconds = Clamp(GetInt("ClockCorrectMinSeconds", c.ClockCorrectMinSeconds), 0, 3600);
            c.AutoStates = GetList("AutoStates", c.AutoStates);
            c.FaultStates = GetList("FaultStates", c.FaultStates);
            string map = ConfigurationManager.AppSettings["PartTypeMap"];
            if (!string.IsNullOrWhiteSpace(map)) c.PartTypes = ParseMap(map);

            c.BucketSeconds = Clamp(GetInt("BucketSeconds", c.BucketSeconds), 5, 600);
            c.MinSendIntervalMs = Clamp(GetInt("MinSendIntervalMs", c.MinSendIntervalMs), MinSendIntervalFloorMs, 600000);
            c.MaxEntriesPerMessage = Clamp(GetInt("MaxEntriesPerMessage", c.MaxEntriesPerMessage), 1, 500);
            c.RowIntervalMs = Clamp(GetInt("RowIntervalMs", c.RowIntervalMs), 200, 60000);
            c.HeartbeatMinutes = Clamp(GetInt("HeartbeatMinutes", c.HeartbeatMinutes), 1, 60);
            c.RefreshMinutes = Clamp(GetInt("RefreshMinutes", c.RefreshMinutes), 1, 1440);
            c.SnapshotMinutes = Clamp(GetInt("SnapshotMinutes", c.SnapshotMinutes), 1, 1440);
            c.SettleSeconds = Clamp(GetInt("SettleSeconds", c.SettleSeconds), 0, 600);
            c.SendEmptyAsNull = Get("SendEmptyAsNull", "false").Equals("true", StringComparison.OrdinalIgnoreCase);

            c.BackfillFrom = GetTime("BackfillFrom", c.BackfillFrom);
            c.HoldAfter = GetTime("HoldAfter", c.HoldAfter);
            c.SendEnabled = Get("SendEnabled", "false").Equals("true", StringComparison.OrdinalIgnoreCase);

            c.GuardStateDir();
            return c;
        }

        /// <summary>The sender writes only in StateDir; refuse to start if that points at system folders or the collector's data.</summary>
        public void GuardStateDir()
        {
            string full = StateDir.TrimEnd('\\') + "\\";
            string[] forbidden =
            {
                @"C:\Windows\", @"C:\Program Files\", @"C:\Program Files (x86)\", @"C:\ProgramData\"
            };
            foreach (string f in forbidden)
                if (full.StartsWith(f, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("StateDir must not be inside " + f + " (got " + StateDir + ")");
            if (full.StartsWith(@"\\", StringComparison.Ordinal))
                throw new InvalidOperationException("StateDir must be a local folder (got " + StateDir + ")");
            if (Path.GetPathRoot(full).Equals(full, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("StateDir must not be a drive root (got " + StateDir + ")");
            string data = CollectorDataDir.TrimEnd('\\') + "\\";
            if (full.StartsWith(data, StringComparison.OrdinalIgnoreCase) || data.StartsWith(full, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("StateDir must not be inside the collector's data folder or contain it");
        }

        /// <summary>What must be filled in before anything can be sent; empty = complete.</summary>
        public string Missing()
        {
            var m = new List<string>();
            if (!Set(HubHost) || !Set(DeviceId) || !Set(DeviceKey)) m.Add("DeviceConnectionString");
            if (!Set(AccessCode)) m.Add("ExternalAccessCode");
            if (!Set(PartsTableId)) m.Add("PartsTableId");
            if (!Set(BufferTableId)) m.Add("BufferTableId");
            if (!Set(MachineId)) m.Add("MachineId");
            return string.Join(", ", m.ToArray());
        }

        /// <summary>A placeholder from the committed config ("&lt;...&gt;") counts as not set.</summary>
        static bool Set(string v)
        {
            return !string.IsNullOrEmpty(v) && v.IndexOf('<') < 0 && v.IndexOf('>') < 0;
        }

        /// <summary>"100=Frame;801=Frame" to a dictionary.</summary>
        public static Dictionary<string, string> ParseMap(string s)
        {
            var d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (string pair in s.Split(';', ','))
            {
                int i = pair.IndexOf('=');
                if (i <= 0) continue;
                string k = pair.Substring(0, i).Trim(), v = pair.Substring(i + 1).Trim();
                if (k.Length > 0 && v.Length > 0) d[k] = v;
            }
            return d;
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
            if (v == null) return dflt;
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

        /// <summary>Local PC time, e.g. 2026-12-01 or 2026-12-02T00:00:00.</summary>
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
