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
    /// </summary>
    sealed class EventTail
    {
        readonly string _dir;
        readonly JavaScriptSerializer _js = new JavaScriptSerializer();
        public string File;     // file name only, e.g. 2026-12-01.jsonl; null = not started
        public long Offset;
        public long LastSeq;
        public int BadLines;
        /// <summary>Most bytes read from a file in one go (tests make it small).</summary>
        public long ChunkBytes = 16L * 1024 * 1024;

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

        /// <summary>
        /// Returns up to max new events in order. Stops before the first event later than holdAfter (it stays unread).
        /// The position advances past what is returned; the caller saves it (with its own state) after processing.
        /// </summary>
        public List<KEvent> ReadNew(int max, DateTimeOffset holdAfter, out bool more)
        {
            more = false;
            var result = new List<KEvent>();
            List<string> files = DayFiles(_dir); // listed BEFORE reading, see class comment
            if (files.Count == 0) return result;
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
                bool held, partial;
                ReadFile(result, max, holdAfter, out held, out partial);
                if (held) return result;
                if (result.Count >= max) { more = true; return result; }
                if (partial) continue; // the file had more than one chunk: read on in the same file
                int i = files.IndexOf(File);
                if (i < 0 || i + 1 >= files.Count) return result;
                File = files[i + 1];
                Offset = 0;
            }
        }

        void ReadFile(List<KEvent> into, int max, DateTimeOffset holdAfter, out bool held, out bool partial)
        {
            held = false;
            partial = false;
            string path = Path.Combine(_dir, File);
            byte[] buf;
            try
            {
                using (FileStream fs = Io.OpenShared(path))
                {
                    long len = fs.Length;
                    if (Offset > len) Offset = 0; // file was replaced: read again, seq filter drops what was had
                    if (Offset == len) return;
                    long n = Math.Min(len - Offset, ChunkBytes);
                    partial = n < len - Offset;
                    buf = new byte[n];
                    fs.Seek(Offset, SeekOrigin.Begin);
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
            catch (FileNotFoundException) { return; }
            catch (DirectoryNotFoundException) { return; }

            int start = 0;
            if (Offset == 0 && buf.Length >= 3 && buf[0] == 0xEF && buf[1] == 0xBB && buf[2] == 0xBF) start = 3;
            while (into.Count < max)
            {
                int nl = Array.IndexOf(buf, (byte)'\n', start);
                if (nl < 0) break; // incomplete last line: next time
                string line = Encoding.UTF8.GetString(buf, start, nl - start).Trim();
                if (line.Length > 0)
                {
                    KEvent e = KEvent.Parse(_js, line);
                    if (e == null) BadLines++;
                    else if (e.Seq > LastSeq)
                    {
                        if (e.T > holdAfter) { held = true; break; }
                        into.Add(e);
                        LastSeq = e.Seq;
                    }
                }
                start = nl + 1;
            }
            if (partial && start == 0 && !held) held = true; // one line longer than a chunk (never with real events): stop rather than skip ahead
            Offset += start;
        }
    }
}
