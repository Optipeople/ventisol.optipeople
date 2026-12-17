namespace Ventisol.Station.Core;

// One pass of an element at a station: from its In to its Out.
public readonly record struct Pass(DateTimeOffset From, DateTimeOffset To)
{
    public TimeSpan Length => To - From;
}

// One element done at one station: scanned in, then out. EndEvent: the Event of the row that ended
// it (Scan for an ordinary Out). One stopped at shift end (ShiftEnd) is done like any other.
// At a Session station a pause makes one element several passes (an Out with Pause, an In with
// Resume): they are one record, a chain (docs/plan-scan-commands.md §7.5). Start is its first In,
// End its last Out, Passes its passes, and Active their sum, the pauses left out. Passes is null
// for a record of one pass (every Enkel record), so Active is then End - Start.
public sealed record WorkRecord(StationConfig Station, Barcode Barcode, DateTimeOffset Start, DateTimeOffset End,
    ScanEventKind EndEvent = ScanEventKind.Scan)
{
    // From the first In to the last Out, a pause included.
    public TimeSpan Duration => End - Start;

    // The passes of a chain, oldest first; null for one pass.
    public IReadOnlyList<Pass>? Passes { get; init; }

    // The time worked: the passes' sum.
    public TimeSpan Active => Passes is { } p ? p.Aggregate(TimeSpan.Zero, (t, x) => t + x.Length) : Duration;

    // Each pass as worked time, for the union of a station's busy time.
    public IEnumerable<Pass> Worked => Passes ?? [new Pass(Start, End)];

    // Stopped at shift end, not scanned out (docs/plan-shift-end.md).
    public bool AutoStopped => EndEvent == ScanEventKind.ShiftEnd;

    // A check-out at a Pakning station (docs/plan-packing-checklist.md §5): a moment, not a measured
    // time. It counts as an element done, but not in an average time per element.
    public bool IsCheckout => EndEvent == ScanEventKind.CheckedOut;

    // A chain made of passes: Start the first's From, End the last's To. One pass is a plain record.
    public static WorkRecord Chain(StationConfig station, Barcode barcode, IReadOnlyList<Pass> passes, ScanEventKind endEvent) =>
        new(station, barcode, passes[0].From, passes[^1].To, endEvent) { Passes = passes.Count > 1 ? passes : null };

    public bool Equals(WorkRecord? other) =>
        other is not null && Station == other.Station && Barcode == other.Barcode && Start == other.Start && End == other.End
        && EndEvent == other.EndEvent && (Passes ?? []).SequenceEqual(other.Passes ?? []);

    public override int GetHashCode() => HashCode.Combine(Station, Barcode, Start, End, EndEvent);
}

// An order as the scans show it: where it is being worked on now, else the station it was last scanned out at.
// No "packed" or "done" status: without the order's element count from 3E the scans can't tell that, and a guess
// (e.g. "through packing and nothing in progress") shows an order as packed the moment it is closed at a station.
public sealed record OrderLine(int Order, int Elements, TimeSpan Total, IReadOnlyList<string> ActiveAt, DateTimeOffset LastSeen, string? LastStation);

public sealed record Kpis(int Elements, TimeSpan? AverageTime, int StationsBusy, int Stations, int OrdersAtPacking);

public sealed record StationLine(StationConfig Station, int Done, TimeSpan? Average, double Utilization);

// What the operators' report view shows, worked out from the finished work and what runs now.
// Time on an element that is still in progress counts up to now. A record's time is its Active
// time: at a Session station the passes of a chain, the pauses left out, and a chain counts once.
// An element on pause (Session) counts its time so far, and shows where it waits.
public static class DayReport
{
    // Orders seen today, most recent first. Each element in progress counts, also several at one
    // station, each with its own wall-clock time; one on pause with its time before the pause.
    public static IReadOnlyList<OrderLine> Orders(IEnumerable<WorkRecord> done, IEnumerable<StationState> stations, DateTimeOffset now)
    {
        var all = stations.ToList();
        var active = all.SelectMany(s => s.Active.Select(a => (s.Station, a.Barcode, Time: a.Elapsed(now)))).ToList();
        var paused = all.SelectMany(s => s.Paused.Select(p => (s.Station, p.Barcode, Time: p.Before, p.At))).ToList();
        var finished = done.ToList();

        return finished.Select(r => r.Barcode.Order)
            .Concat(active.Select(a => a.Barcode.Order))
            .Concat(paused.Select(p => p.Barcode.Order))
            .Distinct()
            .Select(order =>
            {
                var mine = finished.Where(r => r.Barcode.Order == order).ToList();
                var here = active.Where(a => a.Barcode.Order == order).ToList();
                var waiting = paused.Where(p => p.Barcode.Order == order).ToList();
                var total = mine.Aggregate(TimeSpan.Zero, (t, r) => t + r.Active)
                          + here.Aggregate(TimeSpan.Zero, (t, a) => t + a.Time)
                          + waiting.Aggregate(TimeSpan.Zero, (t, p) => t + p.Time);
                var lastSeen = here.Count > 0 ? now : mine.Select(r => r.End).Concat(waiting.Select(p => p.At)).Max();
                var last = mine.MaxBy(r => r.End)?.Station.Label;
                var at = here.Select(a => a.Station.Label).Distinct().ToList();
                at.AddRange(waiting.Select(p => p.Station.Label).Distinct().Where(n => !at.Contains(n)).Select(n => $"{n} (pause)"));
                return new OrderLine(order, mine.Select(r => r.Barcode.Raw).Distinct().Count(), total, at, lastSeen, last);
            })
            .OrderByDescending(o => o.LastSeen)
            .ToList();
    }

    // Where an order is, as a short line: the stations working on it now, else the station it was last scanned out at.
    public static string Where(OrderLine o) =>
        o.ActiveAt.Count > 0 ? string.Join(", ", o.ActiveAt) : o.LastStation is { } s ? $"Sidst ved {s}" : "Venter";

    // The day in four numbers: elements worked on, average time per element at a station,
    // stations working now, and orders scanned out at a packing station (a count of scans, not a claim they're packed).
    // A check-out (Pakning) counts as an element and at packing, but not in the average: it has no time.
    public static Kpis Totals(IEnumerable<WorkRecord> done, IEnumerable<StationState> stations, DateTimeOffset now)
    {
        var finished = done.ToList();
        var all = stations.ToList();
        var elements = finished.Select(r => r.Barcode.Raw)
            .Concat(all.SelectMany(s => s.Active).Select(a => a.Barcode.Raw))
            .Concat(all.SelectMany(s => s.Paused).Select(p => p.Barcode.Raw)).Distinct().Count();
        var timed = finished.Where(r => !r.IsCheckout).ToList();
        TimeSpan? average = timed.Count > 0 ? timed.Aggregate(TimeSpan.Zero, (t, r) => t + r.Active) / timed.Count : null;
        var atPacking = finished.Where(r => r.Station.Kind == StationKind.Packing).Select(r => r.Barcode.Order).Distinct().Count();
        return new Kpis(elements, average, all.Count(s => s.IsBusy), all.Count, atPacking);
    }

    // Per station: elements done, average time per element, and how much of the day so far
    // it has been working. The day so far starts at the first scan inside today (local midnight of
    // now unless given): an element counts from its scan in, or from its scan out when it was
    // scanned in before today (from now, when it is still in progress). Only the time worked since
    // that first scan counts. So one element left in over night neither stretches the day back to
    // midnight for every station nor gets the night as work. Time with several elements in progress
    // at once (a station with "Max i gang" above 1) counts once: the union of the elements' times,
    // not their sum; a pause (Session) is no work. The average is of the elements' whole time; a
    // check-out (Pakning) counts as done but is left out of it.
    public static IReadOnlyList<StationLine> Stations(IEnumerable<WorkRecord> done, IEnumerable<StationState> stations, DateTimeOffset now, DateTimeOffset? today = null)
    {
        var finished = done.ToList();
        var all = stations.ToList();
        var midnight = today ?? Cloud.CloudSync.Midnight(now);
        // An element in progress or on pause, from the first In of its chain.
        static DateTimeOffset First(ActiveElement a) => a.Earlier.Count > 0 ? a.Earlier[0].From : a.Since;
        var scans = finished.Select(r => r.Start >= midnight ? r.Start : r.End)
            .Concat(all.SelectMany(s => s.Active).Select(a => First(a) >= midnight ? First(a) : now))
            .Concat(all.SelectMany(s => s.Paused).Select(p => First(p.Element) >= midnight ? First(p.Element) : p.At >= midnight ? p.At : now)).ToList();
        var first = scans.Count > 0 ? Later(scans.Min(), midnight) : now;
        var day = Positive(now - first);

        return all.Select(s =>
        {
            var mine = finished.Where(r => r.Station.Number == s.Station.Number).ToList();
            var busy = Union(mine.SelectMany(r => r.Worked)
                .Concat(s.Active.SelectMany(a => a.PassesTo(now)))
                .Concat(s.Paused.SelectMany(p => p.Passes))
                .Select(p => (Later(p.From, first), p.To)));
            var timed = mine.Where(r => !r.IsCheckout).ToList();
            TimeSpan? average = timed.Count > 0 ? timed.Aggregate(TimeSpan.Zero, (t, r) => t + r.Active) / timed.Count : null;
            var utilization = day > TimeSpan.Zero ? Math.Clamp(busy / day, 0, 1) : 0;
            return new StationLine(s.Station, mine.Count, average, utilization);
        }).ToList();
    }


    // The time covered by the intervals, overlaps counted once. Empty or reversed ones add nothing.
    static TimeSpan Union(IEnumerable<(DateTimeOffset From, DateTimeOffset To)> intervals)
    {
        var total = TimeSpan.Zero;
        DateTimeOffset? from = null, to = null;
        foreach (var (f, t) in intervals.Where(i => i.To > i.From).OrderBy(i => i.From))
        {
            if (to is { } end && f <= end)
            {
                if (t > end) to = t;
                continue;
            }
            if (from is { } a && to is { } b) total += b - a;
            (from, to) = (f, t);
        }
        if (from is { } x && to is { } y) total += y - x;
        return total;
    }

    static DateTimeOffset Later(DateTimeOffset a, DateTimeOffset b) => a > b ? a : b;

    static TimeSpan Positive(TimeSpan t) => t > TimeSpan.Zero ? t : TimeSpan.Zero;
}
