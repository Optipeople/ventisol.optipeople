using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace OptipeopleKmw
{
    /// <summary>
    /// The collector's files in DataDir: events/yyyy-MM-dd.jsonl (append only, monotonic seq), parts.json and
    /// state.json (atomic rewrite). The day file is chosen by the PC date at append time, so a later file always
    /// holds higher seq numbers than an earlier one.
    /// </summary>
    sealed class Store
    {
        static readonly Regex OwnFileRx = new Regex(@"^(\d{4}-\d\d-\d\d)\.jsonl$", RegexOptions.Compiled);
        static readonly Regex SeqRx = new Regex("^\\{\"seq\":(\\d+)", RegexOptions.Compiled);

        readonly string _eventsDir, _partsFile, _stateFile;
        long _seq;
        string _lastParts, _lastState;
        // The day file already checked for a torn last line (in this run).
        string _checkedPath;

        public Store(string eventsDir, string partsFile, string stateFile)
        {
            _eventsDir = eventsDir;
            _partsFile = partsFile;
            _stateFile = stateFile;
        }

        public long Seq { get { return _seq; } }

        /// <summary>Loads parts.json and state.json into a fresh tracker state; a damaged file is logged and ignored.</summary>
        public TrackerState Load()
        {
            var st = new TrackerState();
            if (File.Exists(_stateFile))
            {
                try { _lastState = File.ReadAllText(_stateFile, Io.Utf8); StateCodec.LoadState(_lastState, st); }
                catch (Exception ex) { Log.Write("state.json unreadable, starting without remembered values: " + ex.Message); }
            }
            if (File.Exists(_partsFile))
            {
                try { _lastParts = File.ReadAllText(_partsFile, Io.Utf8); StateCodec.LoadParts(_lastParts, st); }
                catch (Exception ex) { Log.Write("parts.json unreadable, starting without known parts: " + ex.Message); }
            }
            // seq never goes back, even if state.json is older than the newest event line (crash between the two writes).
            _seq = Math.Max(st.Seq, LastSeqOnDisk());
            st.Seq = _seq;
            return st;
        }

        /// <summary>Highest seq in the newest event files.</summary>
        long LastSeqOnDisk()
        {
            if (!Directory.Exists(_eventsDir)) return 0;
            var files = new List<string>();
            foreach (string f in Directory.GetFiles(_eventsDir, "*.jsonl"))
                if (OwnFileRx.IsMatch(Path.GetFileName(f))) files.Add(f);
            files.Sort(StringComparer.OrdinalIgnoreCase);
            long max = 0;
            // The newest file can be empty (created just before a crash); look at the two newest.
            for (int i = files.Count - 1; i >= 0 && i >= files.Count - 2; i--)
            {
                try
                {
                    using (var fs = Io.OpenShared(files[i]))
                    using (var r = new StreamReader(fs, Io.Utf8))
                    {
                        string line;
                        while ((line = r.ReadLine()) != null)
                        {
                            Match m = SeqRx.Match(line);
                            long n;
                            if (m.Success && long.TryParse(m.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out n) && n > max) max = n;
                        }
                    }
                }
                catch (Exception ex) { Log.Write("Could not read " + Path.GetFileName(files[i]) + " for the last seq: " + ex.Message); }
            }
            return max;
        }

        /// <summary>Gives the events their seq numbers and appends them to the day file of 'now'.</summary>
        public void Append(List<Ev> events, DateTime now)
        {
            if (events.Count == 0) return;
            var sb = new StringBuilder(events.Count * 160);
            long seq = _seq;
            foreach (Ev e in events)
            {
                e.Seq = ++seq;
                sb.Append(e.ToJson()).Append('\n');
            }
            string path = Path.Combine(_eventsDir, Json.Date(now) + ".jsonl");
            // A crash in the middle of an append can leave a partial last line: end it first, so the first new
            // line is not glued to it (the partial line stays a single unparsable line).
            bool newline = path != _checkedPath && !EndsWithNewline(path);
            using (var fs = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read))
            {
                if (newline) sb.Insert(0, '\n');
                byte[] bytes = Io.Utf8.GetBytes(sb.ToString());
                fs.Write(bytes, 0, bytes.Length);
                fs.Flush(true);
            }
            _seq = seq;
            _checkedPath = path;
        }

        /// <summary>True when the file is missing, empty, or ends with a newline.</summary>
        static bool EndsWithNewline(string path)
        {
            if (!File.Exists(path)) return true;
            using (var fs = Io.OpenShared(path))
            {
                if (fs.Length == 0) return true;
                fs.Seek(-1, SeekOrigin.End);
                return fs.ReadByte() == '\n';
            }
        }

        /// <summary>Writes parts.json and state.json (only the ones whose text changed).</summary>
        public void Save(TrackerState st, DateTime now)
        {
            st.Seq = _seq;
            string parts = StateCodec.PartsToJson(st, DateTime.MinValue);
            if (parts != _lastParts)
            {
                // "saved" is set only when the content changed, so an unchanged file is not rewritten every poll.
                Io.WriteAtomic(_partsFile, StateCodec.PartsToJson(st, now));
                _lastParts = parts;
            }
            string state = StateCodec.StateToJson(st);
            if (state != _lastState)
            {
                Io.WriteAtomic(_stateFile, state);
                _lastState = state;
            }
        }

        /// <summary>Retention: removes this program's own event files older than the window (only names yyyy-MM-dd.jsonl).</summary>
        public void Prune(DateTime today, int retentionDays)
        {
            DateTime windowStart = today.Date.AddDays(-retentionDays);
            int removed = 0;
            foreach (string f in Directory.GetFiles(_eventsDir))
            {
                Match m = OwnFileRx.Match(Path.GetFileName(f));
                DateTime day;
                if (!m.Success || !DateTime.TryParseExact(m.Groups[1].Value, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out day)) continue;
                if (day >= windowStart) continue;
                try { File.Delete(f); removed++; }
                catch (Exception ex) { Log.Write("Could not remove old file " + Path.GetFileName(f) + ": " + ex.Message); }
            }
            if (removed > 0) Log.Write("Retention: removed " + removed + " event file(s) older than " + Json.Date(windowStart));
        }
    }
}
