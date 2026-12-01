using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace OptipeopleKmw
{
    /// <summary>JSON helpers shared by the collector and the sender (ported from the Schirmer gateway's Model.cs).</summary>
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

        /// <summary>A nested object (as returned by JavaScriptSerializer), or null.</summary>
        public static Dictionary<string, object> GetObj(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v)) return v as Dictionary<string, object>;
            return null;
        }

        /// <summary>A JSON array as a list of its items (empty when missing).</summary>
        public static List<object> GetList(Dictionary<string, object> d, string key)
        {
            var list = new List<object>();
            object v;
            if (d != null && d.TryGetValue(key, out v) && v is IEnumerable && !(v is string))
                foreach (object o in (IEnumerable)v) list.Add(o);
            return list;
        }
    }
}
