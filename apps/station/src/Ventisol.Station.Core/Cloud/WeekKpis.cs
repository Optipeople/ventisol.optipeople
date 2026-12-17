using System.Globalization;
using System.Text.Json;

namespace Ventisol.Station.Core.Cloud;

// The week KPIs in the order the widget shows them (most important first).
public enum WeekKpi { Elements, Orders, OnTime, LeadTime, Rework, WaitTime }

// How a change reads: None (nothing to compare with), Flat (about the same), Better or Worse. The arrow shows
// the direction of the number; this says whether that is good, so a falling lead time is Better.
public enum KpiTrend { None, Flat, Better, Worse }

// What a change compares with: the week before, last week up to the same weekday and time, or all of last week.
public enum ChangeBasis { PreviousWeek, SamePoint, FullWeek }

// One KPI's change. Delta: current - previous (percentage points for on-time). Percent: null from a zero base.
public sealed record KpiChange(ChangeBasis Basis, double Previous, double Delta, int? Percent);

public sealed record WeekKpiValues(int ElementsPacked, int OrdersPacked, double? OnTimePercent, int? LeadSeconds, int? WaitSeconds, int ReworkOrders);

// One period: last week (Complete) or this week up to now. Values null: the period is before the portal
// trusts its data. A change is null when there is nothing trustworthy to compare with.
public sealed record WeekKpiPeriod(int Year, int Week, DateTimeOffset? From, DateTimeOffset? To, bool Complete,
    WeekKpiValues? Values, IReadOnlyDictionary<WeekKpi, KpiChange?> Changes)
{
    public KpiChange? Change(WeekKpi kpi) => Changes.GetValueOrDefault(kpi);
}

// "Ugens nøgletal": factory-wide KPIs for last week and this week so far, as the portal's
// GET api/station/week-kpis sends them, read without trusting its shape: unknown fields are ignored, a
// missing value reads as null ("–"), a missing change as no change.
public sealed record WeekKpis(DateTimeOffset? GeneratedAt, bool WorkingClock, WeekKpiPeriod LastWeek, WeekKpiPeriod ThisWeek)
{
    public const string Query = "api/station/week-kpis";

    // Changes smaller than this read as Flat: percent for counts and times, points for on-time.
    public const int FlatPercent = 3;
    public const double FlatPoints = 1;

    public static readonly IReadOnlyList<WeekKpi> All = Enum.GetValues<WeekKpi>();

    // The week KPIs from the portal. Never throws for a failure it can name (PortalClient).
    public static Task<PortalResult<WeekKpis>> FetchAsync(OptiCloudClient? client, string? portalBaseUrl, CancellationToken ct = default) =>
        PortalClient.GetAsync(client, portalBaseUrl, Query, Parse, ct);

    // ----- Reading

    // Null when the text is not such an answer (not JSON, not an object, or without both periods).
    public static WeekKpis? Parse(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        JsonElement root;
        try { root = JsonDocument.Parse(json).RootElement.Clone(); }
        catch (JsonException) { return null; }
        if (root.ValueKind != JsonValueKind.Object) return null;
        if (ParsePeriod(root.Prop("lastWeek")) is not { } last || ParsePeriod(root.Prop("thisWeek")) is not { } current) return null;
        return new WeekKpis(Moment(root.Str("generatedAt")), !string.Equals(root.Str("clock"), "wall", StringComparison.OrdinalIgnoreCase), last, current);
    }

    static WeekKpiPeriod? ParsePeriod(JsonElement? e)
    {
        if (e is not { ValueKind: JsonValueKind.Object } p) return null;
        var week = Whole(p, "week");
        if (week is not (>= 1 and <= 53)) return null;
        WeekKpiValues? values = null;
        if (p.Prop("values") is { ValueKind: JsonValueKind.Object } v)
            values = new WeekKpiValues(
                Math.Max(0, Whole(v, "elementsPacked") ?? 0),
                Math.Max(0, Whole(v, "ordersPacked") ?? 0),
                Number(v, "onTimePercent") is { } pct ? Math.Clamp(pct, 0, 100) : null,
                Whole(v, "leadSeconds") is { } lead ? Math.Max(0, lead) : null,
                Whole(v, "waitSeconds") is { } wait ? Math.Max(0, wait) : null,
                Math.Max(0, Whole(v, "reworkOrders") ?? 0));
        var changes = new Dictionary<WeekKpi, KpiChange?>();
        var c = p.Prop("changes");
        foreach (var kpi in All) changes[kpi] = values is null ? null : ParseChange(c?.Prop(Field(kpi)));
        return new WeekKpiPeriod(Whole(p, "year") ?? 0, week.Value, Moment(p.Str("from")), Moment(p.Str("to")),
            p.Str("complete") == "true", values, changes);
    }

    static KpiChange? ParseChange(JsonElement? e)
    {
        if (e is not { ValueKind: JsonValueKind.Object } c) return null;
        if (Number(c, "previous") is not { } previous || Number(c, "delta") is not { } delta) return null;
        var basis = c.Str("basis")?.Trim().ToLowerInvariant() switch
        {
            "same_point" => ChangeBasis.SamePoint,
            "full_week" => ChangeBasis.FullWeek,
            _ => ChangeBasis.PreviousWeek,
        };
        var percent = Number(c, "percent") is { } p && Math.Abs(p) < 1e6 ? (int?)Math.Round(p) : null;
        return new KpiChange(basis, previous, delta, percent);
    }

    // The portal's field name of a KPI.
    public static string Field(WeekKpi kpi) => kpi switch
    {
        WeekKpi.Elements => "elementsPacked",
        WeekKpi.Orders => "ordersPacked",
        WeekKpi.OnTime => "onTimePercent",
        WeekKpi.LeadTime => "leadSeconds",
        WeekKpi.Rework => "reworkOrders",
        _ => "waitSeconds",
    };

    static double? Number(JsonElement e, string name) =>
        double.TryParse(e.Str(name), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) && double.IsFinite(d) ? d : null;

    static int? Whole(JsonElement e, string name) =>
        Number(e, name) is { } d && Math.Abs(d) < int.MaxValue ? (int)Math.Round(d) : null;

    static DateTimeOffset? Moment(string? text) =>
        DateTimeOffset.TryParse(text?.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var m) ? m : null;

    // ----- Judging a change

    // Higher is better for what is made and delivered on time; lower for times and rework.
    public static bool HigherIsBetter(WeekKpi kpi) => kpi is WeekKpi.Elements or WeekKpi.Orders or WeekKpi.OnTime;

    public static KpiTrend Trend(WeekKpi kpi, KpiChange? change)
    {
        if (change is null) return KpiTrend.None;
        var flat = kpi switch
        {
            WeekKpi.OnTime => Math.Abs(change.Delta) < FlatPoints,
            WeekKpi.Rework => change.Delta == 0,
            _ => change.Delta == 0 || (change.Percent is { } p && Math.Abs(p) < FlatPercent),
        };
        if (flat) return KpiTrend.Flat;
        return (change.Delta > 0) == HigherIsBetter(kpi) ? KpiTrend.Better : KpiTrend.Worse;
    }

    // ----- Texts (Danish, as on the screen)

    static readonly CultureInfo Danish = CultureInfo.GetCultureInfo("da-DK");
    const string Minus = "−";

    public const string Title = "UGENS NØGLETAL";

    public static string Label(WeekKpi kpi) => kpi switch
    {
        WeekKpi.Elements => "Elementer pakket",
        WeekKpi.Orders => "Ordrer pakket",
        WeekKpi.OnTime => "Leveret til tiden",
        WeekKpi.LeadTime => "Gns. gennemløbstid",
        WeekKpi.Rework => "Ordrer med omarbejde",
        _ => "Gns. ventetid",
    };

    public static string LastWeekHeading => "SIDSTE UGE";
    public static string ThisWeekHeading => "DENNE UGE";
    public static string WeekText(WeekKpiPeriod p) => p.Complete ? $"uge {p.Week}" : $"uge {p.Week}, indtil nu";

    // What the period's arrows compare with.
    public static string BasisText(WeekKpiPeriod p)
    {
        if (p.Values is null) return "";
        if (p.Changes.Values.All(c => c is null)) return "Ingen sammenligning";
        var before = p.From is { } f ? ISOWeek.GetWeekOfYear(f.ToLocalTime().DateTime.AddDays(-3)) : p.Week > 1 ? p.Week - 1 : 52;
        return p.Complete ? $"mod uge {before}" : $"mod uge {before} · antal til samme tid";
    }

    public static string Count(int n) => n.ToString("#,0", Danish);

    public static string ValueText(WeekKpi kpi, WeekKpiValues? v)
    {
        if (v is null) return "–";
        return kpi switch
        {
            WeekKpi.Elements => Count(v.ElementsPacked),
            WeekKpi.Orders => Count(v.OrdersPacked),
            WeekKpi.Rework => Count(v.ReworkOrders),
            WeekKpi.OnTime => v.OnTimePercent is { } p ? $"{Math.Round(p, MidpointRounding.AwayFromZero).ToString("0", Danish)} %" : "–",
            WeekKpi.LeadTime => Hours(v.LeadSeconds),
            _ => Hours(v.WaitSeconds),
        };
    }

    // "42 t", "4,5 t", "35 min"; "–" when not known.
    public static string Hours(int? seconds)
    {
        if (seconds is not { } s) return "–";
        var h = s / 3600.0;
        if (h < 1) return $"{Math.Max(0, (int)Math.Round(s / 60.0))} min";
        return h < 10 ? $"{Math.Round(h, 1).ToString("0.#", Danish)} t" : $"{Math.Round(h).ToString("0", Danish)} t";
    }

    // The change as a short text: counts and times in percent, on-time in points, rework in orders.
    // A count from zero has no percent and shows the difference. Empty with nothing to compare.
    public static string ChangeText(WeekKpi kpi, KpiChange? c)
    {
        if (c is null) return "";
        return kpi switch
        {
            WeekKpi.OnTime => $"{Signed(Math.Round(c.Delta), "0")} pt",
            WeekKpi.Rework => Signed(c.Delta, "#,0"),
            _ => c.Percent is { } p ? $"{Signed(p, "0")} %" : Signed(c.Delta, "#,0"),
        };
    }

    static string Signed(double d, string format) =>
        d > 0 ? $"+{d.ToString(format, Danish)}" : d < 0 ? $"{Minus}{(-d).ToString(format, Danish)}" : $"±{0.ToString(format, Danish)}";

    // Up, down or level, by the direction of the number (not whether it is good).
    public static string Arrow(KpiChange? c, KpiTrend trend) =>
        c is null ? "" : trend == KpiTrend.Flat ? "▶" : c.Delta > 0 ? "▲" : "▼";

    public static string Clock(DateTimeOffset t) => t.ToLocalTime().ToString("HH':'mm", CultureInfo.InvariantCulture);

    // ----- Sample (--showcase)

    // A believable pair of weeks for a demo: this week runs Monday to now, its counts in step with the
    // week's progress. Not random: the same week gives the same figures.
    public static WeekKpis Sample(DateTimeOffset now)
    {
        var local = now.ToLocalTime();
        var monday = local.Date.AddDays(-(((int)local.DayOfWeek + 6) % 7));
        var thisWeek = ISOWeek.GetWeekOfYear(monday);
        var lastMonday = monday.AddDays(-7);
        var lastWeek = ISOWeek.GetWeekOfYear(lastMonday);
        var rng = new Random(ISOWeek.GetYear(monday) * 100 + thisWeek);
        // Share of a five-day week gone by (Monday 06:00 to Friday 14:00, roughly).
        var gone = Math.Clamp((local.DateTime - monday).TotalDays / 5, 0.05, 1);

        var last = new WeekKpiValues(116, 31, 96.8, 151_920, 92_520, 7);
        var before = new WeekKpiValues(102, 31, 90.0, 141_120, 108_720, 15);
        var sofar = new WeekKpiValues((int)(118 * gone) + rng.Next(-4, 5), (int)(29 * gone) + rng.Next(-1, 2), 84.0, 167_760, 135_000, (int)(6 * gone));
        var samePoint = new WeekKpiValues((int)(last.ElementsPacked * gone * 0.8), (int)(last.OrdersPacked * gone), null, null, null, (int)(last.ReworkOrders * gone));

        static KpiChange C(ChangeBasis basis, double now, double previous) =>
            new(basis, previous, Math.Round(now - previous, 1), previous == 0 ? null : (int)Math.Round((now - previous) / previous * 100));
        static Dictionary<WeekKpi, KpiChange?> Changes(WeekKpiValues v, WeekKpiValues counts, WeekKpiValues rates, ChangeBasis cb, ChangeBasis rb) => new()
        {
            [WeekKpi.Elements] = C(cb, v.ElementsPacked, counts.ElementsPacked),
            [WeekKpi.Orders] = C(cb, v.OrdersPacked, counts.OrdersPacked),
            [WeekKpi.Rework] = C(cb, v.ReworkOrders, counts.ReworkOrders),
            [WeekKpi.OnTime] = C(rb, v.OnTimePercent ?? 0, rates.OnTimePercent ?? 0),
            [WeekKpi.LeadTime] = C(rb, v.LeadSeconds ?? 0, rates.LeadSeconds ?? 0),
            [WeekKpi.WaitTime] = C(rb, v.WaitSeconds ?? 0, rates.WaitSeconds ?? 0),
        };

        var offset = local.Offset;
        return new WeekKpis(now, true,
            new WeekKpiPeriod(ISOWeek.GetYear(lastMonday), lastWeek, new DateTimeOffset(lastMonday, offset), new DateTimeOffset(monday, offset), true,
                last, Changes(last, before, before, ChangeBasis.PreviousWeek, ChangeBasis.PreviousWeek)),
            new WeekKpiPeriod(ISOWeek.GetYear(monday), thisWeek, new DateTimeOffset(monday, offset), now, false,
                sofar, Changes(sofar, samePoint, last, ChangeBasis.SamePoint, ChangeBasis.FullWeek)));
    }
}
