namespace Ventisol.Station.Core;

// What one scan did at a station (docs/plan-scan-commands.md §7.3).
// In, Out, Switched: an element scanned in, out, or in while it stopped the one before (Enkel, "Max i
// gang" 1). Started: START opened a session, nothing stored, or started the elements ready (an In
// each). Paused, Resumed, Held: PAUSE, START after a pause, HOLD (or the stop of one paused element).
// Ready, Unready: an element scanned ready before START, or taken off the ready list again; nothing
// stored. ReadyCleared: HOLD with only elements ready, the list cleared, nothing stored. NoChange: a
// command that set the state the station was already in. Rejected: refused, nothing stored; Reason
// says why.
// CheckedOut: a piece checked out at a Pakning station (docs/plan-packing-checklist.md §2); Packing says more.
// OnHold: one element put on hold by its row button (§13); Resumed with Element: one such element
// going on again (its row button, or a scan of it).
public enum OutcomeKind { In, Out, Switched, Started, Paused, Resumed, Held, NoChange, Rejected, CheckedOut, Ready, Unready, ReadyCleared, OnHold }

// Why an outcome is NoChange or Rejected; the tile turns it into Danish (OutcomeTexts).
// Full: "Max i gang" reached. NotUsedHere: a card or pallet label this Arbejdsform does not use.
// PauseFirst: an element while the station is paused, or one on pause. NothingInProgress: PAUSE or
// HOLD with nothing to stop. AlreadyRunning, AlreadyPaused: START while running, PAUSE while paused.
// UnknownCard: a VS- payload the app does not know. Unreadable: not an element label.
// AlreadyChecked: Pakning, a piece already checked out (NoChange, nothing stored). PalletsNotReady:
// Pakning, a pallet card or label before pallets are built at packing (refused, nothing stored).
// StartFirst: an element on hold resumed while elements scanned ready wait for START (§13).
public enum OutcomeReason { None, Full, NotUsedHere, PauseFirst, NothingInProgress, AlreadyRunning, AlreadyPaused, UnknownCard, Unreadable,
    AlreadyChecked, PalletsNotReady, StartFirst }

// The answer to one scan: what the tile flashes, and the rows to record, in order (Records).
// Element: the element scanned, if one was. Previous: the element a switch stopped. Duration: an
// Out's (or a switch's stopped element's) time worked, a pause left out. Count: In and Out, the
// elements in progress after it; Started, the elements it started (0: none ready); Ready, Unready,
// the elements ready after it; ReadyCleared, how many were cleared; Paused, Resumed, Held, the
// elements it paused, resumed or ended;
// AlreadyRunning, AlreadyPaused, how many are in progress or on pause; Full, the max reached.
// Done: the records it finished, for the day's history. Code: what was scanned.
public sealed record StationOutcome(OutcomeKind Kind, IReadOnlyList<ScanResult> Records)
{
    public OutcomeReason Reason { get; init; }
    public Barcode? Element { get; init; }
    public Barcode? Previous { get; init; }
    public TimeSpan? Duration { get; init; }
    public int Count { get; init; }
    public IReadOnlyList<WorkRecord> Done { get; init; } = [];
    public ScanCode? Code { get; init; }
    // At a Pakning station: what the scan did to the order's checklist, for the tile's words.
    public Packing.PackingNote? Packing { get; init; }

    public static StationOutcome Refused(OutcomeReason reason, Barcode? element = null) =>
        new(OutcomeKind.Rejected, []) { Reason = reason, Element = element };

    public static StationOutcome Unchanged(OutcomeReason reason) => new(OutcomeKind.NoChange, []) { Reason = reason };
}

// How a station answers a scan, by its Arbejdsform. One engine per mode, so no mode grows into one
// long switch: EnkelWorkflow (scan in / scan out, as every station before), SessionWorkflow (Start,
// Pause, Hold). The state they work on is the station's StationState, so the screen, the stop at
// shift end and OptiPeople's machine orders read it the same whatever the mode.
// PackingWorkflow (Pakning, the packing checklist) answers from a PackingStation instead.
public interface IStationWorkflow
{
    StationWorkMode Mode { get; }

    // One scan, classified (ScanCodes.Classify), at now. Every outcome carries Code.
    StationOutcome Handle(ScanCode code, DateTimeOffset now);
}

public static class StationWorkflow
{
    // The engine for the station's Arbejdsform. Pakning only at a packing station (SetupRules): set on
    // another (a hand-edited file) it works as Enkel, so its rows never claim a check-out there.
    public static IStationWorkflow For(StationState state) => state.Station.WorkMode switch
    {
        StationWorkMode.Session => new SessionWorkflow(state),
        StationWorkMode.Pakning when state.Station.Kind == StationKind.Packing => new PackingWorkflow(state, new Packing.PackingStation()),
        _ => new EnkelWorkflow(state),
    };

    // What every mode does with a code it has no use for: a card or pallet label of another mode is
    // refused with the one shared message (plan §3.1); an unknown payload says what it looked like.
    public static StationOutcome NotUsed(ScanCode code) => code switch
    {
        UnknownCode { LooksLikeCommand: true } => StationOutcome.Refused(OutcomeReason.UnknownCard),
        UnknownCode => StationOutcome.Refused(OutcomeReason.Unreadable),
        _ => StationOutcome.Refused(OutcomeReason.NotUsedHere),
    };
}

// Enkel: scan in, scan out (StationState.Scan), exactly as every station worked before Arbejdsform.
// No card is used here.
public sealed class EnkelWorkflow(StationState state) : IStationWorkflow
{
    public StationWorkMode Mode => StationWorkMode.Enkel;

    public StationOutcome Handle(ScanCode code, DateTimeOffset now) =>
        (code is ElementCode e ? Scan(e.Barcode, now) : StationWorkflow.NotUsed(code)) with { Code = code };

    StationOutcome Scan(Barcode barcode, DateTimeOffset now)
    {
        var running = state.Find(barcode.Raw);
        var previous = state.Active.Count > 0 ? state.Active[0] : null;
        var r = state.Scan(barcode, now);
        return r.Kind switch
        {
            ScanKind.Out => new StationOutcome(OutcomeKind.Out, [r])
            {
                Element = barcode,
                Duration = running!.Elapsed(now),
                Count = state.Active.Count,
                Done = [WorkRecord.Chain(r.Station, barcode, running.PassesTo(now), ScanEventKind.Scan)],
            },
            // The stopped element's Out, then the new one's In, at the same time.
            ScanKind.Switched => new StationOutcome(OutcomeKind.Switched,
                [new ScanResult(ScanKind.Out, r.Station, previous!.Barcode, now, r.Duration), new ScanResult(ScanKind.In, r.Station, barcode, now)])
            {
                Element = barcode,
                Previous = previous.Barcode,
                Duration = previous.Elapsed(now),
                Count = 1,
                Done = [WorkRecord.Chain(r.Station, previous.Barcode, previous.PassesTo(now), ScanEventKind.Scan)],
            },
            ScanKind.In => new StationOutcome(OutcomeKind.In, [r]) { Element = barcode, Count = r.ActiveCount },
            _ => StationOutcome.Refused(OutcomeReason.Full, barcode) with { Count = state.MaxActive },
        };
    }
}

// Session: the elements one by one (ready, no clock), START starts them, PAUSE and START for a
// break, HOLD when done (docs/plan-scan-commands.md §2, §5). The rules are StationState's Session methods.
public sealed class SessionWorkflow(StationState state) : IStationWorkflow
{
    public StationWorkMode Mode => StationWorkMode.Session;

    public StationOutcome Handle(ScanCode code, DateTimeOffset now) => (code switch
    {
        ElementCode e => state.SessionScan(e.Barcode, now),
        CommandCode { Command: ScanCommand.Start } => state.Start(now),
        CommandCode { Command: ScanCommand.Pause } => state.Pause(now),
        CommandCode { Command: ScanCommand.Hold } => state.Hold(now),
        _ => StationWorkflow.NotUsed(code),
    }) with { Code = code };
}

// Pakning: every element scanned is checked out of production (docs/plan-packing-checklist.md §2.1),
// on the order's checklist (PackingStation). An element still in progress here from before the
// station was set to Pakning gets its check-out as its Out. Start, Pause and Hold are not used here;
// the pallet cards (VS-UNDO, VS-PRINT, VS-REPRINT, VS-CLEAR) and pallet labels wait for pallets at
// packing (plan step 11) and are refused, nothing stored.
public sealed class PackingWorkflow(StationState state, Packing.PackingStation packing) : IStationWorkflow
{
    public StationWorkMode Mode => StationWorkMode.Pakning;

    public Packing.PackingStation Packing => packing;

    public StationOutcome Handle(ScanCode code, DateTimeOffset now) => (code switch
    {
        ElementCode e => Scan(e.Barcode, now),
        CommandCode { Command: ScanCommand.Undo or ScanCommand.Print or ScanCommand.Reprint or ScanCommand.Clear } or PalletCode =>
            StationOutcome.Refused(OutcomeReason.PalletsNotReady),
        _ => StationWorkflow.NotUsed(code),
    }) with { Code = code };

    StationOutcome Scan(Barcode barcode, DateTimeOffset now)
    {
        var running = state.Find(barcode.Raw);
        var outcome = packing.Scan(state.Station, barcode, now, running);
        // Its In here ends with the check-out (whose row the outcome carries), not with an Out of its own.
        if (running is not null && outcome.Kind == OutcomeKind.CheckedOut) state.Scan(barcode, now);
        return outcome;
    }
}
