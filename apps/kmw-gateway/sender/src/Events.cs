using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace OptipeopleKmw.Sender
{
    /// <summary>One line of the collector's events/yyyy-MM-dd.jsonl.</summary>
    sealed class KEvent
    {
        public long Seq;
        /// <summary>PC clock at the poll, with its UTC offset as the collector wrote it.</summary>
        public DateTimeOffset T;
        public string Kind;
        public Dictionary<string, object> D;

        public string Str(string key)
        {
            string s = Json.GetStr(D, key);
            return s == null ? "" : s.Trim();
        }

        public bool Bool(string key) { return Truthy(Raw(key)); }

        public object Raw(string key)
        {
            object v;
            return D != null && D.TryGetValue(key, out v) ? v : null;
        }

        /// <summary>true, "true", "1", any non-zero number.</summary>
        public static bool Truthy(object v)
        {
            if (v == null) return false;
            if (v is bool) return (bool)v;
            string s = Convert.ToString(v, CultureInfo.InvariantCulture).Trim();
            if (s.Equals("true", StringComparison.OrdinalIgnoreCase)) return true;
            double d;
            return double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out d) && d != 0;
        }

        /// <summary>Parses one line; null when it is not a usable event (no seq, no time, no kind).</summary>
        public static KEvent Parse(JavaScriptSerializer js, string line)
        {
            Dictionary<string, object> d;
            try { d = js.Deserialize<Dictionary<string, object>>(line); }
            catch (Exception) { return null; }
            if (d == null) return null;
            var e = new KEvent();
            e.D = d;
            e.Seq = Json.GetLong(d, "seq", -1);
            e.Kind = Json.GetStr(d, "kind");
            if (e.Seq < 0 || string.IsNullOrEmpty(e.Kind)) return null;
            if (!Times.TryParse(Json.GetStr(d, "t"), out e.T)) return null;
            return e;
        }
    }

    static class Times
    {
        /// <summary>UTC as ISO 8601 with Z, e.g. 2026-12-01T12:02:03.000Z.</summary>
        public static string Iso(DateTime utc)
        {
            return utc.ToString("yyyy-MM-ddTHH:mm:ss.fff", CultureInfo.InvariantCulture) + "Z";
        }

        public static string Iso(DateTimeOffset t) { return Iso(t.UtcDateTime); }

        /// <summary>With offset, round-trippable (sender's own files).</summary>
        public static string Full(DateTimeOffset t)
        {
            return t.ToString("yyyy-MM-ddTHH:mm:ss.fffzzz", CultureInfo.InvariantCulture);
        }

        public static bool TryParse(string s, out DateTimeOffset t)
        {
            t = DateTimeOffset.MinValue;
            if (string.IsNullOrEmpty(s)) return false;
            return DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.None, out t);
        }

        public static DateTimeOffset ParseOr(string s, DateTimeOffset dflt)
        {
            DateTimeOffset t;
            return TryParse(s, out t) ? t : dflt;
        }

        /// <summary>Local PC time (Unspecified kind, as in the config) to an offset time.</summary>
        public static DateTimeOffset FromLocal(DateTime local)
        {
            if (local == DateTime.MinValue) return DateTimeOffset.MinValue;
            if (local == DateTime.MaxValue) return DateTimeOffset.MaxValue;
            DateTime u = DateTime.SpecifyKind(local, DateTimeKind.Unspecified);
            return new DateTimeOffset(u, TimeZoneInfo.Local.GetUtcOffset(u));
        }

        public static string Local(DateTime t) { return t.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture); }
    }

    /// <summary>
    /// Follows the collector's event files in seq order. It only reads (shared access, the collector keeps writing),
    /// remembers file + byte offset + last seq, takes only complete lines (a line still being written is read next time),
    /// skips anything with a seq it has already had, and moves to the next day's file once the current one is read
    /// to its end after the next file was seen to exist.
    ///
    /// The collector picks the file by the PC date at append time, so a PC clock set back across midnight makes it
    /// append to a day file the tail has already left. The last KeepEarlier files left (and a day file that appears
    /// before the current one while running) therefore stay watched: their growth is read too, and everything read in
    /// one go is merged by seq. The current file's length is taken before the earlier files' lengths, so every lower seq
    /// the collector wrote before an event of the current file is already inside what is read of the earlier files.
    /// An unreadable line (e.g. the torn last line of a collector that crashed mid-write; the collector starts a new
    /// line after it) is logged and skipped once.
    /// </summary>
    sealed class EventTail
    {
        public const int KeepEarlier = 3;
        readonly string _dir;
        readonly JavaScriptSerializer _js = new JavaScriptSerializer();
        public string File;     // file name only, e.g. 2026-12-01.jsonl; null = not started
        public long Offset;
        public long LastSeq;
        public int BadLines;
        /// <summary>Last unreadable line skipped: "file@offset: text" (tests read it).</summary>
        public string LastBadLine;
        /// <summary>Day files before the current one that are still watched: name -> byte offset read up to (saved in state.json).</summary>
        public readonly SortedDictionary<string, long> Earlier = new SortedDictionary<string, long>(StringComparer.Ordinal);
        /// <summary>Most bytes read from a file in one go (tests make it small).</summary>
        public long ChunkBytes = 16L * 1024 * 1024;
        HashSet<string> _known;

        public EventTail(string eventsDir)
        {
            _dir = eventsDir;
            _js.MaxJsonLength = int.MaxValue;
        }

        public static List<string> DayFiles(string dir)
        {
            var list = new List<string>();
            if (!Directory.Exists(dir)) return list;
            foreach (string p in Directory.GetFiles(dir, "*.jsonl"))
            {
                string n = Path.GetFileName(p);
                DateTime d;
                if (n.Length == 16 && DateTime.TryParseExact(n.Substring(0, 10), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out d))
                    list.Add(n);
            }
            list.Sort(StringComparer.Ordinal);
            return list;
        }

        sealed class Line
        {
            public long Start, End;
            public KEvent E;     // null: blank or unreadable
            public string Bad;   // the unreadable text, null otherwise
            public bool Done;
            public int Order;
        }

        sealed class Source
        {
            public string Name;
            public long From, ReadTo; // ReadTo = end of the last complete line read
            public bool Partial;      // more bytes after the chunk read
            public bool LongLine;     // a chunk without any line end (never with real events)
            public readonly List<Line> Lines = new List<Line>();
        }

        /// <summary>
        /// Returns up to max new events in seq order. Stops before the first event later than holdAfter (it stays unread).
        /// The position advances past what is returned; the caller saves it (with its own state) after processing.
        /// </summary>
        public List<KEvent> ReadNew(int max, DateTimeOffset holdAfter, out bool more)
        {
            more = false;
            var result = new List<KEvent>();
            List<string> files = DayFiles(_dir); // listed BEFORE reading, see class comment
            if (files.Count == 0) return result;
            Track(files);
            if (File == null || files.IndexOf(File) < 0)
            {
                // Not started, or the file was removed by retention: the next one after it.
                string next = null;
                foreach (string f in files) if (File == null || string.CompareOrdinal(f, File) > 0) { next = f; break; }
                if (next == null) return result;
                File = next;
                Offset = 0;
            }

            while (true)
            {
                // The current file first, then the earlier ones (see class comment).
                var sources = new List<Source>();
                sources.Add(Read(File, Offset));
                foreach (KeyValuePair<string, long> kv in Earlier) sources.Add(Read(kv.Key, kv.Value));

                var events = new List<Line>();
                int order = 0;
                foreach (Source s in sources)
                    foreach (Line l in s.Lines)
                    {
                        l.Order = order++;
                        if (l.E != null) events.Add(l);
                    }
                events.Sort(delegate(Line a, Line b) { int c = a.E.Seq.CompareTo(b.E.Seq); return c != 0 ? c : a.Order.CompareTo(b.Order); });

                bool held = false, full = false;
                foreach (Line l in events)
                {
                    if (l.E.Seq <= LastSeq) { l.Done = true; continue; } // had already
                    if (result.Count >= max) { full = true; break; }
                    if (l.E.T > holdAfter) { held = true; break; }
                    result.Add(l.E);
                    LastSeq = l.E.Seq;
                    l.Done = true;
                }

                bool partial = false;
                foreach (Source s in sources)
                {
                    long to = s.ReadTo;
                    foreach (Line l in s.Lines) if (l.E != null && !l.Done) { to = l.Start; break; }
                    foreach (Line l in s.Lines) if (l.Bad != null && l.End <= to) SkipBad(s.Name, l);
                    if (s.Name == File) Offset = to; else Earlier[s.Name] = to;
                    if (s.Partial && to == s.ReadTo) partial = true;
                    if (s.LongLine) held = true; // stop rather than skip ahead
                }
                if (full) { more = true; return result; }
                if (held) return result;
                if (partial) continue; // a file had more than one chunk: read on
                int i = files.IndexOf(File);
                if (i < 0 || i + 1 >= files.Count) return result;
                // The current file is read to its end and the next exists: move on, keep watching the one left.
                Earlier[File] = Offset;
                while (Earlier.Count > KeepEarlier) { foreach (string k in Earlier.Keys) { Earlier.Remove(k); break; } }
                File = files[i + 1];
                Offset = 0;
                Earlier.Remove(File);
            }
        }

        /// <summary>Drops watched files removed by retention; a day file that appears before the current one while running is watched from its start.</summary>
        void Track(List<string> files)
        {
            var gone = new List<string>();
            foreach (string k in Earlier.Keys) if (files.IndexOf(k) < 0) gone.Add(k);
            foreach (string k in gone) Earlier.Remove(k);
            if (_known == null) { _known = new HashSet<string>(files, StringComparer.Ordinal); return; } // first listing: taken as it is
            foreach (string f in files)
            {
                if (!_known.Add(f) || File == null || string.CompareOrdinal(f, File) >= 0 || Earlier.ContainsKey(f)) continue;
                Earlier[f] = 0;
                Log.Write("Event file " + f + " appeared before the current file " + File + " (PC clock set back?); it is read too.");
            }
        }

        void SkipBad(string file, Line l)
        {
            BadLines++;
            string text = l.Bad.Length > 120 ? l.Bad.Substring(0, 120) + "..." : l.Bad;
            LastBadLine = file + "@" + l.Start.ToString(CultureInfo.InvariantCulture) + ": " + text;
            if (BadLines <= 20 || BadLines % 100 == 0)
                Log.Write("Event file " + file + ": unreadable line at byte " + l.Start.ToString(CultureInfo.InvariantCulture) + " skipped (" + text + ")");
        }

        Source Read(string name, long offset)
        {
            var s = new Source { Name = name, From = offset, ReadTo = offset };
            string path = Path.Combine(_dir, name);
            byte[] buf;
            try
            {
                using (FileStream fs = Io.OpenShared(path))
                {
                    long len = fs.Length;
                    if (offset > len) { offset = 0; s.From = 0; s.ReadTo = 0; } // file was replaced: read again, seq filter drops what was had
                    if (offset == len) return s;
                    long n = Math.Min(len - offset, ChunkBytes);
                    s.Partial = n < len - offset;
                    buf = new byte[n];
                    fs.Seek(offset, SeekOrigin.Begin);
                    int got = 0;
                    while (got < n)
                    {
                        int r = fs.Read(buf, got, (int)n - got);
                        if (r <= 0) break;
                        got += r;
                    }
                    if (got < n) Array.Resize(ref buf, got);
                }
            }
            catch (FileNotFoundException) { return s; }
            catch (DirectoryNotFoundException) { return s; }

            int start = 0;
            if (offset == 0 && buf.Length >= 3 && buf[0] == 0xEF && buf[1] == 0xBB && buf[2] == 0xBF) start = 3;
            while (true)
            {
                int nl = Array.IndexOf(buf, (byte)'\n', start);
                if (nl < 0) break; // incomplete last line: next time
                string line = Encoding.UTF8.GetString(buf, start, nl - start).Trim();
                var l = new Line { Start = offset + start, End = offset + nl + 1 };
                if (line.Length > 0)
                {
                    l.E = KEvent.Parse(_js, line);
                    if (l.E == null) l.Bad = line;
                }
                s.Lines.Add(l);
                start = nl + 1;
            }
            s.ReadTo = offset + start;
            if (s.Partial && s.Lines.Count == 0) s.LongLine = true;
            return s;
        }
    }
}
