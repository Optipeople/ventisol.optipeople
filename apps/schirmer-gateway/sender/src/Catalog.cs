using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Threading;
using System.Web.Script.Serialization;
using System.Xml;

namespace OptipeopleCollector.Sender
{
    sealed class PartData
    {
        public int Bar = -1;
        public string Barcode, Order, Commission, Length;
    }

    /// <summary>
    /// Reads the order XML files (read-only, shared) for what the collector does not store per part:
    /// the barcode, the commission text and the length.
    /// </summary>
    sealed class PartsCatalog
    {
        static readonly char[] Ws = { ' ', '\t' };

        sealed class LotParts
        {
            public DateTime FileTime;
            public readonly Dictionary<int, PartData> Parts = new Dictionary<int, PartData>();
        }

        readonly Dictionary<string, LotParts> _lots = new Dictionary<string, LotParts>(StringComparer.Ordinal);
        readonly Dictionary<string, string> _seen = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        public int Count { get { return _lots.Count; } }

        public PartData Get(string lot, int part)
        {
            LotParts lp;
            PartData pd;
            if (lot == null) return null;
            if (_lots.TryGetValue(lot, out lp) && lp.Parts.TryGetValue(part, out pd)) return pd;
            if (_cache.TryGetValue(lot, out lp) && lp.Parts.TryGetValue(part, out pd)) return pd;
            return null;
        }

        readonly Dictionary<string, LotParts> _cache = new Dictionary<string, LotParts>(StringComparer.Ordinal);
        string _cacheStamp;

        /// <summary>
        /// Fallback for lots whose order file is no longer reachable: the collector's own cache (lots.json)
        /// still knows bar and customer order per part, but not the barcode. Read again only when it changed.
        /// </summary>
        public void LoadCollectorCache(string lotsFile)
        {
            try
            {
                var fi = new FileInfo(lotsFile);
                if (!fi.Exists) return;
                string stamp = fi.Length.ToString(CultureInfo.InvariantCulture) + "|" + fi.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture);
                if (stamp == _cacheStamp) return;

                string text;
                using (FileStream fs = Io.OpenShared(lotsFile))
                using (var sr = new StreamReader(fs, Io.Utf8)) text = sr.ReadToEnd();
                var js = new JavaScriptSerializer();
                js.MaxJsonLength = int.MaxValue;
                var root = js.Deserialize<Dictionary<string, object>>(text);
                object lots;
                if (root == null || !root.TryGetValue("lots", out lots) || !(lots is System.Collections.IEnumerable)) return;

                var fresh = new Dictionary<string, LotParts>(StringComparer.Ordinal);
                foreach (object o in (System.Collections.IEnumerable)lots)
                {
                    var d = o as Dictionary<string, object>;
                    if (d == null) continue;
                    string lot = Json.GetStr(d, "lot");
                    object parts;
                    if (string.IsNullOrEmpty(lot) || !d.TryGetValue("parts", out parts) || !(parts is System.Collections.IEnumerable)) continue;
                    var lp = new LotParts();
                    foreach (object p in (System.Collections.IEnumerable)parts)
                    {
                        var a = p as System.Collections.IList;
                        if (a == null || a.Count < 2) continue;
                        var pd = new PartData();
                        pd.Bar = Convert.ToInt32(a[1], CultureInfo.InvariantCulture);
                        if (a.Count > 2 && a[2] != null) pd.Order = Convert.ToString(a[2], CultureInfo.InvariantCulture);
                        lp.Parts[Convert.ToInt32(a[0], CultureInfo.InvariantCulture)] = pd;
                    }
                    fresh[lot.Trim()] = lp;
                }
                _cache.Clear();
                foreach (KeyValuePair<string, LotParts> kv in fresh) _cache[kv.Key] = kv.Value;
                _cacheStamp = stamp;
            }
            catch (Exception ex)
            {
                Log.Write("Collector lot cache not read (will try again): " + ex.Message);
            }
        }

        /// <summary>Looks for new or changed order files. An entry ending in "\*" also covers its direct sub-folders.</summary>
        public void Scan(string[] dirs, DateTime minFileTime, WaitHandle stop)
        {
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
                try { files = new DirectoryInfo(dir).GetFiles("*.xml"); }
                catch (Exception) { continue; }

                foreach (FileInfo fi in files)
                {
                    if (stop != null && stop.WaitOne(0)) return;
                    try
                    {
                        if (fi.LastWriteTime < minFileTime) continue;
                        if ((DateTime.Now - fi.LastWriteTime).TotalSeconds < 5) continue; // may still be copied
                        string stamp = fi.Length.ToString(CultureInfo.InvariantCulture) + "|" + fi.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture);
                        string old;
                        if (_seen.TryGetValue(fi.FullName, out old) && old == stamp) continue;
                        _seen[fi.FullName] = stamp;
                        ParseFile(fi.FullName, fi.LastWriteTime);
                        Thread.Sleep(15); // spread the work out
                    }
                    catch (Exception ex)
                    {
                        Log.Write("Order file skipped (" + fi.Name + "): " + ex.Message);
                    }
                }
            }
        }

        void ParseFile(string path, DateTime fileTime)
        {
            var settings = new XmlReaderSettings();
            settings.DtdProcessing = DtdProcessing.Prohibit;
            settings.XmlResolver = null;
            settings.CheckCharacters = false;
            settings.IgnoreComments = true;
            settings.IgnoreWhitespace = true;

            var found = new Dictionary<string, LotParts>(StringComparer.Ordinal);
            using (FileStream fs = Io.OpenShared(path))
            using (XmlReader xr = XmlReader.Create(fs, settings))
            {
                LotParts cur = null;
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
                            cur = new LotParts { FileTime = fileTime };
                            found[name.Trim()] = cur;
                        }
                    }
                    else if (el == "Teiledaten" && cur != null)
                    {
                        int part;
                        if (!TryInt(xr.GetAttribute("TeileNr"), out part)) continue;
                        var pd = new PartData();
                        int bar;
                        if (TryInt(xr.GetAttribute("StabNr"), out bar)) pd.Bar = bar;
                        pd.Barcode = Clean(xr.GetAttribute("Barcode"));
                        pd.Commission = Clean(xr.GetAttribute("Kommission"));
                        pd.Length = Clean(xr.GetAttribute("Laenge"));
                        pd.Order = OrderFromPosition(xr.GetAttribute("Position"));
                        cur.Parts[part] = pd;
                    }
                }
            }

            // The same lot can exist in several copies of a file: the newest one wins.
            foreach (KeyValuePair<string, LotParts> kv in found)
            {
                LotParts existing;
                if (_lots.TryGetValue(kv.Key, out existing) && existing.FileTime >= kv.Value.FileTime) continue;
                _lots[kv.Key] = kv.Value;
            }
        }

        static string Clean(string s)
        {
            return string.IsNullOrWhiteSpace(s) ? null : s.Trim();
        }

        /// <summary>Position looks like "1     58935          " = position number, then customer order number.</summary>
        static string OrderFromPosition(string position)
        {
            if (string.IsNullOrWhiteSpace(position)) return null;
            string[] tok = position.Split(Ws, StringSplitOptions.RemoveEmptyEntries);
            return tok.Length >= 2 ? tok[1] : null;
        }

        static bool TryInt(string s, out int v)
        {
            v = 0;
            return s != null && int.TryParse(s.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out v);
        }
    }

    /// <summary>Reads the collector's stored events (read-only, shared) for a time range.</summary>
    static class EventReader
    {
        static readonly Comparison<Ev> Order = delegate(Ev a, Ev b)
        {
            int c = a.Time.CompareTo(b.Time);
            if (c != 0) return c;
            c = Rank(a).CompareTo(Rank(b));
            if (c != 0) return c;
            c = string.CompareOrdinal(a.Lot, b.Lot);
            if (c != 0) return c;
            c = a.Bar.CompareTo(b.Bar);
            return c != 0 ? c : a.Part.CompareTo(b.Part);
        };

        static int Rank(Ev e) { return e.Type == T.BarRequested ? 0 : 1; }

        static bool DayOf(string path, out DateTime day)
        {
            return DateTime.TryParseExact(Path.GetFileNameWithoutExtension(path), "yyyy-MM-dd",
                CultureInfo.InvariantCulture, DateTimeStyles.None, out day);
        }

        /// <summary>Start of the oldest stored day, or MaxValue when nothing is stored.</summary>
        public static DateTime EarliestDay(string eventsDir)
        {
            DateTime min = DateTime.MaxValue;
            if (!Directory.Exists(eventsDir)) return min;
            foreach (string f in Directory.GetFiles(eventsDir, "*.jsonl"))
            {
                DateTime d;
                if (DayOf(f, out d) && d < min) min = d;
            }
            return min;
        }

        /// <summary>Length and write time of one day's file; changes whenever the collector stored something.</summary>
        public static string Stamp(string eventsDir, DateTime day)
        {
            try
            {
                var fi = new FileInfo(Path.Combine(eventsDir, Json.Date(day) + ".jsonl"));
                if (!fi.Exists) return "none";
                return fi.Length.ToString(CultureInfo.InvariantCulture) + "|" + fi.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture);
            }
            catch (Exception) { return "?"; }
        }

        /// <summary>Bar requests and part labels with fromExclusive &lt; time &lt;= toInclusive, in time order.</summary>
        public static List<Ev> Load(string eventsDir, DateTime fromExclusive, DateTime toInclusive)
        {
            var list = new List<Ev>();
            if (!Directory.Exists(eventsDir)) return list;
            var keys = new HashSet<string>(StringComparer.Ordinal);
            var js = new JavaScriptSerializer();
            foreach (string f in Directory.GetFiles(eventsDir, "*.jsonl"))
            {
                DateTime day;
                if (!DayOf(f, out day)) continue;
                if (day.AddDays(1) <= fromExclusive || day > toInclusive) continue;
                using (FileStream fs = Io.OpenShared(f))
                using (var sr = new StreamReader(fs, Io.Utf8))
                {
                    string line;
                    while ((line = sr.ReadLine()) != null)
                    {
                        if (line.IndexOf("\"part_labelled\"", StringComparison.Ordinal) < 0 &&
                            line.IndexOf("\"bar_requested\"", StringComparison.Ordinal) < 0) continue;
                        try
                        {
                            Ev e = Ev.FromDict(js.Deserialize<Dictionary<string, object>>(line));
                            if (e.Time <= fromExclusive || e.Time > toInclusive) continue;
                            if (e.Type != T.PartLabelled && e.Type != T.BarRequested) continue;
                            if (keys.Add(e.Key())) list.Add(e);
                        }
                        catch (Exception) { /* a line the collector is still writing, or a damaged one */ }
                    }
                }
            }
            list.Sort(Order);
            return list;
        }
    }
}
