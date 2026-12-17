using System.Globalization;
using System.Text.Json;

namespace Ventisol.Station.Core.Cloud;

// Why an order is on the "Bagud" list: its deadline passed (Late), its forecast lands after it (AtRisk),
// or it is carried over from an earlier week (CarriedOver).
public enum BehindState { Late, AtRisk, CarriedOver }

// Last full ISO week: elements planned (due in it) against elements finished in it, and the planned orders
// not packed by its Sunday. Capacity: the portal's estimate for the week; null when it has none.
public sealed record BehindLastWeek(
    int Year, int Week, DateOnly WeekStart, DateOnly WeekEnd, bool Reliable,
    double? Capacity, int Finished, int Planned, int PlannedOrders, int MissedOrders, bool Behind);

// This week so far: elements still to make against the capacity left in the week's shift time, and the
// orders late, at risk or carried over now.
public sealed record BehindThisWeek(
    int Year, int Week, DateOnly WeekStart, DateOnly WeekEnd, bool Reliable,
    double? Capacity, double? RemainingCapacity, int Load, int Finished, bool OverCapacity,
    int Late, int AtRisk, int CarriedOver);

public sealed record BehindOrder(
    string OrderNo, string Customer, BehindState State, int? DeliveryWeek, int? DaysLate,
    int Elements, int Remaining, int Percent, string? Station, bool CarriedOver);

// One row's texts for the screen.
public sealed record BehindLine(string Order, string Customer, string Week, string Lateness, string Progress, string Station, BehindState State);

// The portal's GET api/station/behind ("Bagud"), read without trusting its shape: unknown fields are
// ignored, a missing count reads as 0, a missing flag is worked out from the figures where it can be, and
// an order without a number is left out. OrdersTotal: how many orders there were, of which the portal
// sent Orders (the most critical first).
public sealed record Behind(
    DateTimeOffset? GeneratedAt,
    bool CapacityEstimated,
    BehindLastWeek LastWeek,
    BehindThisWeek ThisWeek,
    IReadOnlyList<BehindOrder> Orders,
    int OrdersTotal,
    int LeftOutUnreliable)
{
    public const string Path = "api/station/behind";

    public static Task<PortalResult<Behind>> FetchAsync(OptiCloudClient? client, string? portalBaseUrl, CancellationToken ct = default) =>
        PortalClient.GetAsync(client, portalBaseUrl, Path, Parse, ct);

    // Nothing late, at risk or carried over, and this week's load within its capacity.
    public bool IsCalm => ThisWeek.Late == 0 && ThisWeek.AtRisk == 0 && ThisWeek.CarriedOver == 0 && !ThisWeek.OverCapacity && OrdersTotal == 0;

    // ----- Reading

    // Null when the text is not such an answer at all (not JSON, not an object, no weeks).
    public static Behind? Parse(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        JsonElement root;
        try { root = JsonDocument.Parse(json).RootElement.Clone(); }
        catch (JsonException) { return null; }
        if (root.ValueKind != JsonValueKind.Object) return null;
        if (root.Prop("lastWeek") is not { ValueKind: JsonValueKind.Object } l || root.Prop("thisWeek") is not { ValueKind: JsonValueKind.Object } t) return null;
        if (Week(l) is not { } lw || Week(t) is not { } tw) return null;

        var planned = Count(l, "plannedElements");
        var lastFinished = Count(l, "finishedElements");
        var last = new BehindLastWeek(lw.Year, lw.Week, lw.Start, lw.End, Flag(l, "reliable") ?? true,
            Number(l, "capacityElements"), lastFinished, planned, Count(l, "plannedOrders"), Count(l, "missedOrders"),
            Flag(l, "behind") ?? lastFinished < planned);

        var load = Count(t, "loadElements");
        var remainingCap = Number(t, "remainingCapacityElements");
        var orders = root.Prop("orders") is { ValueKind: JsonValueKind.Array } a
            ? a.EnumerateArray().Select(ParseOrder).OfType<BehindOrder>().ToList()
            : [];
        var late = Whole(t, "late") ?? orders.Count(o => o.State == BehindState.Late);
        var risk = Whole(t, "atRisk") ?? orders.Count(o => o.State == BehindState.AtRisk);
        var carried = Whole(t, "carriedOver") ?? orders.Count(o => o.CarriedOver);
        var now = new BehindThisWeek(tw.Year, tw.Week, tw.Start, tw.End, Flag(t, "reliable") ?? true,
            Number(t, "capacityElements"), remainingCap, load, Count(t, "finishedElements"),
            Flag(t, "overCapacity") ?? (remainingCap is { } rc && load > rc),
            Math.Max(0, late), Math.Max(0, risk), Math.Max(0, carried));

        return new Behind(Moment(root.Str("generatedAt")), Flag(root, "capacityEstimated") ?? false, last, now, orders,
            Math.Max(orders.Count, Count(root, "ordersTotal")), Count(root, "leftOutUnreliable"));
    }

    static (int Year, int Week, DateOnly Start, DateOnly End)? Week(JsonElement e)
    {
        var start = Date(e.Str("weekStart"));
        int? year = e.Int("year"), week = e.Int("week");
        if ((year is null || week is null) && start is { } s)
            (year, week) = (ISOWeek.GetYear(s.ToDateTime(TimeOnly.MinValue)), ISOWeek.GetWeekOfYear(s.ToDateTime(TimeOnly.MinValue)));
        if (year is not { } y || week is not { } w || w is < 1 or > 53) return null;
        if (start is null)
        {
            try { start = DateOnly.FromDateTime(ISOWeek.ToDateTime(y, w, DayOfWeek.Monday)); }
            catch (ArgumentOutOfRangeException) { return null; }
        }
        var end = Date(e.Str("weekEnd")) is { } x && x >= start ? x : start.Value.AddDays(6);
        return (y, w, start.Value, end);
    }

    static BehindOrder? ParseOrder(JsonElement o)
    {
        if (o.ValueKind != JsonValueKind.Object || o.Str("orderNo")?.Trim() is not { Length: > 0 } number) return null;
        var state = o.Str("state")?.Trim().ToLowerInvariant() switch
        {
            "late" => BehindState.Late,
            "at_risk" or "atrisk" => BehindState.AtRisk,
            "carried_over" or "carriedover" => BehindState.CarriedOver,
            _ => (BehindState?)null,
        };
        if (state is null) return null;
        var elements = Count(o, "elements");
        var remaining = Whole(o, "remaining") is { } r ? Math.Clamp(r, 0, Math.Max(r, elements)) : elements;
        var percent = Whole(o, "percent") ?? (elements > 0 ? (elements - remaining) * 100 / elements : 0);
        var carried = Flag(o, "carriedOver") ?? state == BehindState.CarriedOver;
        return new BehindOrder(number, o.Str("customer")?.Trim() ?? "", state.Value, Whole(o, "deliveryWeek") is { } w and >= 1 and <= 53 ? w : null,
            Whole(o, "daysLate") is { } d && d > 0 ? d : null, elements, remaining, Math.Clamp(percent, 0, 100),
            o.Str("station")?.Trim() is { Length: > 0 } s ? s : null, carried);
    }

    static int? Whole(JsonElement e, string name) =>
        double.TryParse(e.Str(name), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) && double.IsFinite(d) && Math.Abs(d) < int.MaxValue
            ? (int)Math.Floor(d) : null;

    static int Count(JsonElement e, string name) => Math.Max(0, Whole(e, name) ?? 0);

    static double? Number(JsonElement e, string name) =>
        double.TryParse(e.Str(name), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) && double.IsFinite(d) ? Math.Max(0, d) : null;

    static bool? Flag(JsonElement e, string name) => e.Str(name)?.Trim().ToLowerInvariant() switch
    {
        "true" or "1" => true,
        "false" or "0" => false,
        _ => null,
    };

    static DateOnly? Date(string? text) =>
        DateOnly.TryParseExact(text?.Trim(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var d) ? d : null;

    static DateTimeOffset? Moment(string? text) =>
        DateTimeOffset.TryParse(text?.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var m) ? m : null;

    // ----- Texts (Danish, as on the screen)

    static readonly CultureInfo Danish = CultureInfo.GetCultureInfo("da-DK");

    public const string Title = "BAGUD";

    public static string LastTitle(int week) => $"SIDSTE UGE (UGE {week})";

    public static string ThisTitle(int week) => $"DENNE UGE (UGE {week}, INDTIL NU)";

    // "1.234"
    public static string Count(int n) => n.ToString("#,0", Danish);

    // Capacity rounded to whole elements; "≈ 88" when the portal's rate is an estimate, "–" when unknown.
    public static string CapacityText(double? capacity, bool estimated) =>
        capacity is { } c ? $"{(estimated ? "≈ " : "")}{Count((int)Math.Round(c))}" : "–";

    // "158 af 216 elem. færdige"
    public static string FinishedText(BehindLastWeek w) => $"{Count(w.Finished)} af {Count(w.Planned)} elem. færdige";

    // Under the missed count: "af 39 ordrer ikke nået", "af 1 ordre ikke nået".
    public static string MissedText(BehindLastWeek w) =>
        $"af {Count(w.PlannedOrders)} {Plural(w.PlannedOrders, "ordre", "ordrer")} ikke nået";

    // "158 elem. tilbage"
    public static string LoadText(BehindThisWeek w) => $"{Count(w.Load)} elem. tilbage";

    // "kapacitet ≈ 50 resten af ugen"
    public static string RemainingCapacityText(BehindThisWeek w, bool estimated) =>
        $"kapacitet {CapacityText(w.RemainingCapacity, estimated)} resten af ugen";

    public static string Plural(int n, string one, string many) => n == 1 ? one : many;

    // "Forsinket 4 dage", "Risiko", "Overført"
    public static string Lateness(BehindOrder o) => o.State switch
    {
        BehindState.Late when o.DaysLate is { } d => $"{d} {Plural(d, "dag", "dage")}",
        BehindState.Late => "Forsinket",
        BehindState.AtRisk => "Risiko",
        _ => "Overført",
    };

    // "60 % · 3 tilbage"
    public static string Progress(BehindOrder o) =>
        o.Elements > 0 ? $"{o.Percent} % · {Count(o.Remaining)} tilbage" : $"{o.Percent} %";

    public static BehindLine Line(BehindOrder o) =>
        new(o.OrderNo, o.Customer, o.DeliveryWeek is { } w ? $"uge {w}" : "", Lateness(o), Progress(o), o.Station ?? "", o.State);

    // "+ 7 mere"
    public static string MoreText(int n) => $"+ {Count(n)} mere";

    // A note when part of the data is from before the portal trusts it; empty when all is.
    public string NoteText()
    {
        var parts = new List<string>();
        if (!LastWeek.Reliable || !ThisWeek.Reliable) parts.Add("Data før 3/12 er usikre");
        if (LeftOutUnreliable > 0) parts.Add($"{Count(LeftOutUnreliable)} ældre ordrer ikke med");
        return string.Join(" · ", parts);
    }

    public static string Clock(DateTimeOffset t) => t.ToLocalTime().ToString("HH':'mm", CultureInfo.InvariantCulture);

    // ----- Sample (--showcase)

    // A believable meeting for a demo, around now's week: last week a bit short, this week over capacity
    // with a few late orders and one at risk. The same week gives the same picture.
    public static Behind Sample(DateTimeOffset now)
    {
        var today = DateOnly.FromDateTime(now.LocalDateTime);
        var thisStart = today.AddDays(-(((int)today.DayOfWeek + 6) % 7));
        var lastStart = thisStart.AddDays(-7);
        static (int Y, int W) Iso(DateOnly d) => (ISOWeek.GetYear(d.ToDateTime(TimeOnly.MinValue)), ISOWeek.GetWeekOfYear(d.ToDateTime(TimeOnly.MinValue)));
        var (ly, lw) = Iso(lastStart);
        var (ty, tw) = Iso(thisStart);
        var dayOfWeek = ((int)today.DayOfWeek + 6) % 7;
        var left = Math.Max(0, 5 - dayOfWeek) / 5.0;
        var last = new BehindLastWeek(ly, lw, lastStart, lastStart.AddDays(6), true, 176, 158, 216, 39, 10, true);
        var thisW = new BehindThisWeek(ty, tw, thisStart, thisStart.AddDays(6), true, 176, Math.Round(176 * left, 1),
            158, 30 * dayOfWeek + 12, 158 > 176 * left, 6, 1, 3);
        string[] customers = ["Hansen Byg", "Jensen Tømrer", "Skolevej 12 ApS", "Nordisk Vinduer", "Larsen & Søn", "Havnegade Byg", "Østergaard"];
        string[] stations = ["Station 20", "Station 30", "Montage, venter", "KMW Svejser", "Venter før pakning", "Station 40"];
        var orders = new List<BehindOrder>();
        for (var i = 0; i < 6; i++)
        {
            var elements = 4 + (i * 3) % 9;
            var remaining = 1 + i % 3;
            orders.Add(new BehindOrder($"{24310 + i * 37}", customers[i], BehindState.Late, lw - (i > 3 ? 1 : 0), 9 - i,
                elements, remaining, (elements - remaining) * 100 / elements, stations[i], i < 3));
        }
        orders.Add(new BehindOrder("24581", customers[6], BehindState.AtRisk, tw, null, 12, 9, 25, "Station 20", false));
        return new Behind(now, true, last, thisW, orders, orders.Count, 4);
    }
}
