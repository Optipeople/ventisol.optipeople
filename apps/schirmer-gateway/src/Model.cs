using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace OptipeopleCollector
{
    /// <summary>Event type names as they appear in the JSON output.</summary>
    static class T
    {
        public const string JobLoaded = "job_loaded";
        public const string JobDeleted = "job_deleted";
        public const string LotReleased = "lot_released";
        public const string LotCancelled = "lot_cancelled";
        public const string LotFinished = "lot_finished";
        public const string BarReleased = "bar_released";
        public const string BarCancelled = "bar_cancelled";
        public const string BarFinished = "bar_finished";
        public const string BarRequested = "bar_requested";
        public const string BarDone = "bar_done";
        public const string PartLabelled = "part_labelled";
        public const string AutoStart = "auto_start";
        public const string AutoStop = "auto_stop";
        public const string Alarm = "alarm";
        public const string ProdEnableOther = "prod_enable_other";

        public static bool IsProduction(string type)
        {
            return type == BarRequested || type == BarDone || type == PartLabelled;
        }
    }

    /// <summary>One normalised machine event. Time is local machine time.</summary>
    sealed class Ev
    {
        public DateTime Time;
        public string Type;
        public string Lot;
        public int Bar = -1;
        public int Part = -1;
        public string Profile;
        public string Order;
        public string File;
        public string Text;
        public string Source;

        /// <summary>Identity used to drop duplicates (same event seen via two sources or after a restart).</summary>
        public string Key()
        {
            return Time.ToString("yyyyMMddHHmmssfff", CultureInfo.InvariantCulture) + "|" + Type + "|" + Lot + "|" +
                   Bar.ToString(CultureInfo.InvariantCulture) + "|" + Part.ToString(CultureInfo.InvariantCulture) + "|" +
                   File + "|" + Text;
        }

        public string ToJson()
        {
            var sb = new StringBuilder(160);
            sb.Append("{\"ts\":").Append(Json.Str(Json.Time(Time)));
            sb.Append(",\"type\":").Append(Json.Str(Type));
            if (!string.IsNullOrEmpty(Lot)) sb.Append(",\"lot\":").Append(Json.Str(Lot));
            if (Bar >= 0) sb.Append(",\"bar\":").Append(Bar.ToString(CultureInfo.InvariantCulture));
            if (Part >= 0) sb.Append(",\"part\":").Append(Part.ToString(CultureInfo.InvariantCulture));
            if (!string.IsNullOrEmpty(Profile)) sb.Append(",\"profile\":").Append(Json.Str(Profile));
            if (!string.IsNullOrEmpty(Order)) sb.Append(",\"order\":").Append(Json.Str(Order));
            if (!string.IsNullOrEmpty(File)) sb.Append(",\"file\":").Append(Json.Str(File));
            if (!string.IsNullOrEmpty(Text)) sb.Append(",\"text\":").Append(Json.Str(Text));
            if (!string.IsNullOrEmpty(Source)) sb.Append(",\"source\":").Append(Json.Str(Source));
            sb.Append('}');
            return sb.ToString();
        }

        public static Ev FromDict(Dictionary<string, object> d)
        {
            var e = new Ev();
            e.Time = Json.ParseTime(Json.GetStr(d, "ts"));
            e.Type = Json.GetStr(d, "type");
            e.Lot = Json.GetStr(d, "lot");
            e.Bar = Json.GetInt(d, "bar", -1);
            e.Part = Json.GetInt(d, "part", -1);
            e.Profile = Json.GetStr(d, "profile");
            e.Order = Json.GetStr(d, "order");
            e.File = Json.GetStr(d, "file");
            e.Text = Json.GetStr(d, "text");
            e.Source = Json.GetStr(d, "source");
            return e;
        }
    }

    static class Json
    {
        public static string Str(string s)
        {
            if (s == null) return "null";
            var sb = new StringBuilder(s.Length + 8);
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < ' ') sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
            return sb.ToString();
        }

        /// <summary>Local time with UTC offset, e.g. 2026-11-25T09:01:33.000+01:00.</summary>
        public static string Time(DateTime local)
        {
            DateTime u = DateTime.SpecifyKind(local, DateTimeKind.Unspecified);
            TimeSpan off = TimeZoneInfo.Local.GetUtcOffset(u);
            string sign = off < TimeSpan.Zero ? "-" : "+";
            TimeSpan a = off.Duration();
            return u.ToString("yyyy-MM-ddTHH:mm:ss.fff", CultureInfo.InvariantCulture) + sign +
                   a.Hours.ToString("00", CultureInfo.InvariantCulture) + ":" + a.Minutes.ToString("00", CultureInfo.InvariantCulture);
        }

        public static string Date(DateTime d)
        {
            return d.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        }

        /// <summary>Parses a timestamp written by Time(); returns the local clock time.</summary>
        public static DateTime ParseTime(string s)
        {
            if (string.IsNullOrEmpty(s)) return DateTime.MinValue;
            DateTimeOffset o;
            if (DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.None, out o))
                return DateTime.SpecifyKind(o.DateTime, DateTimeKind.Unspecified);
            return DateTime.MinValue;
        }

        public static string GetStr(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null) return Convert.ToString(v, CultureInfo.InvariantCulture);
            return null;
        }

        public static int GetInt(Dictionary<string, object> d, string key, int dflt)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                try { return Convert.ToInt32(v, CultureInfo.InvariantCulture); } catch (Exception) { }
            }
            return dflt;
        }

        public static long GetLong(Dictionary<string, object> d, string key, long dflt)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                try { return Convert.ToInt64(v, CultureInfo.InvariantCulture); } catch (Exception) { }
            }
            return dflt;
        }

        public static bool GetBool(Dictionary<string, object> d, string key, bool dflt)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v is bool) return (bool)v;
            return dflt;
        }
    }

    /// <summary>Minimal pretty-printing JSON writer (keeps the program free of external libraries).</summary>
    sealed class JsonWriter
    {
        readonly StringBuilder _sb = new StringBuilder(4096);
        readonly Stack<bool> _first = new Stack<bool>();
        bool _afterName;

        void NewLine()
        {
            _sb.Append('\n');
            _sb.Append(' ', _first.Count * 2);
        }

        void BeforeValue()
        {
            if (_afterName) { _afterName = false; return; }
            if (_first.Count > 0)
            {
                if (_first.Peek()) { _first.Pop(); _first.Push(false); }
                else _sb.Append(',');
                NewLine();
            }
        }

        public JsonWriter Obj() { BeforeValue(); _sb.Append('{'); _first.Push(true); return this; }
        public JsonWriter Arr() { BeforeValue(); _sb.Append('['); _first.Push(true); return this; }
        public JsonWriter EndObj() { return End('}'); }
        public JsonWriter EndArr() { return End(']'); }

        JsonWriter End(char c)
        {
            bool empty = _first.Pop();
            if (!empty) NewLine();
            _sb.Append(c);
            return this;
        }

        public JsonWriter Name(string n)
        {
            BeforeValue();
            _sb.Append(Json.Str(n)).Append(": ");
            _afterName = true;
            return this;
        }

        public JsonWriter Val(string s) { BeforeValue(); _sb.Append(Json.Str(s)); return this; }
        public JsonWriter Val(long v) { BeforeValue(); _sb.Append(v.ToString(CultureInfo.InvariantCulture)); return this; }
        public JsonWriter Val(bool v) { BeforeValue(); _sb.Append(v ? "true" : "false"); return this; }
        public JsonWriter Null() { BeforeValue(); _sb.Append("null"); return this; }

        public JsonWriter Prop(string n, string v) { return Name(n).Val(v); }
        public JsonWriter Prop(string n, long v) { return Name(n).Val(v); }
        public JsonWriter Prop(string n, bool v) { return Name(n).Val(v); }

        /// <summary>Writes a timestamp, or null when the value is unset.</summary>
        public JsonWriter PropTime(string n, DateTime t)
        {
            Name(n);
            if (t == DateTime.MinValue || t == DateTime.MaxValue) return Null();
            return Val(Json.Time(t));
        }

        /// <summary>Writes a count, or null when it is unknown (negative).</summary>
        public JsonWriter PropCount(string n, int v)
        {
            Name(n);
            if (v < 0) return Null();
            return Val(v);
        }

        public override string ToString() { return _sb.ToString(); }
    }

    static class Log
    {
        static readonly object Gate = new object();
        static string _path;
        public static bool Echo;

        public static void Init(string path) { _path = path; }

        public static void Write(string msg)
        {
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + "  " + msg;
            lock (Gate)
            {
                if (Echo) { try { Console.WriteLine(line); } catch (Exception) { } }
                if (_path == null) return;
                try
                {
                    var fi = new FileInfo(_path);
                    if (fi.Exists && fi.Length > 1024 * 1024)
                    {
                        // Keep exactly one previous log file; both are this program's own files.
                        string old = _path + ".old";
                        if (System.IO.File.Exists(old)) System.IO.File.Delete(old);
                        System.IO.File.Move(_path, old);
                    }
                    System.IO.File.AppendAllText(_path, line + Environment.NewLine, new UTF8Encoding(false));
                }
                catch (Exception) { }
            }
        }
    }

    static class Io
    {
        public static readonly Encoding Utf8 = new UTF8Encoding(false);

        /// <summary>Opens a file for reading without blocking writers, renames or rotation by the owning program.</summary>
        public static FileStream OpenShared(string path)
        {
            return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        }

        /// <summary>Replaces a file in one step so a reader never sees a half-written file.</summary>
        public static void WriteAtomic(string path, string content)
        {
            string tmp = path + ".tmp";
            System.IO.File.WriteAllText(tmp, content, Utf8);
            if (System.IO.File.Exists(path)) System.IO.File.Replace(tmp, path, null);
            else System.IO.File.Move(tmp, path);
        }
    }
}
