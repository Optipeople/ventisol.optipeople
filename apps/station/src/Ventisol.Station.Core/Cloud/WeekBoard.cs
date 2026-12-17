namespace Ventisol.Station.Core.Cloud;

// Where an order stands, as its row shows it. Ready: every element done, not packed yet.
public enum WeekLineState { NotStarted, InProgress, Ready, Packed }

// One row of the "Ugens produktion" widget, as texts. Tag marks an order carried over from an earlier
// week ("Fra uge 50"), Share is the part of the bar filled (0 to 1).
public sealed record WeekLine(
    string Order,
    string Customer,
    string? Tag,
    string Percent,
    string Figure,
    string Status,
    double Share,
    WeekLineState State);

// The texts of the "Ugens produktion" widget, in Core so they can be tested. Danish, as on the screen.
public static class WeekBoard
{
    static readonly string[] Months = ["januar", "februar", "marts", "april", "maj", "juni", "juli", "august", "september", "oktober", "november", "december"];

    public static WeekLine Line(WeekOrder o)
    {
        var state = o.Status switch
        {
            WeekOrderStatus.Packed => WeekLineState.Packed,
            _ when o.Elements > 0 && o.Finished >= o.Elements => WeekLineState.Ready,
            WeekOrderStatus.InProgress => WeekLineState.InProgress,
            _ when o.Finished > 0 || o.CurrentStations.Count > 0 => WeekLineState.InProgress,
            _ => WeekLineState.NotStarted,
        };
        var packed = state == WeekLineState.Packed;
        string? tag = !o.CarriedOver || packed ? null
            : o.DeliveryDate is { } d ? $"Fra uge {WeekProgress.IsoWeek(d).Week}" : "Overført";
        var share = packed ? 1 : o.Elements > 0 ? Math.Clamp((double)o.Finished / o.Elements, 0, 1) : 0;
        return new WeekLine(
            o.OrderNo,
            o.Customer,
            tag,
            $"{(packed ? 100 : o.Percent)} %",
            o.Elements > 0 ? $"{o.Finished}/{o.Elements}" : "",
            Status(state, o.CurrentStations),
            share,
            state);
    }

    static string Status(WeekLineState state, IReadOnlyList<int> stations) => state switch
    {
        WeekLineState.Packed => "Pakket",
        WeekLineState.Ready => "Klar til pakning",
        WeekLineState.InProgress when stations.Count > 0 => Stations(stations),
        WeekLineState.InProgress => "I gang",
        _ => "Ikke startet",
    };

    // "St. 3", "St. 3, 5", "St. 3, 5, 7 +2".
    public static string Stations(IReadOnlyList<int> stations) =>
        "St. " + string.Join(", ", stations.Take(3)) + (stations.Count > 3 ? $" +{stations.Count - 3}" : "");

    public static string Title(int week) => $"UGENS PRODUKTION · UGE {week}";

    // "14.–18. december", "28. december – 1. januar"
    public static string Range(DateOnly start, DateOnly end)
    {
        if (end <= start) return $"{start.Day}. {Month(start)}";
        return start.Month == end.Month && start.Year == end.Year
            ? $"{start.Day}.–{end.Day}. {Month(end)}"
            : $"{start.Day}. {Month(start)} – {end.Day}. {Month(end)}";
    }

    static string Month(DateOnly d) => Months[d.Month - 1];

    // The week's elements done, in whole percent, rounded down: 100 only when all are.
    public static int Percent(WeekTotals t) => t.Elements > 0 ? (int)Math.Min(100, (long)t.Finished * 100 / t.Elements) : 0;

    public static double Share(WeekTotals t) => t.Elements > 0 ? Math.Clamp((double)t.Finished / t.Elements, 0, 1) : 0;

    // "312 af 540 elementer"
    public static string Elements(WeekTotals t) => $"{t.Finished} af {t.Elements} {(t.Elements == 1 ? "element" : "elementer")}";

    // "8 af 23 ordrer færdige"
    public static string Orders(WeekTotals t) => t.Orders == 1 ? $"{t.PackedOrders} af 1 ordre færdig" : $"{t.PackedOrders} af {t.Orders} ordrer færdige";

    // "+ 3 overført fra tidligere uger", under the orders line; null when none are carried over.
    public static string? Carried(WeekTotals t) => t.CarriedOver > 0 ? $"+ {t.CarriedOver} overført fra tidligere uger" : null;

    // How far through the working week (Monday 00:00 to Friday 24:00, this PC's time) now is, 0 to 1:
    // where the week's bar would be if the work went evenly. Before the week 0, after it 1.
    public static double Elapsed(DateTime now, DateOnly weekStart)
    {
        var start = weekStart.ToDateTime(TimeOnly.MinValue);
        return Math.Clamp((now - start).TotalDays / 5, 0, 1);
    }

    // Behind the even pace by more than this (a share of the week) is shown as behind.
    public const double BehindBy = 0.10;

    public static bool Behind(WeekTotals t, DateTime now, DateOnly weekStart) =>
        t.Elements > 0 && Share(t) < Elapsed(now, weekStart) - BehindBy;

    // ----- Fitting the list to the tile. Nothing pages or moves: packed orders fold into one line at the
    // bottom, the rows shrink (down to a minimum) until they fit, and what still does not fit is cut from
    // the end of the list (not started first, then in progress, carried over last) into one "+ 6 ikke
    // startet" line. Both lines count as rows.

    // Space: the height the rows have. Row: a row's normal height; MinRow: the least it may shrink to (all
    // in the same unit, pixels on the screen). Scale: the rows' height (and text) against normal, at most 1.
    public static WeekFit Fit(IReadOnlyList<WeekOrder> orders, double space, double row, double minRow)
    {
        var open = orders.Where(o => WeekProgress.Group(o) != 3).ToList();
        var packed = orders.Count - open.Count;
        var packedLine = packed == 0 ? null : packed == 1 ? "✓ 1 ordre pakket" : $"✓ {packed} ordrer pakket";
        var extra = packedLine is null ? 0 : 1;
        if (row <= 0 || double.IsNaN(row)) return new(open, null, packedLine, 1);
        minRow = Math.Clamp(double.IsNaN(minRow) ? row : minRow, row / 100, row);
        if (double.IsNaN(space)) space = double.PositiveInfinity;
        space = Math.Max(0, space);

        var room = (int)Math.Min(int.MaxValue, Math.Floor(space / minRow + 1e-9));
        var shown = open;
        string? rest = null;
        if (open.Count + extra > room)
        {
            var keep = Math.Max(0, room - extra - 1);
            var cut = open.Skip(keep).ToList();
            shown = open.Take(keep).ToList();
            rest = "+ " + string.Join(", ", cut.GroupBy(WeekProgress.Group).OrderBy(g => g.Key).Select(g => $"{g.Count()} {Kind(g.Key)}"));
        }
        var rows = shown.Count + (rest is null ? 0 : 1) + extra;
        var scale = rows == 0 ? 1 : Math.Clamp(space / rows / row, minRow / row, 1);
        return new(shown, rest, packedLine, scale);
    }

    static string Kind(int group) => group switch { 0 => "overført", 1 => "i gang", _ => "ikke startet" };
}

// What the list shows: the orders with a row each (in order), the line for the ones cut from the end
// ("+ 2 i gang, 6 ikke startet"), the line for the packed ones ("✓ 8 ordrer pakket"), and how far the
// rows are shrunk (Scale, 1 = normal).
public sealed record WeekFit(IReadOnlyList<WeekOrder> Shown, string? Rest, string? Packed, double Scale)
{
    public int Rows => Shown.Count + (Rest is null ? 0 : 1) + (Packed is null ? 0 : 1);
}
