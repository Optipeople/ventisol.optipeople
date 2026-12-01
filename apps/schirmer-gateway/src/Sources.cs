using System;
using System.Collections.Generic;
using System.Diagnostics.Eventing.Reader;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Xml;

namespace OptipeopleCollector
{
    /// <summary>
    /// Follows one of the Schirmer server ".dat" text logs. The owning server appends to the file and,
    /// at about 640 KB, moves it into a "-bak" folder and starts a new one. This reader only ever opens
    /// files read-only with full sharing, remembers how far it has read, and follows the rotation.
    /// </summary>
    sealed class DatTail
    {
        static readonly Encoding Ansi = Encoding.GetEncoding(1252);
        static readonly Regex TsRx = new Regex(@"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d", RegexOptions.Compiled);
        const int MaxChunk = 16 * 1024 * 1024;

        public readonly string Name;
        readonly string _file;
        readonly string _bakDir;

        // Persisted in state.json
        public bool Initialized;
        public long Offset;
        public string HeadSig = "";
        public DateTime LastLineTime = DateTime.MinValue;

        public DatTail(string name, string file, string bakDir)
        {
            Name = name;
            _file = file;
            _bakDir = bakDir;
        }

        public static bool TryTs(string line, out DateTime t)
        {
            t = DateTime.MinValue;
            Match m = TsRx.Match(line);
            if (!m.Success) return false;
            return DateTime.TryParseExact(m.Value, "yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture, DateTimeStyles.None, out t);
        }

        /// <summary>Returns the complete lines written since the last call (on first call: everything in the window).</summary>
        public List<string> ReadNew(DateTime windowStart)
        {
            var lines = new List<string>();
            if (!File.Exists(_file)) return lines;

            if (!Initialized)
            {
                foreach (string bak in BakFiles())
                    if (File.GetLastWriteTime(bak) >= windowStart) ReadFile(bak, 0, true, lines);
                Offset = 0;
                HeadSig = "";
                ReadCurrent(lines);
                Initialized = true;
            }
            else
            {
                long len = new FileInfo(_file).Length;
                string sig = FirstLine(_file);
                bool rotated = len < Offset || (HeadSig.Length > 0 && sig != HeadSig);
                if (rotated)
                {
                    ReadRotated(lines);
                    Offset = 0;
                    HeadSig = "";
                }
                ReadCurrent(lines);
            }

            for (int i = lines.Count - 1; i >= 0; i--)
            {
                DateTime t;
                if (TryTs(lines[i], out t))
                {
                    if (t > LastLineTime) LastLineTime = t;
                    break;
                }
            }
            return lines;
        }

        /// <summary>The file we were reading has been moved to the bak folder: pick up the rest of it there.</summary>
        void ReadRotated(List<string> lines)
        {
            List<string> baks = BakFiles();
            int idx = -1;
            if (HeadSig.Length > 0)
            {
                for (int i = baks.Count - 1; i >= 0 && i >= baks.Count - 12; i--)
                {
                    if (FirstLine(baks[i]) == HeadSig) { idx = i; break; }
                }
            }
            if (idx >= 0)
            {
                ReadFile(baks[idx], Offset, true, lines);
                for (int j = idx + 1; j < baks.Count; j++) ReadFile(baks[j], 0, true, lines);
                return;
            }

            // Fallback: could not identify the rotated file. Take everything newer than the last line we saw.
            var tmp = new List<string>();
            foreach (string bak in baks)
                if (File.GetLastWriteTime(bak) >= LastLineTime) ReadFile(bak, 0, true, tmp);
            foreach (string l in tmp)
            {
                DateTime t;
                if (TryTs(l, out t) && t > LastLineTime) lines.Add(l);
            }
        }

        void ReadCurrent(List<string> lines)
        {
            Offset = ReadFile(_file, Offset, false, lines);
            if (HeadSig.Length == 0) HeadSig = FirstLine(_file);
        }

        List<string> BakFiles()
        {
            var list = new List<string>();
            if (Directory.Exists(_bakDir))
            {
                list.AddRange(Directory.GetFiles(_bakDir, "*.dat"));
                list.Sort(StringComparer.OrdinalIgnoreCase); // names are yyyyMMdd-HHmmss.dat
            }
            return list;
        }

        /// <summary>
        /// Reads from a byte offset to the end. When "complete" is false only whole lines are consumed
        /// (the writer may be in the middle of a line). Returns the new offset.
        /// </summary>
        static long ReadFile(string path, long from, bool complete, List<string> lines)
        {
            byte[] buf;
            int count = 0;
            using (FileStream fs = Io.OpenShared(path))
            {
                long len = fs.Length;
                if (from > len) from = 0;
                long n = len - from;
                if (n <= 0) return from;
                if (n > MaxChunk) n = MaxChunk;
                buf = new byte[n];
                fs.Seek(from, SeekOrigin.Begin);
                while (count < n)
                {
                    int r = fs.Read(buf, count, (int)n - count);
                    if (r <= 0) break;
                    count += r;
                }
            }
            if (count == 0) return from;

            int end = count;
            if (!complete)
            {
                end = Array.LastIndexOf(buf, (byte)10, count - 1) + 1;
                if (end <= 0) return from;
            }
            string text = Ansi.GetString(buf, 0, end);
            foreach (string raw in text.Split('\n'))
            {
                string l = raw.TrimEnd('\r');
                if (l.Trim().Length > 0) lines.Add(l);
            }
            return from + end;
        }

        /// <summary>The first complete line of a file (used to recognise the file after it has been rotated).</summary>
        static string FirstLine(string path)
        {
            try
            {
                var buf = new byte[400];
                int count = 0;
                using (FileStream fs = Io.OpenShared(path))
                {
                    while (count < buf.Length)
                    {
                        int r = fs.Read(buf, count, buf.Length - count);
                        if (r <= 0) break;
                        count += r;
                    }
                }
                int nl = Array.IndexOf(buf, (byte)10, 0, count);
                if (nl < 0) return count == buf.Length ? Ansi.GetString(buf, 0, count) : "";
                return Ansi.GetString(buf, 0, nl).TrimEnd('\r');
            }
            catch (IOException) { return ""; }
        }
    }

    /// <summary>Turns raw log lines / event messages into normalised events.</summary>
    static class Parsers
    {
        const RegexOptions Opt = RegexOptions.Compiled | RegexOptions.CultureInvariant;
        const string Ts = @"(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)";

        static readonly Regex BabRx = new Regex("^" + Ts + @".*?Anforderung Los:(.+?)\s+StabNr:(\d+)", Opt);
        static readonly Regex PrintRx = new Regex("^" + Ts + @"(?:,(\d{1,3}))?.*?Anforderung Los:(.+?)\s+TeileNr:(\d+)", Opt);
        static readonly Regex LoadRx = new Regex(Ts + @" Loadtime:\s*\d+\s*sec\s+File:(.+?)""?\s*$", Opt);
        static readonly Regex DeletedRx = new Regex(Ts + @" Existing Job:\s*(.+?)\s+deleted", Opt);

        static readonly Regex MsgRx = new Regex(@"<Msg>(.*?)</Msg>", Opt | RegexOptions.Singleline);
        static readonly Regex EnableRx = new Regex(@"^FrmProdEnable:\s*(\S+):\s*(\S+):\s*(.+?)\s+:\s+\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\s*$", Opt);
        static readonly Regex BarRefRx = new Regex(@"^(.+) / (\S+) / (\d+)$", Opt);
        static readonly Regex BarDoneRx = new Regex(@"^FrmPlcComm:\s*Bar done:\s*(.+) / (\d+)\s*$", Opt);
        static readonly Regex WsRx = new Regex(@"\s+", Opt);

        static bool ParseTs(string s, out DateTime t)
        {
            return DateTime.TryParseExact(s, "yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture, DateTimeStyles.None, out t);
        }

        // Collapse bursts where the PLC asks for the same bar over and over (seen as thousands of identical lines).
        static string _lastBabLot;
        static int _lastBabBar = -1;
        static DateTime _lastBabTime = DateTime.MinValue;

        public static void Bab(List<string> lines, List<Ev> output)
        {
            foreach (string line in lines)
            {
                Match m = BabRx.Match(line);
                DateTime t;
                if (!m.Success || !ParseTs(m.Groups[1].Value, out t)) continue;
                string lot = m.Groups[2].Value.Trim();
                int bar = int.Parse(m.Groups[3].Value, CultureInfo.InvariantCulture);
                bool repeat = lot == _lastBabLot && bar == _lastBabBar && (t - _lastBabTime).TotalSeconds <= 30 && t >= _lastBabTime;
                _lastBabLot = lot;
                _lastBabBar = bar;
                _lastBabTime = t;
                if (repeat) continue;
                output.Add(new Ev { Time = t, Type = T.BarRequested, Lot = lot, Bar = bar, Source = "bab" });
            }
        }

        public static void Print(List<string> lines, List<Ev> output)
        {
            foreach (string line in lines)
            {
                Match m = PrintRx.Match(line);
                DateTime t;
                if (!m.Success || !ParseTs(m.Groups[1].Value, out t)) continue;
                if (m.Groups[2].Success)
                {
                    double frac;
                    if (double.TryParse("0." + m.Groups[2].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out frac))
                        t = t.AddMilliseconds(Math.Round(frac * 1000));
                }
                output.Add(new Ev
                {
                    Time = t,
                    Type = T.PartLabelled,
                    Lot = m.Groups[3].Value.Trim(),
                    Part = int.Parse(m.Groups[4].Value, CultureInfo.InvariantCulture),
                    Source = "print"
                });
            }
        }

        public static void XmlLog(List<string> lines, List<Ev> output)
        {
            foreach (string line in lines)
            {
                DateTime t;
                Match m = LoadRx.Match(line);
                if (m.Success && ParseTs(m.Groups[1].Value, out t))
                {
                    string file = m.Groups[2].Value.Trim().Trim('"');
                    int slash = file.LastIndexOf('\\');
                    if (slash >= 0) file = file.Substring(slash + 1);
                    output.Add(new Ev { Time = t, Type = T.JobLoaded, File = file, Source = "xml" });
                    continue;
                }
                m = DeletedRx.Match(line);
                if (m.Success && ParseTs(m.Groups[1].Value, out t))
                    output.Add(new Ev { Time = t, Type = T.JobDeleted, Lot = m.Groups[2].Value.Trim(), Source = "xml" });
            }
        }

        /// <summary>Parses one projNetSchirmer event-log message. Returns null for messages we do not keep.</summary>
        public static Ev EventMessage(DateTime time, string raw)
        {
            if (string.IsNullOrEmpty(raw)) return null;
            Match mm = MsgRx.Match(raw);
            string msg = WsRx.Replace(mm.Success ? mm.Groups[1].Value : raw, " ").Trim();
            if (msg.Length == 0) return null;

            if (msg.StartsWith("FrmPlcComm:", StringComparison.Ordinal))
            {
                Match m = BarDoneRx.Match(msg);
                if (!m.Success) return null;
                return new Ev
                {
                    Time = time,
                    Type = T.BarDone,
                    Lot = m.Groups[1].Value.Trim(),
                    Bar = int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture),
                    Source = "eventlog"
                };
            }

            if (msg.StartsWith("FrmProdEnable:", StringComparison.Ordinal))
            {
                Match m = EnableRx.Match(msg);
                if (m.Success)
                {
                    string verb = m.Groups[1].Value;   // HMI language is Danish on this machine
                    string scope = m.Groups[2].Value;  // Partier = lots, Stave = bars
                    string rest = m.Groups[3].Value.Trim();
                    string action = verb == "Frigivelse" ? "released" : verb == "Annullering" ? "cancelled" : verb == "Færdig" ? "finished" : null;
                    if (action != null && scope == "Partier")
                        return new Ev { Time = time, Type = "lot_" + action, Lot = rest, Source = "eventlog" };
                    if (action != null && (scope == "Stave" || scope == "Profiler"))
                    {
                        // Stave: lot / profile / bar number.  Profiler: lot / profile / colour (all bars of that profile).
                        Match b = BarRefRx.Match(rest);
                        if (b.Success && scope == "Profiler")
                            return new Ev
                            {
                                Time = time,
                                Type = "profile_" + action,
                                Lot = b.Groups[1].Value.Trim(),
                                Profile = b.Groups[2].Value,
                                Source = "eventlog"
                            };
                        if (b.Success)
                            return new Ev
                            {
                                Time = time,
                                Type = "bar_" + action,
                                Lot = b.Groups[1].Value.Trim(),
                                Profile = b.Groups[2].Value,
                                Bar = int.Parse(b.Groups[3].Value, CultureInfo.InvariantCulture),
                                Source = "eventlog"
                            };
                    }
                }
                // Unknown wording (e.g. HMI language changed): keep the text so nothing is lost.
                return new Ev { Time = time, Type = T.ProdEnableOther, Text = Limit(msg), Source = "eventlog" };
            }

            if (msg.StartsWith("Called CTRL: Proddaten - Automatik Start", StringComparison.Ordinal))
                return new Ev { Time = time, Type = T.AutoStart, Source = "eventlog" };
            if (msg.StartsWith("Called CTRL: Proddaten - Stop automatik", StringComparison.Ordinal))
                return new Ev { Time = time, Type = T.AutoStop, Source = "eventlog" };
            if (msg.StartsWith("Alarm ", StringComparison.Ordinal))
                return new Ev { Time = time, Type = T.Alarm, Text = Limit(msg), Source = "eventlog" };

            return null;
        }

        static string Limit(string s)
        {
            return s.Length <= 300 ? s : s.Substring(0, 300);
        }
    }

    /// <summary>
    /// Reads Schirmer application events from the Windows event log: the live "Application" log for
    /// real-time, and the daily .evtx exports in OldLogfiles for the back-fill. Read-only.
    /// </summary>
    sealed class EventLogSource
    {
        readonly Config _cfg;

        // Persisted in state.json
        public DateTime LiveWatermarkUtc = DateTime.MinValue;
        public readonly HashSet<string> ProcessedExports = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        public EventLogSource(Config cfg) { _cfg = cfg; }

        string Query(DateTime fromUtc)
        {
            return "*[System[Provider[@Name='" + _cfg.EventProvider + "'] and TimeCreated[@SystemTime>='" +
                   fromUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture) + "']]]";
        }

        public void ReadLive(DateTime windowStart, List<Ev> output, WaitHandle stop)
        {
            DateTime fromUtc = LiveWatermarkUtc > DateTime.MinValue ? LiveWatermarkUtc : windowStart.ToUniversalTime();
            var q = new EventLogQuery(_cfg.EventLogName, PathType.LogName, Query(fromUtc));
            DateTime max = Read(q, output, stop);
            if (max > LiveWatermarkUtc) LiveWatermarkUtc = max;
        }

        /// <summary>Reads daily exports not seen before. Files younger than 10 minutes are left alone (may still be written).</summary>
        public void ReadExports(DateTime windowStart, List<Ev> output, WaitHandle stop)
        {
            if (!Directory.Exists(_cfg.EvtxDir)) return;
            string[] files = Directory.GetFiles(_cfg.EvtxDir, "EventLog_*.evtx");
            Array.Sort(files, StringComparer.OrdinalIgnoreCase);
            foreach (string f in files)
            {
                if (stop.WaitOne(0)) return;
                string name = Path.GetFileName(f);
                if (ProcessedExports.Contains(name)) continue;
                DateTime written = File.GetLastWriteTime(f);
                if (written < windowStart) { ProcessedExports.Add(name); continue; }
                if ((DateTime.Now - written).TotalMinutes < 10) continue;
                try
                {
                    int before = output.Count;
                    var q = new EventLogQuery(f, PathType.FilePath, Query(windowStart.ToUniversalTime()));
                    Read(q, output, stop);
                    if (stop.WaitOne(0)) return; // interrupted: read this file again next time
                    ProcessedExports.Add(name);
                    Log.Write("Export " + name + ": " + (output.Count - before) + " events");
                }
                catch (Exception ex)
                {
                    Log.Write("Export " + name + " could not be read: " + ex.Message);
                }
                Thread.Sleep(50);
            }

            // Forget names of exports that no longer exist, so the list cannot grow for ever.
            var existing = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string f in files) existing.Add(Path.GetFileName(f));
            ProcessedExports.RemoveWhere(delegate(string n) { return !existing.Contains(n); });
        }

        DateTime Read(EventLogQuery q, List<Ev> output, WaitHandle stop)
        {
            DateTime max = DateTime.MinValue;
            int n = 0;
            using (var reader = new EventLogReader(q))
            {
                EventRecord rec;
                while ((rec = reader.ReadEvent()) != null)
                {
                    using (rec)
                    {
                        try
                        {
                            if (!rec.TimeCreated.HasValue) continue;
                            DateTime utc = rec.TimeCreated.Value.ToUniversalTime();
                            if (utc > max) max = utc;
                            DateTime local = DateTime.SpecifyKind(utc.ToLocalTime(), DateTimeKind.Unspecified);
                            var sb = new StringBuilder();
                            foreach (EventProperty p in rec.Properties)
                                if (p.Value != null) sb.Append(Convert.ToString(p.Value, CultureInfo.InvariantCulture)).Append(' ');
                            Ev e = Parsers.EventMessage(local, sb.ToString());
                            if (e != null) output.Add(e);
                        }
                        catch (Exception) { /* one unreadable record must not stop the rest */ }
                    }
                    // Stay out of the way of the real-time PLC: yield regularly.
                    if (++n % 100 == 0)
                    {
                        if (stop.WaitOne(0)) break;
                        Thread.Sleep(2);
                    }
                }
            }
            return max;
        }
    }

    sealed class PartInfo
    {
        public int Bar;
        public string Order;
    }

    /// <summary>What an order file says about one lot: which parts exist, on which bar, for which customer order.</summary>
    sealed class LotInfo
    {
        public string Lot;
        public string File;
        public DateTime FileTime;
        public readonly Dictionary<int, PartInfo> Parts = new Dictionary<int, PartInfo>();
        public readonly HashSet<int> Bars = new HashSet<int>();
        /// <summary>Bar number -> customer order -> number of that order's parts on the bar.</summary>
        public readonly Dictionary<int, Dictionary<string, int>> BarOrderParts = new Dictionary<int, Dictionary<string, int>>();
        public readonly Dictionary<string, int> PartsPerOrder = new Dictionary<string, int>();
        /// <summary>Customer order -> commission text from the order file (customer name / reference).</summary>
        public readonly Dictionary<string, string> OrderCommission = new Dictionary<string, string>(StringComparer.Ordinal);
        readonly Dictionary<string, Dictionary<string, int>> _commissionCounts = new Dictionary<string, Dictionary<string, int>>(StringComparer.Ordinal);

        public void AddCommission(string order, string commission)
        {
            if (string.IsNullOrWhiteSpace(commission)) return;
            string o = order ?? "";
            Dictionary<string, int> counts;
            if (!_commissionCounts.TryGetValue(o, out counts)) { counts = new Dictionary<string, int>(StringComparer.Ordinal); _commissionCounts[o] = counts; }
            int c;
            counts.TryGetValue(commission.Trim(), out c);
            counts[commission.Trim()] = c + 1;
        }

        /// <summary>Per order, keep the commission text used on most of its parts.</summary>
        public void FinishCommissions()
        {
            foreach (KeyValuePair<string, Dictionary<string, int>> kv in _commissionCounts)
            {
                string best = null;
                int bestCount = 0;
                foreach (KeyValuePair<string, int> c in kv.Value)
                    if (c.Value > bestCount) { best = c.Key; bestCount = c.Value; }
                if (best != null) OrderCommission[kv.Key] = best;
            }
            _commissionCounts.Clear();
        }

        public void Index()
        {
            BarOrderParts.Clear();
            PartsPerOrder.Clear();
            foreach (PartInfo p in Parts.Values)
            {
                string o = p.Order ?? "";
                int c;
                PartsPerOrder.TryGetValue(o, out c);
                PartsPerOrder[o] = c + 1;
                Dictionary<string, int> onBar;
                if (!BarOrderParts.TryGetValue(p.Bar, out onBar)) { onBar = new Dictionary<string, int>(StringComparer.Ordinal); BarOrderParts[p.Bar] = onBar; }
                int n;
                onBar.TryGetValue(o, out n);
                onBar[o] = n + 1;
            }
        }
    }

    /// <summary>Reads the order XML files (copies kept by the Schirmer XML server) to map lot + part number to customer order.</summary>
    sealed class LotMap
    {
        static readonly char[] Ws = { ' ', '\t' };
        readonly Dictionary<string, LotInfo> _lots = new Dictionary<string, LotInfo>(StringComparer.Ordinal);
        readonly Dictionary<string, string> _fileToLot = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        readonly Dictionary<string, string> _seen = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        public int Count { get { return _lots.Count; } }

        public LotInfo Get(string lot)
        {
            LotInfo li;
            if (lot != null && _lots.TryGetValue(lot, out li)) return li;
            return null;
        }

        public string LotForFile(string fileName)
        {
            string lot;
            if (fileName != null && _fileToLot.TryGetValue(fileName, out lot)) return lot;
            return null;
        }

        /// <summary>
        /// Looks for new or changed order files. A folder entry ending in "\*" also covers its direct
        /// sub-folders. Files older than minFileTime are not opened. Returns true when the map changed.
        /// </summary>
        public bool Scan(string[] dirs, DateTime minFileTime, WaitHandle stop)
        {
            bool changed = false;
            var folders = new List<string>();
            foreach (string entry in dirs)
            {
                try
                {
                    if (entry.EndsWith(@"\*", StringComparison.Ordinal))
                    {
                        string root = entry.Substring(0, entry.Length - 1);
                        if (!Directory.Exists(root)) continue;
                        folders.Add(root);
                        folders.AddRange(Directory.GetDirectories(root));
                    }
                    else if (Directory.Exists(entry)) folders.Add(entry);
                }
                catch (Exception) { }
            }

            foreach (string dir in folders)
            {
                FileInfo[] files;
                try { files = new DirectoryInfo(dir).GetFiles("*.xml"); } // one listing; no per-file lookups
                catch (Exception) { continue; }

                foreach (FileInfo fi in files)
                {
                    if (stop.WaitOne(0)) return changed;
                    string f = fi.FullName;
                    try
                    {
                        if (fi.LastWriteTime < minFileTime) continue;
                        if ((DateTime.Now - fi.LastWriteTime).TotalSeconds < 5) continue; // may still be copied
                        string stamp = fi.Length.ToString(CultureInfo.InvariantCulture) + "|" + fi.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture);
                        string old;
                        if (_seen.TryGetValue(f, out old) && old == stamp) continue;
                        _seen[f] = stamp;

                        foreach (LotInfo li in ParseFile(f, fi.LastWriteTime))
                        {
                            // The same lot can exist in several copies of a file: the newest one wins.
                            LotInfo existing;
                            if (_lots.TryGetValue(li.Lot, out existing) && existing.FileTime >= li.FileTime) continue;
                            li.Index();
                            _lots[li.Lot] = li;
                            _fileToLot[li.File] = li.Lot;
                            changed = true;
                        }
                        Thread.Sleep(15); // spread the work out
                    }
                    catch (Exception ex)
                    {
                        Log.Write("Order file skipped (" + Path.GetFileName(f) + "): " + ex.Message);
                    }
                }
            }
            if (changed) _dirty = true;
            return changed;
        }

        bool _dirty;
        const int CacheVersion = 2; // 2 = includes customer/commission names per order

        /// <summary>
        /// The mapping is cached in the data folder (lots.json), because the source order files are
        /// cleaned up by the machine after a few weeks while their lots can still be in our window.
        /// </summary>
        public void LoadCache(string path)
        {
            if (!File.Exists(path)) return;
            try
            {
                var js = new System.Web.Script.Serialization.JavaScriptSerializer();
                js.MaxJsonLength = int.MaxValue;
                var root = js.Deserialize<Dictionary<string, object>>(File.ReadAllText(path, Io.Utf8));
                if (Json.GetInt(root, "version", 0) < CacheVersion)
                {
                    Log.Write("lots.json is from an older version, rebuilding from the order files");
                    return;
                }
                object lo;
                if (!root.TryGetValue("lots", out lo) || !(lo is System.Collections.IEnumerable)) return;
                foreach (object item in (System.Collections.IEnumerable)lo)
                {
                    var d = item as Dictionary<string, object>;
                    if (d == null) continue;
                    var li = new LotInfo();
                    li.Lot = Json.GetStr(d, "lot");
                    li.File = Json.GetStr(d, "file");
                    li.FileTime = new DateTime(Json.GetLong(d, "fileTimeTicks", 0));
                    if (string.IsNullOrEmpty(li.Lot)) continue;
                    object bo;
                    if (d.TryGetValue("bars", out bo) && bo is System.Collections.IEnumerable)
                        foreach (object b in (System.Collections.IEnumerable)bo) li.Bars.Add(Convert.ToInt32(b, CultureInfo.InvariantCulture));
                    object po;
                    if (d.TryGetValue("parts", out po) && po is System.Collections.IEnumerable)
                        foreach (object p in (System.Collections.IEnumerable)po)
                        {
                            var arr = p as System.Collections.IList;
                            if (arr == null || arr.Count < 3) continue;
                            li.Parts[Convert.ToInt32(arr[0], CultureInfo.InvariantCulture)] = new PartInfo
                            {
                                Bar = Convert.ToInt32(arr[1], CultureInfo.InvariantCulture),
                                Order = Convert.ToString(arr[2], CultureInfo.InvariantCulture) ?? ""
                            };
                        }
                    var names = d.ContainsKey("orderNames") ? d["orderNames"] as Dictionary<string, object> : null;
                    if (names != null)
                        foreach (KeyValuePair<string, object> n in names)
                            if (n.Value != null) li.OrderCommission[n.Key] = n.Value.ToString();
                    li.Index();
                    _lots[li.Lot] = li;
                    if (!string.IsNullOrEmpty(li.File)) _fileToLot[li.File] = li.Lot;
                }
            }
            catch (Exception ex)
            {
                Log.Write("lots.json unreadable, rebuilding from the order files: " + ex.Message);
                _lots.Clear();
                _fileToLot.Clear();
            }
        }

        /// <summary>Writes lots.json when the map changed. Lots whose file is older than keepFrom are dropped.</summary>
        public void SaveCache(string path, DateTime keepFrom)
        {
            if (!_dirty) return;
            var stale = new List<string>();
            foreach (LotInfo li in _lots.Values) if (li.FileTime < keepFrom) stale.Add(li.Lot);
            foreach (string s in stale) _lots.Remove(s);

            var names = new List<string>(_lots.Keys);
            names.Sort(StringComparer.Ordinal);
            var sb = new StringBuilder(64 * 1024);
            sb.Append("{\"version\":").Append(CacheVersion.ToString(CultureInfo.InvariantCulture)).Append(",\"lots\":[");
            bool firstLot = true;
            foreach (string name in names)
            {
                LotInfo li = _lots[name];
                sb.Append(firstLot ? "\n" : ",\n");
                firstLot = false;
                sb.Append("{\"lot\":").Append(Json.Str(li.Lot)).Append(",\"file\":").Append(Json.Str(li.File));
                sb.Append(",\"fileTimeTicks\":").Append(li.FileTime.Ticks.ToString(CultureInfo.InvariantCulture));
                sb.Append(",\"bars\":[");
                var bars = new List<int>(li.Bars);
                bars.Sort();
                for (int i = 0; i < bars.Count; i++) sb.Append(i > 0 ? "," : "").Append(bars[i].ToString(CultureInfo.InvariantCulture));
                sb.Append("],\"parts\":[");
                var parts = new List<int>(li.Parts.Keys);
                parts.Sort();
                for (int i = 0; i < parts.Count; i++)
                {
                    PartInfo p = li.Parts[parts[i]];
                    sb.Append(i > 0 ? "," : "").Append('[').Append(parts[i].ToString(CultureInfo.InvariantCulture)).Append(',')
                      .Append(p.Bar.ToString(CultureInfo.InvariantCulture)).Append(',').Append(Json.Str(p.Order ?? "")).Append(']');
                }
                sb.Append("],\"orderNames\":{");
                bool firstName = true;
                foreach (KeyValuePair<string, string> n in li.OrderCommission)
                {
                    sb.Append(firstName ? "" : ",").Append(Json.Str(n.Key)).Append(':').Append(Json.Str(n.Value));
                    firstName = false;
                }
                sb.Append("}}");
            }
            sb.Append("\n]}");
            Io.WriteAtomic(path, sb.ToString());
            _dirty = false;
        }

        static List<LotInfo> ParseFile(string path, DateTime fileTime)
        {
            var found = new List<LotInfo>();
            var settings = new XmlReaderSettings();
            settings.DtdProcessing = DtdProcessing.Prohibit;
            settings.XmlResolver = null;
            settings.CheckCharacters = false;
            settings.IgnoreComments = true;
            settings.IgnoreWhitespace = true;

            using (FileStream fs = Io.OpenShared(path))
            using (XmlReader xr = XmlReader.Create(fs, settings))
            {
                LotInfo cur = null;
                while (xr.Read())
                {
                    if (xr.NodeType != XmlNodeType.Element) continue;
                    string el = xr.LocalName;
                    if (el == "Optidaten")
                    {
                        string name = xr.GetAttribute("Name");
                        cur = null;
                        if (!string.IsNullOrWhiteSpace(name))
                        {
                            cur = new LotInfo { Lot = name.Trim(), File = Path.GetFileName(path), FileTime = fileTime };
                            found.Add(cur);
                        }
                    }
                    else if (el == "Stabdaten" && cur != null)
                    {
                        int bar;
                        if (TryInt(xr.GetAttribute("StabNr"), out bar)) cur.Bars.Add(bar);
                    }
                    else if (el == "Teiledaten" && cur != null)
                    {
                        int part, bar;
                        if (!TryInt(xr.GetAttribute("TeileNr"), out part)) continue;
                        if (!TryInt(xr.GetAttribute("StabNr"), out bar)) bar = -1;
                        string order = OrderFromPosition(xr.GetAttribute("Position"));
                        cur.Parts[part] = new PartInfo { Bar = bar, Order = order };
                        cur.AddCommission(order, xr.GetAttribute("Kommission"));
                    }
                }
            }
            foreach (LotInfo li in found) li.FinishCommissions();
            return found;
        }

        /// <summary>Position looks like "1     58935          " = position number, then customer order number.</summary>
        static string OrderFromPosition(string position)
        {
            if (string.IsNullOrWhiteSpace(position)) return "";
            string[] tok = position.Split(Ws, StringSplitOptions.RemoveEmptyEntries);
            return tok.Length >= 2 ? tok[1] : "";
        }

        static bool TryInt(string s, out int v)
        {
            v = 0;
            return s != null && int.TryParse(s.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out v);
        }
    }
}
