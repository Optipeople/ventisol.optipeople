using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

namespace OptipeopleCollector
{
    /// <summary>
    /// Holds the events of the retention window in memory and on disk:
    /// one file per day, events\yyyy-MM-dd.jsonl, one JSON object per line.
    /// </summary>
    sealed class Store
    {
        static readonly Regex OwnFileRx = new Regex(@"^(\d{4}-\d\d-\d\d)\.(jsonl|json)$", RegexOptions.Compiled);
        static readonly Comparison<Ev> ByTime = delegate(Ev a, Ev b) { return a.Time.CompareTo(b.Time); };

        readonly Config _cfg;
        public readonly SortedDictionary<DateTime, List<Ev>> Days = new SortedDictionary<DateTime, List<Ev>>();
        readonly HashSet<string> _keys = new HashSet<string>(StringComparer.Ordinal);

        public Store(Config cfg) { _cfg = cfg; }

        public int Count
        {
            get { int n = 0; foreach (List<Ev> l in Days.Values) n += l.Count; return n; }
        }

        /// <summary>Loads what earlier runs stored, so a restart continues where it stopped.</summary>
        public void Load(DateTime windowStart)
        {
            var js = new JavaScriptSerializer();
            foreach (string f in Directory.GetFiles(_cfg.EventsDir, "*.jsonl"))
            {
                DateTime day;
                if (!TryOwnDate(f, out day) || day < windowStart) continue;
                var list = new List<Ev>();
                foreach (string line in File.ReadLines(f, Io.Utf8))
                {
                    if (line.Length < 2) continue;
                    try
                    {
                        Ev e = Ev.FromDict(js.Deserialize<Dictionary<string, object>>(line));
                        if (e.Time == DateTime.MinValue || e.Type == null) continue;
                        if (_keys.Add(e.Key())) list.Add(e);
                    }
                    catch (Exception) { /* skip a damaged line */ }
                }
                list.Sort(ByTime);
                Days[day] = list;
            }
        }

        /// <summary>Adds new events (duplicates and events outside the window are ignored). Returns how many were stored.</summary>
        public int Add(List<Ev> fresh, DateTime windowStart)
        {
            var perDay = new SortedDictionary<DateTime, List<Ev>>();
            foreach (Ev e in fresh)
            {
                if (e.Time < windowStart || e.Time > DateTime.Now.AddDays(1)) continue;
                if (!_keys.Add(e.Key())) continue;
                List<Ev> l;
                if (!perDay.TryGetValue(e.Time.Date, out l)) { l = new List<Ev>(); perDay[e.Time.Date] = l; }
                l.Add(e);
            }

            int added = 0;
            foreach (KeyValuePair<DateTime, List<Ev>> kv in perDay)
            {
                kv.Value.Sort(ByTime);
                string path = Path.Combine(_cfg.EventsDir, Json.Date(kv.Key) + ".jsonl");
                using (var fs = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read))
                using (var w = new StreamWriter(fs, Io.Utf8))
                {
                    foreach (Ev e in kv.Value) { w.Write(e.ToJson()); w.Write('\n'); }
                }
                List<Ev> mem;
                if (!Days.TryGetValue(kv.Key, out mem)) { mem = new List<Ev>(); Days[kv.Key] = mem; }
                mem.AddRange(kv.Value);
                mem.Sort(ByTime);
                added += kv.Value.Count;
            }
            return added;
        }

        /// <summary>
        /// Fills in the customer order on stored label events once the order file for their lot is known
        /// (it can turn up after the first labels). Rewrites only the day files that changed.
        /// </summary>
        public int Reenrich(LotMap lots)
        {
            int fixedCount = 0;
            foreach (KeyValuePair<DateTime, List<Ev>> kv in Days)
            {
                bool dirty = false;
                foreach (Ev e in kv.Value)
                {
                    if (e.Type != T.PartLabelled || !string.IsNullOrEmpty(e.Order)) continue;
                    LotInfo li = lots.Get(e.Lot);
                    PartInfo pi;
                    if (li == null || !li.Parts.TryGetValue(e.Part, out pi) || string.IsNullOrEmpty(pi.Order)) continue;
                    e.Order = pi.Order;
                    dirty = true;
                    fixedCount++;
                }
                if (!dirty) continue;
                var sb = new System.Text.StringBuilder(kv.Value.Count * 120);
                foreach (Ev e in kv.Value) sb.Append(e.ToJson()).Append('\n');
                Io.WriteAtomic(Path.Combine(_cfg.EventsDir, Json.Date(kv.Key) + ".jsonl"), sb.ToString());
            }
            return fixedCount;
        }

        /// <summary>All events in time order.</summary>
        public List<Ev> All()
        {
            var all = new List<Ev>(Count);
            foreach (List<Ev> l in Days.Values) all.AddRange(l);
            all.Sort(ByTime);
            return all;
        }

        /// <summary>
        /// Retention: removes this program's own daily files older than the window.
        /// Only files named yyyy-MM-dd.jsonl / yyyy-MM-dd.json inside the data folder are ever removed.
        /// </summary>
        public void Prune(DateTime windowStart)
        {
            var old = new List<DateTime>();
            foreach (DateTime d in Days.Keys) if (d < windowStart) old.Add(d);
            foreach (DateTime d in old) Days.Remove(d);
            if (old.Count > 0)
            {
                _keys.Clear();
                foreach (List<Ev> l in Days.Values) foreach (Ev e in l) _keys.Add(e.Key());
            }

            int removed = 0;
            foreach (string dir in new string[] { _cfg.EventsDir, _cfg.DailyDir })
            {
                foreach (string f in Directory.GetFiles(dir))
                {
                    DateTime day;
                    if (!TryOwnDate(f, out day) || day >= windowStart) continue;
                    try { File.Delete(f); removed++; }
                    catch (Exception ex) { Log.Write("Could not remove old file " + Path.GetFileName(f) + ": " + ex.Message); }
                }
            }
            if (removed > 0) Log.Write("Retention: removed " + removed + " daily file(s) older than " + Json.Date(windowStart));
        }

        static bool TryOwnDate(string path, out DateTime day)
        {
            day = DateTime.MinValue;
            Match m = OwnFileRx.Match(Path.GetFileName(path));
            return m.Success && DateTime.TryParseExact(m.Groups[1].Value, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out day);
        }
    }

    /// <summary>Remembers how far each source has been read (state.json), so nothing is read twice after a restart.</summary>
    static class State
    {
        static string _lastSaved;

        public static void Load(string path, DatTail[] tails, EventLogSource evt)
        {
            if (!File.Exists(path)) return;
            try
            {
                string text = File.ReadAllText(path, Io.Utf8);
                var root = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
                object o;
                if (root.TryGetValue("tails", out o) && o is Dictionary<string, object>)
                {
                    var td = (Dictionary<string, object>)o;
                    foreach (DatTail t in tails)
                    {
                        object to;
                        if (!td.TryGetValue(t.Name, out to) || !(to is Dictionary<string, object>)) continue;
                        var d = (Dictionary<string, object>)to;
                        t.Initialized = Json.GetBool(d, "initialized", false);
                        t.Offset = Json.GetLong(d, "offset", 0);
                        t.HeadSig = Json.GetStr(d, "head") ?? "";
                        t.LastLineTime = ParseRoundtrip(Json.GetStr(d, "lastLine"));
                    }
                }
                evt.LiveWatermarkUtc = DateTime.SpecifyKind(ParseRoundtrip(Json.GetStr(root, "liveWatermarkUtc")), DateTimeKind.Utc);
                if (root.TryGetValue("processedExports", out o) && o is IEnumerable && !(o is string))
                    foreach (object n in (IEnumerable)o)
                        if (n != null) evt.ProcessedExports.Add(n.ToString());
                _lastSaved = text;
            }
            catch (Exception ex)
            {
                Log.Write("state.json unreadable, starting from a fresh back-fill: " + ex.Message);
                foreach (DatTail t in tails) { t.Initialized = false; t.Offset = 0; t.HeadSig = ""; t.LastLineTime = DateTime.MinValue; }
                evt.LiveWatermarkUtc = DateTime.MinValue;
                evt.ProcessedExports.Clear();
            }
        }

        /// <summary>Writes state.json only when something actually changed (no needless disk writes).</summary>
        public static void Save(string path, DatTail[] tails, EventLogSource evt)
        {
            var w = new JsonWriter();
            w.Obj();
            w.Prop("version", 1);
            w.Name("tails").Obj();
            foreach (DatTail t in tails)
            {
                w.Name(t.Name).Obj();
                w.Prop("initialized", t.Initialized);
                w.Prop("offset", t.Offset);
                w.Prop("head", t.HeadSig);
                w.Prop("lastLine", t.LastLineTime.ToString("o", CultureInfo.InvariantCulture));
                w.EndObj();
            }
            w.EndObj();
            w.Prop("liveWatermarkUtc", evt.LiveWatermarkUtc.ToString("o", CultureInfo.InvariantCulture));
            w.Name("processedExports").Arr();
            var names = new List<string>(evt.ProcessedExports);
            names.Sort(StringComparer.OrdinalIgnoreCase);
            foreach (string n in names) w.Val(n);
            w.EndArr();
            w.EndObj();

            string text = w.ToString();
            if (text == _lastSaved) return;
            Io.WriteAtomic(path, text);
            _lastSaved = text;
        }

        static DateTime ParseRoundtrip(string s)
        {
            DateTime t;
            if (!string.IsNullOrEmpty(s) && DateTime.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out t)) return t;
            return DateTime.MinValue;
        }
    }
}
