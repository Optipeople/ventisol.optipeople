using System;
using System.Collections.Generic;
using System.Web.Script.Serialization;

namespace OptipeopleKmw
{
    /// <summary>
    /// parts.json and state.json to/from text. Pure (no file access) so restarts can be tested.
    /// Times are local with offset (Json.Time); unset times are null.
    /// </summary>
    static class StateCodec
    {
        public static string PartsToJson(TrackerState st, DateTime saved)
        {
            var parts = new List<Part>(st.Parts.Values);
            parts.Sort(delegate(Part a, Part b)
            {
                int c = a.FirstSeen.CompareTo(b.FirstSeen);
                return c != 0 ? c : string.CompareOrdinal(a.Scan, b.Scan);
            });
            var w = new JsonWriter();
            w.Obj();
            w.Prop("version", 1);
            w.PropTime("saved", saved);
            w.Prop("count", parts.Count);
            w.Name("parts").Arr();
            foreach (Part p in parts)
            {
                w.Obj();
                w.Prop("scan", p.Scan);
                w.Prop("element", p.Rec.Element);
                w.Prop("order", p.Rec.Order);
                w.Prop("pos", p.Rec.Pos);
                w.PropCount("func", p.Rec.Func);
                w.PropCount("h", p.Rec.H);
                w.PropCount("w", p.Rec.W);
                w.PropCount("side", p.Rec.Side);
                w.PropCount("sashes", p.Rec.Sashes);
                w.PropTime("firstSeen", p.FirstSeen);
                w.Prop("initial", p.Initial);
                w.Prop("where", p.Where);
                w.PropTime("since", p.Since);
                w.PropTime("enteredBuffer", p.EnteredBuffer);
                w.PropTime("complete", p.Complete);
                w.Prop("completePlc", p.CompletePlc);
                w.PropTime("leftBuffer", p.LeftBuffer);
                w.Prop("bufferLoc", p.BufferLoc);
                w.Prop("missing", p.Missing);
                w.PropTime("missingSince", p.MissingSince);
                w.Name("path").Arr();
                foreach (PathStep s in p.Path)
                {
                    w.Obj();
                    w.Prop("where", s.Where);
                    w.PropTime("t", s.T);
                    w.EndObj();
                }
                w.EndArr();
                w.EndObj();
            }
            w.EndArr();
            w.EndObj();
            return w.ToString();
        }

        public static string StateToJson(TrackerState st)
        {
            var w = new JsonWriter();
            w.Obj();
            w.Prop("version", 1);
            w.Prop("seq", st.Seq);
            w.Prop("everPolled", st.EverPolled);
            w.Name("plcOffsetSec");
            if (double.IsNaN(st.PlcOffsetSec)) w.Null(); else w.Val(st.PlcOffsetSec);
            w.Name("states").Obj();
            foreach (KeyValuePair<string, bool> kv in Sorted(st.States)) w.Prop(kv.Key, kv.Value);
            w.EndObj();
            w.Name("counters").Obj();
            foreach (KeyValuePair<string, long> kv in Sorted(st.Counters)) w.Prop(kv.Key, kv.Value);
            w.EndObj();
            w.Name("alarms").Obj();
            foreach (KeyValuePair<string, int> kv in Sorted(st.Alarms)) w.Prop(kv.Key, kv.Value);
            w.EndObj();
            w.Name("fill").Obj();
            w.PropCount("percent", st.FillPercent);
            w.PropCount("free", st.FillFree);
            w.PropCount("parts", st.FillParts);
            w.PropCount("elements", st.FillElements);
            w.PropTime("t", st.FillTime);
            w.EndObj();
            w.Name("completeKeys").Arr();
            foreach (string k in st.CompleteKeys) w.Val(k);
            w.EndArr();
            w.EndObj();
            return w.ToString();
        }

        static List<KeyValuePair<string, T>> Sorted<T>(Dictionary<string, T> d)
        {
            var l = new List<KeyValuePair<string, T>>(d);
            l.Sort(delegate(KeyValuePair<string, T> a, KeyValuePair<string, T> b) { return string.CompareOrdinal(a.Key, b.Key); });
            return l;
        }

        static Dictionary<string, object> Parse(string text)
        {
            var js = new JavaScriptSerializer();
            js.MaxJsonLength = int.MaxValue;
            return js.Deserialize<Dictionary<string, object>>(text);
        }

        /// <summary>Loads parts.json text into the state (throws on unreadable JSON).</summary>
        public static void LoadParts(string text, TrackerState st)
        {
            Dictionary<string, object> root = Parse(text);
            foreach (object o in Json.GetList(root, "parts"))
            {
                var d = o as Dictionary<string, object>;
                if (d == null) continue;
                string scan = Json.GetStr(d, "scan");
                if (Snapshot.IsEmptyScan(scan)) continue;
                var p = new Part();
                p.Scan = scan;
                p.Rec.Scan = scan;
                p.Rec.Element = Json.GetStr(d, "element");
                p.Rec.Order = Json.GetStr(d, "order");
                p.Rec.Pos = Json.GetStr(d, "pos");
                p.Rec.Func = Json.GetInt(d, "func", -1);
                p.Rec.H = Json.GetInt(d, "h", -1);
                p.Rec.W = Json.GetInt(d, "w", -1);
                p.Rec.Side = Json.GetInt(d, "side", -1);
                p.Rec.Sashes = Json.GetInt(d, "sashes", -1);
                p.FirstSeen = Json.ParseTime(Json.GetStr(d, "firstSeen"));
                p.Initial = Json.GetBool(d, "initial", false);
                p.Where = Json.GetStr(d, "where");
                p.Since = Json.ParseTime(Json.GetStr(d, "since"));
                p.EnteredBuffer = Json.ParseTime(Json.GetStr(d, "enteredBuffer"));
                p.Complete = Json.ParseTime(Json.GetStr(d, "complete"));
                p.CompletePlc = Json.GetStr(d, "completePlc");
                p.LeftBuffer = Json.ParseTime(Json.GetStr(d, "leftBuffer"));
                p.BufferLoc = Json.GetStr(d, "bufferLoc");
                p.Missing = Json.GetInt(d, "missing", 0);
                p.MissingSince = Json.ParseTime(Json.GetStr(d, "missingSince"));
                if (p.Missing > 0 && p.MissingSince == DateTime.MinValue) p.Missing = 0;
                foreach (object so in Json.GetList(d, "path"))
                {
                    var sd = so as Dictionary<string, object>;
                    if (sd != null) p.Path.Add(new PathStep(Json.GetStr(sd, "where"), Json.ParseTime(Json.GetStr(sd, "t"))));
                }
                st.Parts[scan] = p;
            }
        }

        /// <summary>Loads state.json text into the state (throws on unreadable JSON).</summary>
        public static void LoadState(string text, TrackerState st)
        {
            Dictionary<string, object> root = Parse(text);
            st.Seq = Json.GetLong(root, "seq", 0);
            st.EverPolled = Json.GetBool(root, "everPolled", false);
            object off;
            if (root.TryGetValue("plcOffsetSec", out off) && off != null && !(off is string) && !(off is bool))
            {
                try { st.PlcOffsetSec = Convert.ToDouble(off, System.Globalization.CultureInfo.InvariantCulture); } catch (Exception) { }
            }
            Dictionary<string, object> d = Json.GetObj(root, "states");
            if (d != null) foreach (KeyValuePair<string, object> kv in d) if (kv.Value is bool) st.States[kv.Key] = (bool)kv.Value;
            d = Json.GetObj(root, "counters");
            if (d != null) foreach (KeyValuePair<string, object> kv in d) st.Counters[kv.Key] = Json.GetLong(d, kv.Key, 0);
            d = Json.GetObj(root, "alarms");
            if (d != null) foreach (KeyValuePair<string, object> kv in d) st.Alarms[kv.Key] = Json.GetInt(d, kv.Key, 0);
            d = Json.GetObj(root, "fill");
            if (d != null)
            {
                st.FillPercent = Json.GetInt(d, "percent", -1);
                st.FillFree = Json.GetInt(d, "free", -1);
                st.FillParts = Json.GetInt(d, "parts", -1);
                st.FillElements = Json.GetInt(d, "elements", -1);
                st.FillTime = Json.ParseTime(Json.GetStr(d, "t"));
            }
            foreach (object k in Json.GetList(root, "completeKeys")) if (k != null) st.CompleteKeys.Add(k.ToString());
        }
    }
}
