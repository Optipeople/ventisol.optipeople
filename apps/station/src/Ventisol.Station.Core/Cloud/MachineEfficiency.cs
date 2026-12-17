using System.Globalization;
using System.Text.Json;

namespace Ventisol.Station.Core.Cloud;

public enum MachineState { Unknown, Running, Stopped }

// How the availability reads against the thresholds (MachineEfficiency.OkFrom, WarnFrom). None: not known.
public enum EfficiencyLevel { None, Ok, Warn, Alarm }

public sealed record MachineHour(DateTimeOffset HourStart, int Produced);

// EndAt null: the span is still going (it ends now).
public sealed record MachineSpan(DateTimeOffset StartAt, DateTimeOffset? EndAt, MachineState State);

public sealed record MachineStop(string Reason, int Seconds, int Count);

public sealed record MachineDay(DateOnly Day, double? Availability, int Produced);

// One piece of the state band: where it starts and how wide it is, as shares (0 to 1) of the band.
public sealed record BandPiece(double Start, double Width, MachineState State);

// One workday of the production bars. Share: the bar's height against the best day shown.
public sealed record DayBar(DateOnly Day, string Label, int Produced, double Share, bool Today, double? Availability);

// A machine's day ("Maskineffektivitet"), as the portal's GET api/station/machine-efficiency?station=901
// sends it, read without trusting its shape: unknown fields are ignored, a missing optional field reads as
// null or empty, a missing availability is worked out from the running and stopped seconds.
public sealed record MachineEfficiency(
    int StationNo,
    string Name,
    DateTimeOffset? Now,
    DateOnly? Day,
    MachineState State,
    DateTimeOffset? StateSince,
    DateTimeOffset? ShiftStart,
    DateTimeOffset? ShiftEnd,
    double? Availability,
    int RunningSeconds,
    int StoppedSeconds,
    string CounterLabel,
    int Produced,
    int Rejected,
    IReadOnlyList<MachineHour> Hours,
    IReadOnlyList<MachineSpan> States,
    IReadOnlyList<MachineStop> TopStops,
    IReadOnlyList<MachineDay> Days)
{
    // Availability from this share up is good (Ok), from WarnFrom up is so-so (Warn), under it is bad (Alarm).
    public const double OkFrom = 0.85, WarnFrom = 0.65;

    public const int MaxStops = 3, MaxDays = 5;

    // The machines the portal reports on, by station number, as the widget picker offers them.
    public static readonly IReadOnlyList<int> Machines = [901, 902];

    public static string Query(int station) => $"api/station/machine-efficiency?station={station}";

    // The day of one machine from the portal. Never throws for a failure it can name (PortalClient).
    public static Task<PortalResult<MachineEfficiency>> FetchAsync(OptiCloudClient? client, string? portalBaseUrl, int station, CancellationToken ct = default) =>
        PortalClient.GetAsync(client, portalBaseUrl, Query(station), Parse, ct);

    // Something happened today: the machine ran or stood, or made something.
    public bool HasActivity => Produced > 0 || RunningSeconds + StoppedSeconds > 0 || States.Count > 0 || Hours.Any(h => h.Produced > 0);

    // ----- Reading

    // Null when the text is not such an answer at all (not JSON, not an object).
    public static MachineEfficiency? Parse(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        JsonElement root;
        try { root = JsonDocument.Parse(json).RootElement.Clone(); }
        catch (JsonException) { return null; }
        if (root.ValueKind != JsonValueKind.Object) return null;

        var station = Whole(root, "stationNo") ?? 0;
        var running = NonNegative(Whole(root, "runningSeconds")) ?? 0;
        var stopped = NonNegative(Whole(root, "stoppedSeconds")) ?? 0;
        var availability = Share(root.Str("availability"))
            ?? (running + stopped > 0 ? (double)running / (running + stopped) : null);

        var hours = Array(root, "hours")
            .Select(h => Moment(h.Str("hourStart")) is { } at ? new MachineHour(at, NonNegative(Whole(h, "produced")) ?? 0) : null)
            .OfType<MachineHour>().OrderBy(h => h.HourStart).ToList();
        var states = Array(root, "states").Select(ParseSpan).OfType<MachineSpan>().OrderBy(s => s.StartAt).ToList();
        var stops = Array(root, "topStops")
            .Select(s => new MachineStop(s.Str("reason")?.Trim() is { Length: > 0 } r ? r : "Ukendt årsag",
                NonNegative(Whole(s, "seconds")) ?? 0, NonNegative(Whole(s, "count")) ?? 0))
            .Where(s => s.Seconds > 0 || s.Count > 0)
            .OrderByDescending(s => s.Seconds).Take(MaxStops).ToList();
        var days = Array(root, "days")
            .Select(d => Date(d.Str("day")) is { } day ? new MachineDay(day, Share(d.Str("availability")), NonNegative(Whole(d, "produced")) ?? 0) : null)
            .OfType<MachineDay>().OrderBy(d => d.Day).TakeLast(MaxDays).ToList();

        return new MachineEfficiency(
            station,
            root.Str("name")?.Trim() is { Length: > 0 } name ? name : FallbackName(station),
            Moment(root.Str("now")),
            Date(root.Str("day")),
            StateOf(root.Str("state")),
            Moment(root.Str("stateSince")),
            Moment(root.Str("shiftStart")),
            Moment(root.Str("shiftEnd")),
            availability,
            running,
            stopped,
            root.Str("counterLabel")?.Trim() is { Length: > 0 } label ? label : "Produceret",
            NonNegative(Whole(root, "produced")) ?? hours.Sum(h => h.Produced),
            NonNegative(Whole(root, "rejected")) ?? 0,
            hours, states, stops, days);
    }

    static MachineSpan? ParseSpan(JsonElement s)
    {
        if (Moment(s.Str("startAt")) is not { } start) return null;
        var end = Moment(s.Str("endAt"));
        if (end is { } e && e < start) return null;
        return new MachineSpan(start, end, StateOf(s.Str("state")));
    }

    static IEnumerable<JsonElement> Array(JsonElement e, string name) =>
        e.Prop(name) is { ValueKind: JsonValueKind.Array } a ? a.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.Object) : [];

    public static MachineState StateOf(string? text) => text?.Trim().ToLowerInvariant() switch
    {
        "running" or "run" or "on" => MachineState.Running,
        "stopped" or "stop" or "off" or "idle" => MachineState.Stopped,
        _ => MachineState.Unknown,
    };

    // A share 0..1; a number over 1 (up to 100) is taken as a percent.
    static double? Share(string? text)
    {
        if (!double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var d) || !double.IsFinite(d)) return null;
        if (d > 1 && d <= 100) d /= 100;
        return Math.Clamp(d, 0, 1);
    }

    static int? Whole(JsonElement e, string name) =>
        double.TryParse(e.Str(name), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) && double.IsFinite(d) && Math.Abs(d) < int.MaxValue
            ? (int)Math.Round(d) : null;

    static int? NonNegative(int? n) => n is { } v ? Math.Max(0, v) : null;

    static DateOnly? Date(string? text) =>
        DateOnly.TryParseExact(text?.Trim(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var d) ? d
        : Moment(text) is { } m ? DateOnly.FromDateTime(m.ToLocalTime().DateTime) : null;

    static DateTimeOffset? Moment(string? text) =>
        DateTimeOffset.TryParse(text?.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var m) ? m : null;

    // ----- Texts (Danish, as on the screen)

    static readonly CultureInfo Danish = CultureInfo.GetCultureInfo("da-DK");
    static readonly string[] WeekDays = ["Søn", "Man", "Tir", "Ons", "Tor", "Fre", "Lør"];

    // Before the first answer the title still needs a name: the machines by their station number.
    public static string FallbackName(int station) => station switch
    {
        901 => "Schirmer",
        902 => "KMW Svejser",
        > 0 => $"Maskine {station}",
        _ => "Maskine",
    };

    public static string Title(string name) => $"{name.ToUpper(Danish)} · EFFEKTIVITET";

    public static string StateText(MachineState state) => state switch
    {
        MachineState.Running => "Kører",
        MachineState.Stopped => "Stoppet",
        _ => "Ukendt",
    };

    // "siden 06:12", or nothing when the portal doesn't know.
    public static string SinceText(DateTimeOffset? since) =>
        since is { } s ? $"siden {s.ToLocalTime():HH':'mm}" : "";

    // "87 %", rounded down so 85 % is only shown when it is reached; "–" when not known.
    public static string PercentText(double? share) =>
        share is { } s ? $"{(int)Math.Floor(Math.Clamp(s, 0, 1) * 100 + 1e-9)} %" : "–";

    public static EfficiencyLevel Level(double? share) => share switch
    {
        null => EfficiencyLevel.None,
        >= OkFrom => EfficiencyLevel.Ok,
        >= WarnFrom => EfficiencyLevel.Warn,
        _ => EfficiencyLevel.Alarm,
    };

    // "1.234"
    public static string Count(int n) => n.ToString("#,0", Danish);

    // "12 kasseret", or nothing when none were.
    public static string RejectedText(int rejected) => rejected > 0 ? $"{Count(rejected)} kasseret" : "";

    // A stop's length: "42 min", "1 t 05 min", "under 1 min".
    public static string Minutes(int seconds)
    {
        var t = TimeSpan.FromSeconds(Math.Max(0, seconds));
        return t < TimeSpan.FromMinutes(1) ? "under 1 min"
            : t.TotalHours >= 1 ? $"{(int)t.TotalHours} t {t.Minutes:D2} min"
            : $"{(int)t.TotalMinutes} min";
    }

    // "3×", or nothing for none.
    public static string TimesText(int count) => count > 0 ? $"{count}×" : "";

    // "Tor 17/12"
    public static string DayLabel(DateOnly day) => $"{WeekDays[(int)day.DayOfWeek]} {day.Day}/{day.Month}";

    public static string Clock(DateTimeOffset t) => t.ToLocalTime().ToString("HH':'mm", CultureInfo.InvariantCulture);

    // ----- The band and the bars

    // The band's span: the shift when the portal sent one, else from the first state to the last (or now).
    public (DateTimeOffset Start, DateTimeOffset End)? Range(DateTimeOffset now)
    {
        if (ShiftStart is { } s && ShiftEnd is { } e && e > s) return (s, e);
        if (States.Count == 0) return null;
        var start = ShiftStart ?? States[0].StartAt;
        var end = States.Max(x => x.EndAt ?? Max(now, x.StartAt));
        return end > start ? (start, end) : null;
    }

    // The state band over the range: each state clipped to it, an open span running to now, the gaps
    // left out (the band's ground shows there). Pieces under a thousandth of the band are dropped.
    public IReadOnlyList<BandPiece> Band(DateTimeOffset now)
    {
        if (Range(now) is not { } range) return [];
        var (start, end) = range;
        var total = (end - start).TotalSeconds;
        var pieces = new List<BandPiece>();
        foreach (var s in States)
        {
            var a = Max(s.StartAt, start);
            var b = Min(s.EndAt ?? Max(now, s.StartAt), end);
            if (b <= a) continue;
            var width = (b - a).TotalSeconds / total;
            if (width < 0.001) continue;
            pieces.Add(new BandPiece((a - start).TotalSeconds / total, width, s.State));
        }
        return pieces;
    }

    // Where now sits on the band (0 to 1); null when now is outside it or there is no band.
    public double? NowShare(DateTimeOffset now)
    {
        if (Range(now) is not { } range || now < range.Start || now > range.End) return null;
        var (start, end) = range;
        return (now - start).TotalSeconds / (end - start).TotalSeconds;
    }

    // A bar per workday the portal sent (it picks them: the last MaxDays, oldest first), today's marked.
    // Heights are against the best day; with nothing made anywhere every bar is empty.
    public IReadOnlyList<DayBar> DayBars(DateTimeOffset now)
    {
        var today = Day ?? DateOnly.FromDateTime(now.LocalDateTime);
        var best = Math.Max(1, Days.Select(d => d.Produced).DefaultIfEmpty(0).Max());
        return [.. Days.Select(d => new DayBar(d.Day, DayLabel(d.Day), d.Produced, (double)d.Produced / best, d.Day == today, d.Availability))];
    }

    static DateTimeOffset Max(DateTimeOffset a, DateTimeOffset b) => a > b ? a : b;
    static DateTimeOffset Min(DateTimeOffset a, DateTimeOffset b) => a < b ? a : b;

    // ----- Sample (--showcase)

    // A believable day for a demo: a shift 06:00–14:00 on now's day with runs and stops up to now (at
    // least a couple of hours in, so there is something to see). Not random: the same station and
    // minute give the same day.
    public static MachineEfficiency Sample(int station, DateTimeOffset now)
    {
        var local = now.ToLocalTime();
        var offset = local.Offset;
        var day = DateOnly.FromDateTime(local.DateTime);
        DateTimeOffset At(int h, int m = 0) => new(local.Year, local.Month, local.Day, h, m, 0, offset);
        var shiftStart = At(6);
        var shiftEnd = At(14);
        var until = local < shiftStart.AddHours(3) || local > shiftEnd ? At(11, 24) : local;

        var kmw = station == 902;
        var rate = kmw ? 14 : 38; // per running hour
        var rng = new Random(station * 7919 + day.DayNumber);
        var states = new List<MachineSpan>();
        var t = shiftStart;
        var running = true;
        while (t < until)
        {
            var minutes = running ? rng.Next(25, 85) : rng.Next(3, kmw ? 28 : 16);
            var end = t.AddMinutes(minutes);
            if (end >= until) { states.Add(new MachineSpan(t, null, running ? MachineState.Running : MachineState.Stopped)); break; }
            states.Add(new MachineSpan(t, end, running ? MachineState.Running : MachineState.Stopped));
            (t, running) = (end, !running);
        }
        var last = states[^1];
        var runSecs = 0;
        var stopSecs = 0;
        var hours = new Dictionary<int, double>();
        foreach (var s in states)
        {
            var end = s.EndAt ?? until;
            var secs = (int)(end - s.StartAt).TotalSeconds;
            if (s.State == MachineState.Running)
            {
                runSecs += secs;
                for (var m = s.StartAt; m < end; m = m.AddMinutes(1))
                    hours[m.Hour] = hours.GetValueOrDefault(m.Hour) + rate / 60.0;
            }
            else stopSecs += secs;
        }
        var hourList = hours.OrderBy(h => h.Key).Select(h => new MachineHour(At(h.Key), (int)h.Value)).ToList();
        var produced = hourList.Sum(h => h.Produced);
        string[] reasons = kmw ? ["Elektrodeskift", "Mangler emner", "Justering"] : ["Materialeskift", "Venter på truck", "Fejl på føler"];
        var stopShares = new[] { 0.5, 0.3, 0.2 };
        var stops = reasons.Select((r, i) => new MachineStop(r, (int)(stopSecs * stopShares[i]), 1 + (int)(stopShares[i] * 6))).ToList();
        var days = Enumerable.Range(1, MaxDays - 1).Reverse()
            .Select(back => WorkDayBefore(day, back))
            .Select(d => new MachineDay(d, 0.6 + rng.NextDouble() * 0.33, rate * 7 + rng.Next(-40, 40)))
            .Append(new MachineDay(day, (double)runSecs / Math.Max(1, runSecs + stopSecs), produced))
            .ToList();
        return new MachineEfficiency(station, FallbackName(station), now, day, last.State, last.StartAt, shiftStart, shiftEnd,
            (double)runSecs / Math.Max(1, runSecs + stopSecs), runSecs, stopSecs, kmw ? "Rammer svejst" : "Dele skåret",
            produced, kmw ? 0 : rng.Next(2, 9), hourList, states, stops, days);
    }

    static DateOnly WorkDayBefore(DateOnly day, int back)
    {
        var d = day;
        while (back > 0)
        {
            d = d.AddDays(-1);
            if (d.DayOfWeek is not (DayOfWeek.Saturday or DayOfWeek.Sunday)) back--;
        }
        return d;
    }
}
