using System.Globalization;
using System.Text.Json;

namespace Ventisol.Station.Core.Cloud;

public enum WeekOrderStatus { NotStarted, InProgress, Packed }

// One order planned for the week, as the portal's week-progress answer has it. Production week =
// delivery week; DeliveryDate is the Monday of it (null only for a packed order of unknown week).
// CarriedOver: its delivery week is before the week asked for, and it is not done yet.
public sealed record WeekOrder(
    string OrderNo,
    string Customer,
    DateOnly? DeliveryDate,
    int Elements,
    int Finished,
    int Remaining,
    int Percent,
    WeekOrderStatus Status,
    bool CarriedOver,
    IReadOnlyList<int> CurrentStations,
    DateTimeOffset? LastScanAt);

// The week's own orders only (due in the week, or packed in it). CarriedOver: how many of the rows are
// carried over from earlier weeks and left out of these figures.
public sealed record WeekTotals(int Orders, int Elements, int Finished, int PackedOrders, int CarriedOver = 0);

// The portal's GET api/station/week-progress, read without trusting its shape: missing fields are
// worked out from the others where they can be, unknown fields are ignored, and an order without a
// number is left out. Orders come sorted for the screen (Sorted), not as the server sent them.
public sealed record WeekProgress(
    int Year,
    int Week,
    DateOnly WeekStart,
    DateOnly WeekEnd,
    DateTimeOffset? GeneratedAt,
    WeekTotals Totals,
    IReadOnlyList<WeekOrder> Orders)
{
    // The week as the portal's uge parameter takes it: 2026-51.
    public static string Query(int year, int week) => $"{year:D4}-{week:D2}";

    public static (int Year, int Week) IsoWeek(DateTime date) => (ISOWeek.GetYear(date), ISOWeek.GetWeekOfYear(date));

    public static (int Year, int Week) IsoWeek(DateOnly date) => IsoWeek(date.ToDateTime(TimeOnly.MinValue));

    // Null when the text is not such an answer at all (not JSON, not an object).
    public static WeekProgress? Parse(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        JsonElement root;
        try { root = JsonDocument.Parse(json).RootElement.Clone(); }
        catch (JsonException) { return null; }
        if (root.ValueKind != JsonValueKind.Object) return null;

        var orders = root.Prop("orders") is { ValueKind: JsonValueKind.Array } list
            ? list.EnumerateArray().Select(ParseOrder).OfType<WeekOrder>().ToList()
            : [];

        var start = Date(root.Str("weekStart"));
        var year = root.Int("year");
        var week = root.Int("week");
        if ((year is null || week is null) && start is { } s) (year, week) = IsoWeek(s);
        // Neither the week nor its start: nothing says which week this is.
        if (year is not { } y || week is not { } w || w is < 1 or > 53) return null;
        start ??= TryMonday(y, w);
        if (start is null) return null;
        var end = Date(root.Str("weekEnd")) is { } e && e >= start ? e : start.Value.AddDays(4);

        // Missing totals are counted from the week's own orders: carried-over ones are rows, not part of the week.
        var hasTotals = root.Prop("totals") is { ValueKind: JsonValueKind.Object };
        var t = root.Prop("totals") ?? default;
        var own = orders.Where(IsOwn).ToList();
        var totals = new WeekTotals(
            NonNegative(t.Int("orders")) ?? own.Count,
            NonNegative(t.Int("elements")) ?? own.Sum(o => o.Elements),
            NonNegative(t.Int("finished")) ?? own.Sum(o => o.Finished),
            NonNegative(t.Int("packedOrders")) ?? own.Count(o => o.Status == WeekOrderStatus.Packed),
            // A portal from before carriedOver counted them in its totals: then none are apart.
            NonNegative(t.Int("carriedOver")) ?? (hasTotals ? 0 : orders.Count - own.Count));

        return new WeekProgress(y, w, start.Value, end, Moment(root.Str("generatedAt")), totals, Sorted(orders));
    }

    // One of the week's own orders: not carried over, or packed in the week.
    public static bool IsOwn(WeekOrder o) => !o.CarriedOver || o.Status == WeekOrderStatus.Packed;

    static DateOnly? TryMonday(int year, int week)
    {
        try { return DateOnly.FromDateTime(ISOWeek.ToDateTime(year, week, DayOfWeek.Monday)); }
        catch (ArgumentOutOfRangeException) { return null; }
    }

    static WeekOrder? ParseOrder(JsonElement o)
    {
        if (o.ValueKind != JsonValueKind.Object || o.Str("orderNo")?.Trim() is not { Length: > 0 } number) return null;
        var elements = NonNegative(Whole(o, "elements")) ?? 0;
        var finished = NonNegative(Whole(o, "finished")) ?? 0;
        if (elements > 0) finished = Math.Min(finished, elements);
        var remaining = NonNegative(Whole(o, "remaining")) ?? Math.Max(0, elements - finished);
        var stations = o.Prop("currentStations") is { ValueKind: JsonValueKind.Array } a
            ? a.EnumerateArray().Select(v => JsonRead.ToInt(JsonRead.Text(v))).OfType<int>().Where(n => n > 0).Distinct().Order().ToList()
            : [];
        var status = Status(o.Str("status")) ?? (finished > 0 || stations.Count > 0 ? WeekOrderStatus.InProgress : WeekOrderStatus.NotStarted);
        var percent = Whole(o, "percent") ?? (elements > 0 ? finished * 100 / elements : status == WeekOrderStatus.Packed ? 100 : 0);
        return new WeekOrder(
            number,
            o.Str("customer")?.Trim() ?? "",
            Date(o.Str("deliveryDate")),
            elements,
            finished,
            remaining,
            Math.Clamp(percent, 0, 100),
            status,
            o.Str("carriedOver") is { } c && (c.Equals("true", StringComparison.OrdinalIgnoreCase) || c == "1"),
            stations,
            Moment(o.Str("lastScanAt")));
    }

    // A count may come as 12, "12" or 12.0; a share like 57.5 is rounded down.
    static int? Whole(JsonElement e, string name) =>
        double.TryParse(e.Str(name), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) && double.IsFinite(d) && Math.Abs(d) < int.MaxValue
            ? (int)Math.Floor(d) : null;

    static int? NonNegative(int? n) => n is { } v ? Math.Max(0, v) : null;

    static WeekOrderStatus? Status(string? text) =>
        text?.Trim().Replace("_", "").Replace("-", "").Replace(" ", "").ToLowerInvariant() switch
        {
            "packed" => WeekOrderStatus.Packed,
            "inprogress" => WeekOrderStatus.InProgress,
            "notstarted" => WeekOrderStatus.NotStarted,
            _ => null,
        };

    // "2026-12-17", or a moment, which is taken as the day it is on this PC.
    static DateOnly? Date(string? text)
    {
        var t = text?.Trim();
        if (string.IsNullOrEmpty(t)) return null;
        if (DateOnly.TryParseExact(t, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var d)) return d;
        return Moment(t) is { } m ? DateOnly.FromDateTime(m.ToLocalTime().DateTime) : null;
    }

    static DateTimeOffset? Moment(string? text) =>
        DateTimeOffset.TryParse(text?.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var m) ? m : null;

    // ----- Order on the screen

    // Carried over first (the overdue ones), then in progress, then not started, then packed (done,
    // sunk to the bottom). Within each: by delivery date (none last), then by order number.
    public static int Group(WeekOrder o) => o.Status switch
    {
        WeekOrderStatus.Packed => 3,
        _ when o.CarriedOver => 0,
        WeekOrderStatus.InProgress => 1,
        _ => 2,
    };

    public static IReadOnlyList<WeekOrder> Sorted(IEnumerable<WeekOrder> orders) =>
        [.. orders.OrderBy(Group)
            .ThenBy(o => o.DeliveryDate is null)
            .ThenBy(o => o.DeliveryDate)
            .ThenBy(o => o.OrderNo, OrderNumbers)];

    // Order numbers as numbers when both are digits (9 before 10), else as text.
    public static readonly IComparer<string> OrderNumbers = Comparer<string>.Create((a, b) =>
    {
        if (a.All(char.IsAsciiDigit) && b.All(char.IsAsciiDigit))
        {
            var x = a.TrimStart('0');
            var y = b.TrimStart('0');
            return x.Length != y.Length ? x.Length.CompareTo(y.Length) : string.CompareOrdinal(x, y);
        }
        return string.Compare(a, b, StringComparison.OrdinalIgnoreCase);
    });
}
