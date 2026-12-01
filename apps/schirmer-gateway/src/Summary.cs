using System;
using System.Collections.Generic;
using System.IO;
using System.Text.RegularExpressions;

namespace OptipeopleCollector
{
    sealed class OrderStat
    {
        public DateTime First = DateTime.MaxValue;  // start of the first work credited to this order
        public DateTime Last = DateTime.MinValue;   // last label of the order, or its last bar being done
        public double Active;
        public readonly HashSet<int> Parts = new HashSet<int>();

        /// <summary>Extends the order's time span to cover a piece of work from..to.</summary>
        public void Touch(DateTime from, DateTime to)
        {
            if (from < First) First = from;
            if (to > Last) Last = to;
        }

        public void Merge(OrderStat o)
        {
            if (o.First < First) First = o.First;
            if (o.Last > Last) Last = o.Last;
            Active += o.Active;
            Parts.UnionWith(o.Parts);
        }

        public DateTime End { get { return Last; } }

        public long ElapsedSeconds
        {
            get
            {
                if (First == DateTime.MaxValue || Last == DateTime.MinValue || Last < First) return 0;
                return (long)Math.Round((Last - First).TotalSeconds);
            }
        }
    }

    sealed class LotStat
    {
        public DateTime First = DateTime.MaxValue;
        public DateTime Last = DateTime.MinValue;
        public double Active;
        public readonly HashSet<int> BarsRequested = new HashSet<int>();
        public readonly HashSet<int> BarsDone = new HashSet<int>();
        public readonly HashSet<int> Parts = new HashSet<int>();
        public readonly SortedDictionary<string, OrderStat> Orders = new SortedDictionary<string, OrderStat>(StringComparer.Ordinal);
        public readonly List<DateTime> DaysActive = new List<DateTime>();

        public OrderStat Order(string order)
        {
            string k = order ?? "";
            OrderStat s;
            if (!Orders.TryGetValue(k, out s)) { s = new OrderStat(); Orders[k] = s; }
            return s;
        }

        public void Merge(LotStat o)
        {
            if (o.First < First) First = o.First;
            if (o.Last > Last) Last = o.Last;
            Active += o.Active;
            BarsRequested.UnionWith(o.BarsRequested);
            BarsDone.UnionWith(o.BarsDone);
            Parts.UnionWith(o.Parts);
            foreach (KeyValuePair<string, OrderStat> kv in o.Orders) Order(kv.Key).Merge(kv.Value);
        }

        public long ElapsedSeconds
        {
            get { return First == DateTime.MaxValue || Last < First ? 0 : (long)Math.Round((Last - First).TotalSeconds); }
        }
    }

    sealed class DayStat
    {
        public DateTime First = DateTime.MaxValue;
        public DateTime Last = DateTime.MinValue;
        public double Active;
        public int BarsDone, PartsLabelled, Alarms, AutoStarts, AutoStops;
        public readonly Dictionary<string, LotStat> Lots = new Dictionary<string, LotStat>(StringComparer.Ordinal);

        public LotStat Lot(string lot)
        {
            LotStat s;
            if (!Lots.TryGetValue(lot, out s)) { s = new LotStat(); Lots[lot] = s; }
            return s;
        }
    }

    sealed class LotMeta
    {
        public DateTime Released = DateTime.MinValue; // first release in the window
        public DateTime Finished = DateTime.MinValue; // last "finished" by the operator
    }

    /// <summary>
    /// Calculates production time per lot and per customer order.
    ///
    /// Elapsed time = first production event to last production event.
    /// Active time  = the time between two consecutive production events (bar requested, bar done, part
    ///                labelled, across all lots) is credited to the lot of the later event, unless the gap
    ///                is longer than the idle limit, in which case it counts as idle and is dropped.
    /// Per order    = time ending in a part label goes to that part's customer order; time ending in a bar
    ///                event is shared between the orders that have parts on that bar, by number of parts.
    ///                An order's span runs from the start of its first credited work to its last label or
    ///                last bar done, so active time can never exceed elapsed time.
    /// </summary>
    static class Summary
    {
        static readonly Regex BatchRx = new Regex(@"^(.+?)_\d{8}_\d\d_\d\d_\d\d$", RegexOptions.Compiled);
        static readonly Dictionary<string, string> Written = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        const string GenMarker = "@@GENERATED@@";

        public static void WriteAll(Config cfg, Store store, LotMap lots)
        {
            List<Ev> all = store.All();
            var meta = new Dictionary<string, LotMeta>(StringComparer.Ordinal);
            SortedDictionary<DateTime, DayStat> days = Compute(all, lots, cfg.IdleLimitMinutes * 60.0, meta);
            foreach (DateTime d in store.Days.Keys)
                if (!days.ContainsKey(d)) days[d] = new DayStat();

            foreach (KeyValuePair<DateTime, DayStat> kv in days)
            {
                string text = DailyJson(cfg, kv.Key, kv.Value, lots);
                WriteIfChanged(Path.Combine(cfg.DailyDir, Json.Date(kv.Key) + ".json"), text, text);
            }

            string totals = TotalsJson(cfg, days, lots, meta);
            WriteIfChanged(cfg.TotalsFile, totals, totals.Replace(GenMarker, Json.Time(DateTime.Now)));
        }

        static SortedDictionary<DateTime, DayStat> Compute(List<Ev> all, LotMap lots, double idleSeconds, Dictionary<string, LotMeta> meta)
        {
            var days = new SortedDictionary<DateTime, DayStat>();
            // Only for lots whose order file is unknown: bar time waiting to be passed on to the order of the next label.
            var pending = new Dictionary<string, double>(StringComparer.Ordinal);
            var pendingFrom = new Dictionary<string, DateTime>(StringComparer.Ordinal);
            Ev prev = null;

            foreach (Ev e in all)
            {
                DateTime day = e.Time.Date;
                DayStat ds;
                if (!days.TryGetValue(day, out ds)) { ds = new DayStat(); days[day] = ds; }

                if (e.Type == T.Alarm) { ds.Alarms++; continue; }
                if (e.Type == T.AutoStart) { ds.AutoStarts++; continue; }
                if (e.Type == T.AutoStop) { ds.AutoStops++; continue; }
                if (e.Type == T.LotReleased || e.Type == T.LotFinished)
                {
                    if (string.IsNullOrEmpty(e.Lot)) continue;
                    LotMeta m;
                    if (!meta.TryGetValue(e.Lot, out m)) { m = new LotMeta(); meta[e.Lot] = m; }
                    if (e.Type == T.LotReleased && m.Released == DateTime.MinValue) m.Released = e.Time;
                    if (e.Type == T.LotFinished) m.Finished = e.Time;
                    continue;
                }
                if (!T.IsProduction(e.Type) || string.IsNullOrEmpty(e.Lot)) continue;

                double gap = prev == null ? -1 : (e.Time - prev.Time).TotalSeconds;
                double credit = gap > 0 && gap <= idleSeconds ? gap : 0;
                DateTime from = credit > 0 ? prev.Time : e.Time; // start of the work this event completes
                prev = e;

                if (e.Time < ds.First) ds.First = e.Time;
                if (e.Time > ds.Last) ds.Last = e.Time;
                ds.Active += credit;

                LotStat ls = ds.Lot(e.Lot);
                if (from < ls.First) ls.First = from;
                if (e.Time > ls.Last) ls.Last = e.Time;
                ls.Active += credit;
                LotInfo li = lots.Get(e.Lot);

                if (e.Type == T.PartLabelled)
                {
                    ds.PartsLabelled++;
                    ls.Parts.Add(e.Part);
                    string order = e.Order ?? "";
                    PartInfo pi;
                    if (li != null && li.Parts.TryGetValue(e.Part, out pi)) order = pi.Order ?? "";
                    OrderStat os = ls.Order(order);
                    os.Parts.Add(e.Part);
                    os.Touch(from, e.Time);
                    os.Active += credit;

                    double waiting;
                    if (pending.TryGetValue(e.Lot, out waiting))
                    {
                        os.Active += waiting;
                        os.Touch(pendingFrom[e.Lot], e.Time);
                        pending.Remove(e.Lot);
                        pendingFrom.Remove(e.Lot);
                    }
                }
                else
                {
                    if (e.Type == T.BarDone) { ds.BarsDone++; ls.BarsDone.Add(e.Bar); }
                    else ls.BarsRequested.Add(e.Bar);

                    Dictionary<string, int> onBar = null;
                    if (li != null) li.BarOrderParts.TryGetValue(e.Bar, out onBar);
                    if (onBar != null && onBar.Count > 0)
                    {
                        // Share the time between the orders that have parts on this bar.
                        int total = 0;
                        foreach (int n in onBar.Values) total += n;
                        foreach (KeyValuePair<string, int> o in onBar)
                        {
                            OrderStat os = ls.Order(o.Key);
                            os.Touch(from, e.Time);
                            os.Active += credit * o.Value / total;
                        }
                    }
                    else if (credit > 0)
                    {
                        double waiting;
                        pending.TryGetValue(e.Lot, out waiting);
                        pending[e.Lot] = waiting + credit;
                        if (!pendingFrom.ContainsKey(e.Lot)) pendingFrom[e.Lot] = from;
                    }
                }
            }

            // Bar time never followed by a label of that lot stays with the lot as "unassigned" (order null).
            foreach (KeyValuePair<string, double> lp in pending)
            {
                DateTime day = pendingFrom[lp.Key].Date;
                DayStat ds;
                if (!days.TryGetValue(day, out ds)) continue;
                OrderStat os = ds.Lot(lp.Key).Order("");
                os.Active += lp.Value;
            }

            return days;
        }

        static string Batch(string lot)
        {
            Match m = BatchRx.Match(lot);
            return m.Success ? m.Groups[1].Value : lot;
        }

        static List<KeyValuePair<string, LotStat>> SortedLots(Dictionary<string, LotStat> lots)
        {
            var list = new List<KeyValuePair<string, LotStat>>(lots);
            list.Sort(delegate(KeyValuePair<string, LotStat> a, KeyValuePair<string, LotStat> b)
            {
                int c = a.Value.First.CompareTo(b.Value.First);
                return c != 0 ? c : string.CompareOrdinal(a.Key, b.Key);
            });
            return list;
        }

        static void WriteOrders(JsonWriter w, LotStat ls, LotInfo li)
        {
            w.Name("orders").Arr();
            foreach (KeyValuePair<string, OrderStat> kv in ls.Orders)
            {
                OrderStat os = kv.Value;
                int planned = -1;
                if (li != null) { int c; planned = li.PartsPerOrder.TryGetValue(kv.Key, out c) ? c : 0; }
                w.Obj();
                w.Name("order");
                if (kv.Key.Length == 0) w.Null(); else w.Val(kv.Key);
                string commission = null;
                if (li != null) li.OrderCommission.TryGetValue(kv.Key, out commission);
                w.Prop("commission", commission);
                w.PropTime("start", os.First);
                w.PropTime("end", os.End);
                w.Prop("elapsedSeconds", os.ElapsedSeconds);
                w.Prop("activeSeconds", (long)Math.Round(os.Active));
                w.PropCount("partsPlanned", planned);
                w.Prop("partsLabelled", os.Parts.Count);
                w.EndObj();
            }
            w.EndArr();
        }

        static string DailyJson(Config cfg, DateTime day, DayStat ds, LotMap lots)
        {
            var w = new JsonWriter();
            w.Obj();
            w.Prop("schema", "optipeople.schirmer.daily/1");
            w.Prop("machine", cfg.MachineId);
            w.Prop("date", Json.Date(day));
            w.Prop("idleLimitMinutes", cfg.IdleLimitMinutes);
            w.Name("machineDay").Obj();
            w.PropTime("firstProductionEvent", ds.First);
            w.PropTime("lastProductionEvent", ds.Last);
            w.Prop("activeSeconds", (long)Math.Round(ds.Active));
            w.Prop("barsDone", ds.BarsDone);
            w.Prop("partsLabelled", ds.PartsLabelled);
            w.Prop("alarms", ds.Alarms);
            w.Prop("automaticStarts", ds.AutoStarts);
            w.Prop("automaticStops", ds.AutoStops);
            w.EndObj();
            w.Name("lots").Arr();
            foreach (KeyValuePair<string, LotStat> kv in SortedLots(ds.Lots))
            {
                LotStat ls = kv.Value;
                w.Obj();
                w.Prop("lot", kv.Key);
                w.Prop("batch", Batch(kv.Key));
                w.PropTime("start", ls.First);
                w.PropTime("end", ls.Last);
                w.Prop("elapsedSeconds", ls.ElapsedSeconds);
                w.Prop("activeSeconds", (long)Math.Round(ls.Active));
                w.Prop("barsRequested", ls.BarsRequested.Count);
                w.Prop("barsDone", ls.BarsDone.Count);
                w.Prop("partsLabelled", ls.Parts.Count);
                WriteOrders(w, ls, lots.Get(kv.Key));
                w.EndObj();
            }
            w.EndArr();
            w.EndObj();
            return w.ToString();
        }

        sealed class OrderTotal
        {
            public readonly OrderStat Stat = new OrderStat();
            public int PartsLabelled;
            public int PartsPlanned;
            public bool PlannedKnown = true;
            public string Commission;
            public readonly List<string> Lots = new List<string>();
        }

        static string TotalsJson(Config cfg, SortedDictionary<DateTime, DayStat> days, LotMap lots, Dictionary<string, LotMeta> meta)
        {
            var totalLots = new Dictionary<string, LotStat>(StringComparer.Ordinal);
            DateTime from = DateTime.MaxValue, to = DateTime.MinValue;
            foreach (KeyValuePair<DateTime, DayStat> d in days)
            {
                if (d.Key < from) from = d.Key;
                if (d.Key > to) to = d.Key;
                foreach (KeyValuePair<string, LotStat> kv in d.Value.Lots)
                {
                    LotStat t;
                    if (!totalLots.TryGetValue(kv.Key, out t)) { t = new LotStat(); totalLots[kv.Key] = t; }
                    t.Merge(kv.Value);
                    t.DaysActive.Add(d.Key);
                }
            }

            var orders = new SortedDictionary<string, OrderTotal>(StringComparer.Ordinal);
            var w = new JsonWriter();
            w.Obj();
            w.Prop("schema", "optipeople.schirmer.totals/1");
            w.Prop("machine", cfg.MachineId);
            w.Prop("generatedAt", GenMarker);
            w.Name("windowFrom"); if (from == DateTime.MaxValue) w.Null(); else w.Val(Json.Date(from));
            w.Name("windowTo"); if (to == DateTime.MinValue) w.Null(); else w.Val(Json.Date(to));
            w.Prop("idleLimitMinutes", cfg.IdleLimitMinutes);

            w.Name("lots").Arr();
            foreach (KeyValuePair<string, LotStat> kv in SortedLots(totalLots))
            {
                LotStat ls = kv.Value;
                LotInfo li = lots.Get(kv.Key);
                LotMeta m;
                meta.TryGetValue(kv.Key, out m);
                w.Obj();
                w.Prop("lot", kv.Key);
                w.Prop("batch", Batch(kv.Key));
                w.Prop("file", li != null ? li.File : null);
                w.PropTime("releasedAt", m != null ? m.Released : DateTime.MinValue);
                w.PropTime("finishedAt", m != null ? m.Finished : DateTime.MinValue);
                w.PropTime("start", ls.First);
                w.PropTime("end", ls.Last);
                w.Prop("elapsedSeconds", ls.ElapsedSeconds);
                w.Prop("activeSeconds", (long)Math.Round(ls.Active));
                w.Name("daysActive").Arr();
                foreach (DateTime d in ls.DaysActive) w.Val(Json.Date(d));
                w.EndArr();
                w.PropCount("barsPlanned", li != null ? li.Bars.Count : -1);
                w.Prop("barsRequested", ls.BarsRequested.Count);
                w.Prop("barsDone", ls.BarsDone.Count);
                w.PropCount("partsPlanned", li != null ? li.Parts.Count : -1);
                w.Prop("partsLabelled", ls.Parts.Count);
                WriteOrders(w, ls, li);
                w.EndObj();

                foreach (KeyValuePair<string, OrderStat> ok in ls.Orders)
                {
                    if (ok.Key.Length == 0) continue;
                    OrderTotal ot;
                    if (!orders.TryGetValue(ok.Key, out ot)) { ot = new OrderTotal(); orders[ok.Key] = ot; }
                    ot.Stat.First = ok.Value.First < ot.Stat.First ? ok.Value.First : ot.Stat.First;
                    ot.Stat.Last = ok.Value.Last > ot.Stat.Last ? ok.Value.Last : ot.Stat.Last;
                    ot.Stat.Active += ok.Value.Active;
                    ot.PartsLabelled += ok.Value.Parts.Count;
                    int planned;
                    if (li != null && li.PartsPerOrder.TryGetValue(ok.Key, out planned)) ot.PartsPlanned += planned;
                    else ot.PlannedKnown = false;
                    string commission;
                    if (ot.Commission == null && li != null && li.OrderCommission.TryGetValue(ok.Key, out commission)) ot.Commission = commission;
                    ot.Lots.Add(kv.Key);
                }
            }
            w.EndArr();

            w.Name("orders").Arr();
            foreach (KeyValuePair<string, OrderTotal> kv in orders)
            {
                OrderTotal ot = kv.Value;
                w.Obj();
                w.Prop("order", kv.Key);
                w.Prop("commission", ot.Commission);
                w.PropTime("start", ot.Stat.First);
                w.PropTime("end", ot.Stat.End);
                w.Prop("elapsedSeconds", ot.Stat.ElapsedSeconds);
                w.Prop("activeSeconds", (long)Math.Round(ot.Stat.Active));
                w.PropCount("partsPlanned", ot.PlannedKnown ? ot.PartsPlanned : -1);
                w.Prop("partsLabelled", ot.PartsLabelled);
                w.Name("lots").Arr();
                foreach (string l in ot.Lots) w.Val(l);
                w.EndArr();
                w.EndObj();
            }
            w.EndArr();
            w.EndObj();
            return w.ToString();
        }

        /// <summary>Writes a file only when its content changed, so an idle machine causes no disk writes.</summary>
        static void WriteIfChanged(string path, string compare, string actual)
        {
            string last;
            if (Written.TryGetValue(path, out last) && last == compare) return;
            Io.WriteAtomic(path, actual);
            Written[path] = compare;
        }
    }
}
