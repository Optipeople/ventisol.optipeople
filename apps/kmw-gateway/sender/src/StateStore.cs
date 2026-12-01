using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Web.Script.Serialization;

namespace OptipeopleKmw.Sender
{
    /// <summary>
    /// state.json: where the sender is in the collector's event files, which outbox commit belongs to it, and the
    /// whole part model and counters, so a restart continues without reading old event files again.
    /// Written atomically after every prepare step that produced something.
    /// </summary>
    /// <summary>
    /// The sender's own state file cannot be used (not a transient read error). Fatal on purpose: starting over from
    /// the first event instead would drop or repeat counts. A person fixes or removes the file (see README).
    /// </summary>
    sealed class CorruptStateException : Exception
    {
        public CorruptStateException(string file, string detail)
            : base(file + " in the sender's state folder is unreadable (" + detail + "). The sender stops instead of starting over from the " +
                   "first event (that would drop or repeat counts). Restore or remove the file (see sender README, Files).") { }
    }

    static class StateStore
    {
        public const int Version = 1;

        public static string ToJson(Generator g, EventTail tail, long commit)
        {
            var w = new JsonWriter();
            w.Obj();
            w.Prop("version", Version);
            w.Prop("commit", commit);
            w.Name("tail").Obj();
            w.Name("file"); if (tail.File == null) w.Null(); else w.Val(tail.File);
            w.Prop("offset", tail.Offset);
            w.Prop("lastSeq", tail.LastSeq);
            w.Name("earlier").Obj();
            foreach (KeyValuePair<string, long> kv in tail.Earlier) w.Prop(kv.Key, kv.Value);
            w.EndObj();
            w.EndObj();

            w.Prop("seq", g.Seq);
            w.Prop("pcOffsetSec", g.PcOffsetSec);
            w.Name("pcOffsetMeasured"); if (g.PcOffsetMeasuredUtc == DateTime.MinValue) w.Null(); else w.Val(Times.Iso(g.PcOffsetMeasuredUtc));
            T(w, "clock", g.Clock);
            w.Name("nextSnapshot"); if (g.NextSnapshotUtc == DateTime.MinValue) w.Null(); else w.Val(Times.Iso(g.NextSnapshotUtc));
            w.Prop("running", g.Running);
            w.Prop("runningSent", g.RunningSent);
            w.Prop("fillPercent", g.FillPercent);
            w.Prop("fillFree", g.FillFree);
            w.Prop("synced", g.Synced);
            w.Prop("slot", g.Slot);
            w.Name("cnt").Arr();
            for (int i = 0; i < g.Cnt.Length; i++) { w.Obj(); w.Prop("n", g.Cnt[i]); T(w, "last", g.CntLast[i]); w.EndObj(); }
            w.EndArr();
            w.Name("totals").Obj();
            foreach (KeyValuePair<string, long> kv in g.Totals) w.Prop(kv.Key, kv.Value);
            w.EndObj();
            w.Name("lastCounter").Obj();
            foreach (KeyValuePair<string, DateTime> kv in g.LastCounterUtc) w.Prop(kv.Key, Times.Iso(kv.Value));
            w.EndObj();
            w.Name("states").Obj();
            foreach (KeyValuePair<string, bool> kv in g.States) w.Prop(kv.Key, kv.Value);
            w.EndObj();
            w.Name("completed").Arr();
            foreach (string el in g.CompletedOrder) { w.Obj(); w.Prop("e", el); T(w, "t", g.Completed[el]); w.EndObj(); }
            w.EndArr();

            var parts = new List<KPart>(g.Parts.Values);
            parts.Sort(delegate(KPart a, KPart b) { return string.CompareOrdinal(a.Scan, b.Scan); });
            w.Name("parts").Arr();
            foreach (KPart p in parts)
            {
                w.Obj();
                w.Prop("scan", p.Scan);
                w.Prop("element", p.Element);
                w.Prop("order", p.Order);
                w.Prop("pos", p.Pos);
                w.Prop("func", p.Func);
                w.Prop("h", p.H);
                w.Prop("w", p.W);
                T(w, "firstSeen", p.FirstSeen);
                w.Prop("initial", p.Initial);
                w.Prop("where", p.Where);
                w.Prop("lastLoc", p.LastLoc);
                T(w, "enteredBuffer", p.EnteredBuffer);
                T(w, "leftBuffer", p.LeftBuffer);
                T(w, "arrivedStation", p.ArrivedStation);
                T(w, "leftLine", p.LeftLine);
                T(w, "complete", p.Complete);
                w.Prop("station", p.Station);
                w.Prop("initialInBuffer", p.InitialInBuffer);
                w.Prop("bufferSeen", p.BufferSeen);
                w.Prop("gone", p.Gone);
                T(w, "lastRowAsOf", p.LastRowAsOf);
                w.Name("path").Arr();
                foreach (Step s in p.Path)
                {
                    w.Obj();
                    w.Prop("where", s.Where);
                    T(w, "t", s.T);
                    if (!s.Known) w.Prop("known", false);
                    w.EndObj();
                }
                w.EndArr();
                w.EndObj();
            }
            w.EndArr();
            w.EndObj();
            return w.ToString();
        }

        static void T(JsonWriter w, string name, DateTimeOffset? t)
        {
            w.Name(name);
            if (!t.HasValue || t.Value == DateTimeOffset.MinValue) w.Null();
            else w.Val(Times.Full(t.Value));
        }

        /// <summary>
        /// Fills a fresh generator and tail from state.json text; returns the commit number. Throws CorruptStateException
        /// when the text is not a usable state.json (the caller must not continue from the start instead).
        /// </summary>
        public static long Load(string text, Generator g, EventTail tail)
        {
            try { return LoadInner(text, g, tail); }
            catch (CorruptStateException) { throw; }
            catch (Exception ex) { throw new CorruptStateException("state.json", ex.Message); }
        }

        static long LoadInner(string text, Generator g, EventTail tail)
        {
            var js = new JavaScriptSerializer();
            js.MaxJsonLength = int.MaxValue;
            var d = js.Deserialize<Dictionary<string, object>>(text);
            if (d == null) throw new CorruptStateException("state.json", "empty");
            if (Json.GetInt(d, "version", 0) != Version) throw new CorruptStateException("state.json", "unknown version " + Json.GetInt(d, "version", 0));
            long commit = Json.GetLong(d, "commit", 0);
            var t = Json.GetObj(d, "tail");
            if (t == null) throw new CorruptStateException("state.json", "no tail position");
            tail.File = Json.GetStr(t, "file");
            tail.Offset = Json.GetLong(t, "offset", 0);
            tail.LastSeq = Json.GetLong(t, "lastSeq", 0);
            var early = Json.GetObj(t, "earlier");
            if (early != null)
                foreach (KeyValuePair<string, object> kv in early)
                    tail.Earlier[kv.Key] = Convert.ToInt64(kv.Value, CultureInfo.InvariantCulture);

            g.Seq = Json.GetLong(d, "seq", 0);
            g.PcOffsetSec = ReadOffset(d);
            DateTimeOffset? pm = Tm(d, "pcOffsetMeasured");
            g.PcOffsetMeasuredUtc = pm.HasValue ? pm.Value.UtcDateTime : DateTime.MinValue;
            g.Clock = Tm(d, "clock") ?? DateTimeOffset.MinValue;
            DateTimeOffset? ns = Tm(d, "nextSnapshot");
            g.NextSnapshotUtc = ns.HasValue ? ns.Value.UtcDateTime : DateTime.MinValue;
            g.Running = Json.GetInt(d, "running", -1);
            g.RunningSent = Json.GetInt(d, "runningSent", -1);
            g.FillPercent = Json.GetInt(d, "fillPercent", -1);
            g.FillFree = Json.GetInt(d, "fillFree", -1);
            g.Synced = Json.GetBool(d, "synced", false);
            g.Slot = Json.GetLong(d, "slot", -1);
            List<object> cnt = Json.GetList(d, "cnt");
            for (int i = 0; i < g.Cnt.Length && i < cnt.Count; i++)
            {
                var c = cnt[i] as Dictionary<string, object>;
                g.Cnt[i] = Json.GetInt(c, "n", 0);
                g.CntLast[i] = Tm(c, "last") ?? DateTimeOffset.MinValue;
            }
            var tot = Json.GetObj(d, "totals");
            if (tot != null)
                foreach (KeyValuePair<string, object> kv in tot)
                {
                    try { g.Totals[kv.Key] = Convert.ToInt64(kv.Value, CultureInfo.InvariantCulture); } catch (Exception) { }
                }
            var lc = Json.GetObj(d, "lastCounter");
            if (lc != null)
                foreach (KeyValuePair<string, object> kv in lc)
                {
                    DateTimeOffset x;
                    if (Times.TryParse(Convert.ToString(kv.Value, CultureInfo.InvariantCulture), out x)) g.LastCounterUtc[kv.Key] = x.UtcDateTime;
                }
            var st = Json.GetObj(d, "states");
            if (st != null) foreach (KeyValuePair<string, object> kv in st) g.States[kv.Key] = KEvent.Truthy(kv.Value);
            foreach (object o in Json.GetList(d, "completed"))
            {
                var c = o as Dictionary<string, object>;
                string el = Json.GetStr(c, "e");
                DateTimeOffset? ct = Tm(c, "t");
                if (string.IsNullOrEmpty(el) || !ct.HasValue || g.Completed.ContainsKey(el)) continue;
                g.Completed[el] = ct.Value;
                g.CompletedOrder.Add(el);
            }
            foreach (object o in Json.GetList(d, "parts"))
            {
                var pd = o as Dictionary<string, object>;
                if (pd == null) continue;
                var p = new KPart();
                p.Scan = Json.GetStr(pd, "scan");
                if (string.IsNullOrEmpty(p.Scan)) continue;
                p.Element = Json.GetStr(pd, "element") ?? "";
                p.Order = Json.GetStr(pd, "order") ?? "";
                p.Pos = Json.GetStr(pd, "pos") ?? "";
                p.Func = Json.GetInt(pd, "func", -1);
                p.H = Json.GetInt(pd, "h", -1);
                p.W = Json.GetInt(pd, "w", -1);
                p.FirstSeen = Tm(pd, "firstSeen") ?? DateTimeOffset.MinValue;
                p.Initial = Json.GetBool(pd, "initial", false);
                p.Where = Json.GetStr(pd, "where");
                p.LastLoc = Json.GetStr(pd, "lastLoc");
                p.EnteredBuffer = Tm(pd, "enteredBuffer");
                p.LeftBuffer = Tm(pd, "leftBuffer");
                p.ArrivedStation = Tm(pd, "arrivedStation");
                p.LeftLine = Tm(pd, "leftLine");
                p.Complete = Tm(pd, "complete");
                p.Station = Json.GetInt(pd, "station", 0);
                p.InitialInBuffer = Json.GetBool(pd, "initialInBuffer", false);
                p.BufferSeen = Json.GetBool(pd, "bufferSeen", false);
                p.Gone = Json.GetBool(pd, "gone", false);
                p.LastRowAsOf = Tm(pd, "lastRowAsOf") ?? DateTimeOffset.MinValue;
                foreach (object so in Json.GetList(pd, "path"))
                {
                    var sd = so as Dictionary<string, object>;
                    if (sd == null) continue;
                    p.Path.Add(new Step { Where = Json.GetStr(sd, "where"), T = Tm(sd, "t") ?? DateTimeOffset.MinValue, Known = Json.GetBool(sd, "known", true) });
                }
                g.Parts[p.Scan] = p;
            }
            return commit;
        }

        /// <summary>pcOffsetSec from a parsed state.json (0 when absent).</summary>
        public static double ReadOffset(Dictionary<string, object> d)
        {
            object v;
            if (d == null || !d.TryGetValue("pcOffsetSec", out v) || v == null) return 0;
            try { return Convert.ToDouble(v, CultureInfo.InvariantCulture); } catch (Exception) { return 0; }
        }

        static DateTimeOffset? Tm(Dictionary<string, object> d, string key)
        {
            DateTimeOffset t;
            if (Times.TryParse(Json.GetStr(d, key), out t)) return t;
            return null;
        }

        public static void Save(SenderConfig cfg, Generator g, EventTail tail, long commit)
        {
            Io.WriteAtomic(cfg.StateFile, ToJson(g, tail, commit));
        }
    }
}
