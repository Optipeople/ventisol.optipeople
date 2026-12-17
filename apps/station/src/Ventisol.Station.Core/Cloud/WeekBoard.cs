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

    // Paging a list that does not fit: how many pages, and the rows on the given page (wrapped round).
    public static (int Pages, int Start, int Count) Page(int total, int perPage, int page)
    {
        if (total <= 0) return (1, 0, 0);
        perPage = Math.Max(1, perPage);
        var pages = (total + perPage - 1) / perPage;
        var p = ((page % pages) + pages) % pages;
        var start = p * perPage;
        return (pages, start, Math.Min(perPage, total - start));
    }
}
