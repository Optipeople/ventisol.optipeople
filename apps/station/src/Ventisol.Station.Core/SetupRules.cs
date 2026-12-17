namespace Ventisol.Station.Core;

// What the setup screen checks before it saves. Texts are Danish: they are shown as they are.
public static class SetupRules
{
    // An account id as typed: blank is "not set yet", otherwise a GUID (with or without braces).
    public static bool TryParseAccountId(string? text, out Guid? id)
    {
        id = null;
        if (string.IsNullOrWhiteSpace(text)) return true;
        if (!Guid.TryParse(text.Trim(), out var g) || g == Guid.Empty) return false;
        id = g;
        return true;
    }

    // An https address. Plain http sends the password and the tokens for anyone on the network to
    // read, so it is taken only for this PC itself (localhost, 127.0.0.1): the FakeOptiCloud dev tool.
    public static bool IsValidApiUrl(string? text) => ApiUrlProblem(text) is null;

    public const string NotAnAddress = "API-adressen er ikke en webadresse";
    public const string HttpsOnly = "API-adressen skal begynde med https://";

    // What is wrong with the API address (NotAnAddress or HttpsOnly); null when it is fine.
    public static string? ApiUrlProblem(string? text)
    {
        if (!Uri.TryCreate(text?.Trim(), UriKind.Absolute, out var u) || string.IsNullOrEmpty(u.Host)) return NotAnAddress;
        if (u.Scheme == Uri.UriSchemeHttps) return null;
        if (u.Scheme != Uri.UriSchemeHttp) return NotAnAddress;
        return u.Host is "localhost" or "127.0.0.1" ? null : HttpsOnly;
    }

    // Everything that stops a save, in the order the screen shows it. Empty when it can be saved.
    public static IReadOnlyList<string> Problems(StationSettings s)
    {
        var problems = new List<string>();
        if (ApiUrlProblem(s.ApiBaseUrl) is { } url)
            problems.Add(url == HttpsOnly ? url : "API-adressen skal være en webadresse, fx " + StationSettings.DefaultApiBaseUrl);

        if (ApiUrlProblem(s.PortalBaseUrl) is { } portal)
            problems.Add(portal == HttpsOnly ? "Portal-adressen skal begynde med https://" : "Portal-adressen skal være en webadresse");

        // No name is no problem: a station's name comes from OptiPeople, not from this screen (StationNames).

        foreach (var g in s.Stations.Where(t => !string.IsNullOrWhiteSpace(t.ScannerSerial))
                     .GroupBy(t => t.ScannerSerial!.Trim(), StringComparer.OrdinalIgnoreCase).Where(g => g.Count() > 1))
            problems.Add($"Samme scanner er sat på {string.Join(" og ", g.Select(Who))}");

        foreach (var t in s.Stations.Where(t => !WorkModeAllowed(t.Kind, t.WorkMode)))
            problems.Add($"{Who(t)}: Pakning er kun for en pakkestation");

        return problems;
    }

    // A station in a sentence on the setup screen, where each row has its number: its name from
    // OptiPeople, else its number.
    static string Who(StationSetup t) => string.IsNullOrWhiteSpace(t.Name) ? $"station {t.Number}" : t.Name.Trim();

    // One scanner belongs to one station: give it to this station and take it from any other.
    public static StationSettings AssignScanner(StationSettings s, int stationNumber, string? scannerId)
    {
        var id = string.IsNullOrWhiteSpace(scannerId) ? null : scannerId.Trim();
        return s with
        {
            Stations = [.. s.Stations.Select(t =>
                t.Number == stationNumber ? t with { ScannerSerial = id }
                : id is not null && string.Equals(t.ScannerSerial, id, StringComparison.OrdinalIgnoreCase) ? t with { ScannerSerial = null }
                : t)],
        };
    }

    // ----- Arbejdsform

    // The Arbejdsformer the drop-down offers: Enkel, Session (SessionWorkflow) and Pakning (the packing
    // checklist, PackingWorkflow; only at a packing station, WorkModeAllowed).
    public static IReadOnlyList<StationWorkMode> OfferedWorkModes { get; } = [StationWorkMode.Enkel, StationWorkMode.Session, StationWorkMode.Pakning];

    // Whether Gem ends the elements on pause at a station (docs/plan-scan-commands.md §4): its
    // Arbejdsform changed, or the station is gone from the saved setup, so no pause is left without
    // its Session. The new Arbejdsform, or null when the station was removed.
    public static bool EndsPaused(StationConfig station, IEnumerable<StationConfig> saved, out StationWorkMode? mode)
    {
        mode = saved.FirstOrDefault(s => s.Number == station.Number)?.WorkMode;
        return mode != station.WorkMode;
    }

    public static string WorkModeLabel(StationWorkMode mode) => mode switch
    {
        StationWorkMode.Session => "Session (Start / Pause / Hold)",
        StationWorkMode.Pakning => "Pakning (tjekliste og paller)",
        _ => "Enkel (scan ind / scan ud)",
    };

    public const string SessionOneAtATime = "Session med Maks 1: ét element ad gangen";
    public const string PakningOnlyPacking = "Kun for en pakkestation";

    // Pakning only at a station of kind Packing: its rows must say StationKind Packing for the read
    // model (docs/plan-packing-checklist.md §6). Every other Arbejdsform at any station.
    public static bool WorkModeAllowed(StationKind kind, StationWorkMode mode) => mode != StationWorkMode.Pakning || kind == StationKind.Packing;

    // A note on a station's Arbejdsform, or null. Pakning at an assembly station also stops the save (Problems).
    public static string? WorkModeHint(StationSetup t) =>
        !WorkModeAllowed(t.Kind, t.WorkMode) ? PakningOnlyPacking
        : t is { WorkMode: StationWorkMode.Session, MaxActive: 1 } ? SessionOneAtATime : null;

    // The hints of every station, by station number. None stops a save.
    public static IReadOnlyDictionary<int, string> Hints(StationSettings s) =>
        s.Stations.Select(t => (t.Number, Hint: WorkModeHint(t))).Where(h => h.Hint is not null)
            .GroupBy(h => h.Number).ToDictionary(g => g.Key, g => g.First().Hint!);

    // What a changed Arbejdsform does to the elements on pause at a station: Gem ends them as a HOLD
    // would. Null when the Arbejdsform is the same or none are on pause. Doesn't stop a save.
    public static string? ModeChange(StationSetup before, StationSetup after, int paused)
    {
        if (before.WorkMode == after.WorkMode || paused <= 0) return null;
        var who = Who(after);
        var name = char.ToUpperInvariant(who[0]) + who[1..];
        return paused == 1
            ? $"{name} har 1 element på pause. Det afsluttes, når du gemmer."
            : $"{name} har {paused} elementer på pause. De afsluttes, når du gemmer.";
    }

    // The warnings of every station whose Arbejdsform changes, by station number. pausedPerStation is
    // the number of elements on pause per station number (a station not listed has none).
    public static IReadOnlyDictionary<int, string> ModeChanges(StationSettings before, StationSettings after,
        IReadOnlyDictionary<int, int> pausedPerStation)
    {
        var old = before.Stations.GroupBy(t => t.Number).ToDictionary(g => g.Key, g => g.First());
        var warnings = new Dictionary<int, string>();
        foreach (var t in after.Stations)
            if (old.TryGetValue(t.Number, out var was) && !warnings.ContainsKey(t.Number)
                && ModeChange(was, t, pausedPerStation.GetValueOrDefault(t.Number)) is { } w)
                warnings[t.Number] = w;
        return warnings;
    }

    // ----- Vagtslut (docs/plan-shift-end.md §3.3)

    public const string ShiftEndsBeforeStart = "Standardvagt slutter før den starter";
    public const string ShiftNeedsStart = "Standardvagt mangler starttid";
    public const string ShiftNeedsEnd = "Standardvagt mangler sluttid";
    public const string ShiftStartIsEnd = "Standardvagt starter og slutter på samme tid";

    // What stops a save in the standard shift as chosen: one time without the other, or both the same.
    // Both blank is fine: no standard shift.
    public static string? StandardShiftProblem(TimeOnly? start, TimeOnly? end) => (start, end) switch
    {
        (null, null) => null,
        (null, _) => ShiftNeedsStart,
        (_, null) => ShiftNeedsEnd,
        var (a, b) when a == b => ShiftStartIsEnd,
        _ => null,
    };

    // A note on the standard shift that doesn't stop a save: one that ends before it starts runs over
    // midnight (a night shift is allowed). Null otherwise.
    public static string? StandardShiftHint(StandardShift? shift) =>
        shift is { } s && s.End < s.Start ? ShiftEndsBeforeStart : null;

    public const string ShiftEndOff = "Stop ved vagtslut er slået fra";
    public const string NoShifts = "Ingen vagter – stopper ikke ved vagtslut";

    // Where a station's shifts come from, for its row in Opsætning. machineShifts is the station's
    // machine's shifts in OptiPeople as a short text ("man–fre 06:00–14:00"), null when it has none or
    // they are not known; the machine shifts are not read yet, so for now it is always null.
    public static string ShiftSource(StationSettings s, string? machineShifts = null)
    {
        if (!s.ShiftEndOn) return ShiftEndOff;
        if (!string.IsNullOrWhiteSpace(machineShifts)) return $"Vagter fra OptiPeople: {machineShifts.Trim()}";
        return s.StandardShift is { } shift ? $"Bruger standardvagt {shift}" : NoShifts;
    }
}
