namespace Ventisol.Station.Core;

// What the tile flashes after a scan: green (Warn false) when the scan did what it says, amber when
// nothing was done (refused, or the state was already so). Title over Detail, as the tile shows them.
public sealed record OutcomeFlash(bool Warn, string Title, string Detail);

// The tile's words for each outcome (docs/plan-scan-commands.md §2). In Core so they are tested;
// StationViewModel shows them. An Enkel station's words are exactly those it had before Arbejdsform.
public static class OutcomeTexts
{
    // Session, START scanned with nothing ready: the elements scanned now start at once.
    public const string Ready = "Klar – scan elementer";
    public const string PauseBand = "PAUSE";
    // Session, elements scanned ready before START (no clock yet): what to do next.
    public const string ScanStart = "Scan Start for at starte tiden";

    // "3 klar": the state over the rows of a Session station with elements ready.
    public static string ReadyCount(int n) => $"{n} klar";

    // "Ordre 58556 · Pos. 5 · stk. 3"
    public static string Element(Barcode b) => $"Ordre {b.Order} · {b.PositionLabel} · stk. {b.Piece}";

    // The state over the rows: "3 i gang", "3 i gang · 1 på hold", "2 på hold" (§13).
    public static string ActiveCount(int active, int held) =>
        held == 0 ? $"{active} i gang" : active == 0 ? $"{held} på hold" : $"{active} i gang · {held} på hold";

    // A row on hold (§13): "på hold siden 10:42", its pause's local time.
    public static string HeldSince(DateTimeOffset at, TimeZoneInfo? zone = null) =>
        $"på hold siden {TimeZoneInfo.ConvertTime(at, zone ?? TimeZoneInfo.Local):HH':'mm}";

    // "Pause 0:12:40": how long the station has been paused, hours always shown.
    public static string PauseTime(TimeSpan t)
    {
        if (t < TimeSpan.Zero) t = TimeSpan.Zero;
        return $"Pause {(int)t.TotalHours}:{t:mm':'ss}";
    }

    // The words for a mode in "Station 30 kører Session".
    public static string ModeName(StationWorkMode mode) => mode switch
    {
        StationWorkMode.Session => "Session",
        StationWorkMode.Pakning => "Pakning",
        _ => "Enkel",
    };

    // The flash for an outcome at station. multi: the tile shows rows ("Max i gang" above 1); an
    // Enkel station with 1 says "Scannet ind", every other "Startet – 3 i gang".
    public static OutcomeFlash Flash(StationOutcome o, StationConfig station, bool multi)
    {
        var session = station.WorkMode == StationWorkMode.Session;
        var element = o.Element is { } e ? Element(e) : "";
        var max = Math.Clamp(station.MaxActive, 1, StationConfig.MaxActiveLimit);
        // Pakning: a check-out, or a piece already checked out (docs/plan-packing-checklist.md §2.4).
        if (o.Packing is { } packing && o.Kind is OutcomeKind.CheckedOut or OutcomeKind.NoChange)
            return Packing.PackingTexts.Flash(packing, alreadyChecked: o.Kind == OutcomeKind.NoChange);
        return o.Kind switch
        {
            OutcomeKind.In => new(false, multi || session ? $"Startet – {o.Count} i gang" : "Scannet ind", element),
            OutcomeKind.Out => new(false, "Scannet ud", $"{element} · {Format.Duration(o.Duration ?? TimeSpan.Zero)}"),
            OutcomeKind.Switched => new(false, $"Skiftet fra {o.Previous!.Order}",
                $"{o.Previous.PositionLabel} stk. {o.Previous.Piece} stoppet · {Format.Duration(o.Duration ?? TimeSpan.Zero)}"),
            OutcomeKind.Started when o.Count > 0 => new(false, $"Startet – {o.Count} i gang", o.Count == 1 ? element : $"Tiden kører for {Orders(o.Records.Select(r => r.Barcode))}"),
            OutcomeKind.Started => new(false, "Startet", "Scan elementerne, og Hold når du er færdig"),
            OutcomeKind.Ready => new(false, $"Klar – {Elements(o.Count)}", ScanStart),
            OutcomeKind.Unready => new(false, "Fjernet fra klar", o.Count > 0 ? $"{element} · {o.Count} klar" : element),
            OutcomeKind.ReadyCleared => new(false, $"Hold – {Elements(o.Count)} fjernet", "Tiden blev ikke startet"),
            OutcomeKind.Paused => new(false, "Pause", $"{Elements(o.Count)} på pause · tiden er stoppet"),
            OutcomeKind.Resumed when o.Element is not null => new(false, "Fortsætter", $"{element} · {o.Count} i gang"),
            OutcomeKind.Resumed => new(false, "Fortsætter", $"{o.Count} i gang igen"),
            OutcomeKind.OnHold => new(false, "På hold", $"{element} · tiden er stoppet"),
            OutcomeKind.Held => new(false, $"Hold – {o.Count} afsluttet", Held(o.Done)),
            OutcomeKind.NoChange => o.Reason switch
            {
                OutcomeReason.AlreadyPaused => new(true, "Allerede på pause", "Scan Start for at fortsætte"),
                _ => new(true, "Allerede i gang", $"{o.Count} i gang"),
            },
            _ => o.Reason switch
            {
                OutcomeReason.Full => new(true, session ? $"Maks {max} i gang – scan en ud eller Hold" : $"Maks {max} i gang – scan en ud først",
                    $"{element} er ikke startet"),
                OutcomeReason.PauseFirst => new(true, "Pause – scan Start først", $"{element} er ikke startet"),
                OutcomeReason.StartFirst => new(true, "Scan Start først", $"{element} er stadig på hold"),
                OutcomeReason.NothingInProgress => new(true, "Intet i gang", "Scan elementerne og Start først"),
                OutcomeReason.NotUsedHere => new(true, "Kortet bruges ikke her", $"{(string.IsNullOrWhiteSpace(station.Name) ? "Stationen" : station.Name)} kører {ModeName(station.WorkMode)}"),
                OutcomeReason.PalletsNotReady => new(true, Packing.PackingTexts.PalletsNotReady, o.Code?.Raw ?? ""),
                OutcomeReason.UnknownCard => new(true, IsPallet(o.Code) ? "Ukendt pallelabel" : "Ukendt kort", o.Code?.Raw ?? ""),
                _ => new(true, "Ukendt stregkode", $"{o.Code?.Raw} er ikke en elementlabel"),
            },
        };
    }

    // "1 element", "3 elementer".
    static string Elements(int n) => n == 1 ? "1 element" : $"{n} elementer";

    static bool IsPallet(ScanCode? code) =>
        code?.Raw.Trim().ToUpperInvariant().Replace('+', '-').StartsWith(ScanCodes.PalletPrefix, StringComparison.Ordinal) == true;

    // "58556 (2), 58557 (1) · 1 t 12 min": the orders held, in the order they were in progress, how
    // many elements of each, and the time they were worked (pauses left out).
    public static string Held(IReadOnlyList<WorkRecord> done)
    {
        var time = done.Aggregate(TimeSpan.Zero, (t, r) => t + r.Active);
        return $"{Orders(done.Select(r => r.Barcode))} · {Format.Long(time)}";
    }

    // "58556 (2), 58557 (1)": the orders in the order given, how many elements of each.
    static string Orders(IEnumerable<Barcode> elements) =>
        string.Join(", ", elements.GroupBy(b => b.Order).Select(g => $"{g.Key} ({g.Count()})"));
}
