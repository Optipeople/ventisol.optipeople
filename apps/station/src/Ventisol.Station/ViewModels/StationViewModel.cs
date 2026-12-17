using System.Collections.ObjectModel;
using CommunityToolkit.Mvvm.ComponentModel;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.ViewModels;

public enum FlashKind { None, In, Out, Switched, Rejected, ShiftEnd }

// Why an element ended without a scan: stopped in OptiPeople, with the stop button on its tile, at
// shift end, or checked out at a Pakning station while still in progress here.
public enum StopReason { OptiPeople, Manual, ShiftEnd, CheckedOut }

// One tile on the screen: a station, what it works on, for how long, and whether its scanner is there.
// A scan answers on the tile itself, where the operator is already looking. At a station with
// "Max i gang" 1 the tile shows its one element big; with more, a row per element in progress (Rows).
// How a scan is answered is the station's Arbejdsform (Workflow: Enkel or Session, StationWorkflow).
// A Session station on pause turns grey with "PAUSE" and how long, its elements kept with frozen timers.
public sealed partial class StationViewModel : ObservableObject
{
    static readonly TimeSpan FlashOk = TimeSpan.FromSeconds(1.6);
    static readonly TimeSpan FlashRejected = TimeSpan.FromSeconds(4);

    readonly StationConfig config;
    readonly StationState _state;
    DateTimeOffset _flashUntil;

    public StationViewModel(StationConfig config)
    {
        this.config = config;
        _state = new StationState(config);
        Workflow = StationWorkflow.For(_state);
    }

    // The engine that answers a scan here, by the station's Arbejdsform.
    public IStationWorkflow Workflow { get; }

    // A Session station: the tile says so in its header.
    public bool IsSession => Config.WorkMode == StationWorkMode.Session;

    // A Pakning station: its checklists (docs/plan-packing-checklist.md); null at any other.
    public Core.Packing.PackingStation? Packing => (Workflow as PackingWorkflow)?.Packing;
    public bool IsPakning => Packing is not null;

    // Pakning: the tile's short form of the active order ("Ordre 58830 · 12 af 18"), null with none shown.
    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(HasPackingText))]
    public partial string? PackingText { get; private set; }
    public bool HasPackingText => PackingText is not null;

    // Pakning: the words of the last answer here and when, for the Pakkeliste's message line, and the
    // piece scanned last (its row is marked).
    public (OutcomeFlash Flash, DateTimeOffset At)? LastAnswer { get; private set; }
    public Barcode? LastPiece { get; private set; }

    // The short form follows the checklists: after a scan, a list that arrived, two minutes after complete.
    public void RefreshPacking(DateTimeOffset now) =>
        PackingText = Packing?.Shown(now) is { } c ? Core.Packing.PackingTexts.Short(c) : null;

    public StationConfig Config => _state.Station;
    public int Number => config.Number;
    // Its name from OptiPeople, "" while this PC has none (StationNames).
    public string Name => _state.Station.Name;
    public bool HasName => !string.IsNullOrWhiteSpace(Name);
    // What a tile shows to tell the station: its name, or only its number while it has none.
    public string Label => _state.Station.Label;

    // Its machine's name in OptiPeople changed (StationNames).
    public void Rename(string name)
    {
        if (name == Name) return;
        _state.Rename(name);
        OnPropertyChanged(nameof(Name));
        OnPropertyChanged(nameof(HasName));
        OnPropertyChanged(nameof(Label));
        OnPropertyChanged(nameof(Config));
    }

    public int MaxActive => _state.MaxActive;
    // Several elements at once: the tile shows Rows, each with its own timer and stop button.
    public bool IsMulti => MaxActive > 1;

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(ShowsStop))]
    public partial bool IsBusy { get; private set; }
    [ObservableProperty] public partial string? Code { get; private set; }
    [ObservableProperty] public partial string? OrderNumber { get; private set; }
    [ObservableProperty] public partial string? DetailText { get; private set; }
    [ObservableProperty] public partial string ElapsedText { get; private set; } = "";
    // At a station with several: "3 i gang", the state line over the rows.
    [ObservableProperty] public partial string CountText { get; private set; } = "";
    [ObservableProperty] public partial bool ScannerConnected { get; set; } = true;
    // Order documents are set up: the tile shows a button for its element's document.
    [ObservableProperty] public partial bool DocumentsOn { get; set; }
    // A scan station: the tile can stop its element by hand. A viewer records nothing, so never there.
    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(ShowsStop))]
    public partial bool StopOn { get; set; }

    // "Marker efter (timer)": an element in progress longer than this is marked on its row, as one
    // forgotten at a station with several would take a share of the station's time in the reports.
    public TimeSpan MarkAfter { get; set; } = TimeSpan.FromHours(StationSettings.DefaultMarkAfterHours);
    public string MarkText => $"i gang over {(int)MarkAfter.TotalHours} t";

    // The tile's own stop button, for its one element (in progress, or on pause). With several, each row has its own.
    public bool ShowsStop => StopOn && (IsBusy || IsPaused) && !IsMulti;

    // ----- Session (docs/plan-scan-commands.md §2, §7.6)

    // Paused: the grey tile with "PAUSE" and PauseText ("Pause 0:12:40"); the elements stay, frozen.
    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(ShowsStop))]
    public partial bool IsPaused { get; private set; }
    [ObservableProperty] public partial string PauseText { get; private set; } = "";
    // A session started with nothing scanned in yet: "Klar – scan elementer".
    [ObservableProperty] public partial bool IsSessionReady { get; private set; }
    public string ReadyText => OutcomeTexts.Ready;
    // Elements scanned ready before START, no clock yet (plan §2.2): "Klar", "Scan Start for at
    // starte tiden", the element (or a waiting row each) greyed.
    [ObservableProperty] public partial bool IsWaiting { get; private set; }
    // Elements on hold here (plan §13) and nothing in progress: the rows stay, the state says how many.
    [ObservableProperty] public partial bool IsOnlyHeld { get; private set; }

    // Session with rows on a scan station: each row has its hold button (Hold, or Fortsæt on hold).
    public bool HoldOn => IsSession && IsMulti;
    public string ScanStartText => OutcomeTexts.ScanStart;

    // The elements in progress, oldest first, at a station with several (empty at one with 1).
    public ObservableCollection<ActiveRowViewModel> Rows { get; } = [];

    // The tile has a slot per element it may have in progress, up to six (more only while more are
    // in progress), so a row keeps its size as elements come and go.
    public int RowSlots => Math.Max(Math.Min(MaxActive, 6), Rows.Count);

    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(IsFlashOk), nameof(IsFlashWarn))]
    public partial FlashKind Flash { get; private set; }
    [ObservableProperty] public partial string FlashTitle { get; private set; } = "";
    [ObservableProperty] public partial string FlashDetail { get; private set; } = "";

    public bool IsFlashOk => Flash is FlashKind.In or FlashKind.Out or FlashKind.Switched;
    public bool IsFlashWarn => Flash is FlashKind.Rejected or FlashKind.ShiftEnd;

    // ----- Shift end (docs/plan-shift-end.md §2, §6.5)

    // Grace or Overtime: the amber band with the countdown and "Arbejder videre" (scan station only).
    // Stopped: the idle line "Stoppet ved vagtskifte 14:00", until the next scan here or the next shift start.
    [ObservableProperty]
    [NotifyPropertyChangedFor(nameof(ShowsShiftEndBand), nameof(ShowsStoppedLine))]
    public partial ShiftEndState ShiftEndState { get; private set; }
    [ObservableProperty] public partial string ShiftEndTitle { get; private set; } = "";
    [ObservableProperty] public partial string ShiftEndText { get; private set; } = "";
    [ObservableProperty] public partial string StoppedText { get; private set; } = "";

    public bool ShowsShiftEndBand => ShiftEndState is ShiftEndState.Grace or ShiftEndState.Overtime;
    public bool ShowsStoppedLine => ShiftEndState == ShiftEndState.Stopped;

    // The countdown's stop, while one is coming (scan station only).
    ShiftEndDue? _due;
    // The latest stop at shift end here (this PC's, or read from the rows), for the idle line and "Startet igen".
    AutoStop? _autoStop;
    // The stop whose idle line has gone (a scan here, or the next shift start).
    DateTimeOffset? _lineGoneFor;

    public AutoStop? LastAutoStop => _autoStop;

    // The element scanned in last (at a station with 1, the one in progress).
    public Barcode? Current => _state.Current;
    public StationState State => _state;

    public bool Has(string raw) => _state.Has(raw);

    static string Element(Barcode b) => $"Ordre {b.Order} · {b.PositionLabel} · stk. {b.Piece}";

    // A scan here, classified (ScanCodes.Classify): the workflow answers it, the tile flashes its
    // words (OutcomeTexts). The rows to record are the outcome's, in order.
    public StationOutcome Handle(ScanCode code, DateTimeOffset now)
    {
        var outcome = Workflow.Handle(code, now);
        StoppedLineGone(now);
        if (outcome.Kind is not (OutcomeKind.Rejected or OutcomeKind.NoChange)) Show(now);
        if (outcome is { Kind: OutcomeKind.In, Element: { } element } && StoppedAtShiftEnd(element, now) is { } stoppedAt)
            ShowFlash(FlashKind.In, ShiftEndTexts.Restarted, ShiftEndTexts.RestartedDetail(stoppedAt, now), now);
        else
        {
            var flash = OutcomeTexts.Flash(outcome, Config, IsMulti);
            if (IsPakning)
            {
                LastAnswer = (flash, now);
                if (outcome.Packing is not null) LastPiece = outcome.Element;
                RefreshPacking(now);
            }
            ShowFlash(flash.Warn ? FlashKind.Rejected : outcome.Kind switch
            {
                OutcomeKind.Out or OutcomeKind.Paused or OutcomeKind.Held or OutcomeKind.OnHold or OutcomeKind.Unready or OutcomeKind.ReadyCleared => FlashKind.Out,
                OutcomeKind.Switched => FlashKind.Switched,
                _ => FlashKind.In,
            }, flash.Title, flash.Detail, now);
        }
        return outcome;
    }

    // An element in progress ends without a scan (stopped in OptiPeople, or by hand on the tile):
    // the same Out as a scan of it would give, with a flash that says why. One on pause (Session)
    // ends with a Mark (plan §5.2). Null when it is neither here.
    public StationOutcome? Stop(string raw, StopReason reason, DateTimeOffset now)
    {
        if (_state.Find(raw) is not { } running)
        {
            if (_state.EndPaused(raw, now) is not { } ended) return null;
            Show(now);
            ShowFlash(FlashKind.Out, "Stoppet manuelt", $"{Element(ended.Element!)} · {Format.Duration(ended.Duration ?? TimeSpan.Zero)}", now);
            return ended;
        }
        var barcode = running.Barcode;
        var r = _state.Scan(barcode, now);
        var result = new StationOutcome(OutcomeKind.Out, [r])
        {
            Element = barcode,
            Duration = running.Elapsed(now),
            Done = [WorkRecord.Chain(r.Station, barcode, running.PassesTo(now), ScanEventKind.Scan)],
        };
        Show(now);
        var title = reason switch
        {
            StopReason.Manual => "Stoppet manuelt",
            StopReason.ShiftEnd => ShiftEndTexts.Stopped(now),
            StopReason.CheckedOut => "Tjekket ud ved pakning",
            _ => "Stoppet i OptiPeople",
        };
        ShowFlash(reason == StopReason.ShiftEnd ? FlashKind.ShiftEnd : FlashKind.Out, title,
            $"{Element(barcode)} · {Format.Duration(result.Duration ?? TimeSpan.Zero)}", now);
        return result;
    }

    // The hold button on the row of an element in progress (Session, plan §13): it goes on hold, its
    // Pause Out to record. Null when it is not in progress here.
    public StationOutcome? HoldOne(string raw, DateTimeOffset now) => Answer(_state.HoldOne(raw, now), now);

    // Fortsæt on the row of an element on hold: it goes on (an In with Resume), or the refusal (the
    // station on PAUSE, or "Max i gang" reached) flashes. Null when it is not on hold here.
    public StationOutcome? ResumeHeld(string raw, DateTimeOffset now) => Answer(_state.ResumeHeld(raw, now), now);

    // The tile after a hold or a resume by its row button: shown and flashed as a scan's answer.
    StationOutcome? Answer(StationOutcome? outcome, DateTimeOffset now)
    {
        if (outcome is null) return null;
        StoppedLineGone(now);
        if (outcome.Kind != OutcomeKind.Rejected) Show(now);
        var flash = OutcomeTexts.Flash(outcome, Config, IsMulti);
        ShowFlash(flash.Warn ? FlashKind.Rejected : outcome.Kind == OutcomeKind.OnHold ? FlashKind.Out : FlashKind.In, flash.Title, flash.Detail, now);
        return outcome;
    }

    // The element on pause here was scanned at another station: it leaves the paused set, no row, no
    // flash (StationState.LeavePause). Its record, done at its pause; null when it is not on pause here.
    public WorkRecord? LeavePause(string raw, DateTimeOffset now)
    {
        if (_state.LeavePause(raw) is not { } done) return null;
        Show(now);
        return done;
    }

    // Every element in progress here stops at at, a shift end's stop (an Out each, oldest first, each
    // with its derived ScanId); every one on pause is closed (a Mark each). The flash says so, then
    // the idle line until the next scan or shift start. The rows, and the records they finish.
    public (IReadOnlyList<ScanResult> Records, IReadOnlyList<WorkRecord> Done) ShiftEnd(DateTimeOffset at, DateTimeOffset now)
    {
        var (results, done) = _state.EndAll(at, ScanEventKind.ShiftEnd);
        if (results.Count == 0) return (results, done);
        _due = null;
        _autoStop = new AutoStop(at, [.. results.Select(r => r.Barcode)]);
        Show(now);
        ShowFlash(FlashKind.ShiftEnd, ShiftEndTexts.Stopped(at), Elements(_autoStop.Elements), now);
        ShowShiftEnd(now);
        return (results, done);
    }

    // The elements ready here (Session, no clock yet) go with the shift: nothing stored. How many.
    public int ClearReady(DateTimeOffset now)
    {
        var n = _state.ClearReady();
        if (n > 0) Show(now);
        return n;
    }

    // The countdown, from the window's check (scan station only); null when no stop is coming.
    public void ShiftEndComing(ShiftEndDue? due, DateTimeOffset now)
    {
        _due = due;
        ShowShiftEnd(now);
    }

    // The latest stop at shift end here as the rows have it (ReplayResult.AutoStopped), on start and on
    // a viewer at each read. flash: the stop is new to this screen (a viewer seeing the row arrive).
    // A stop this screen already knows keeps its idle line as it is.
    public void ApplyAutoStop(AutoStop? stop, DateTimeOffset now, bool flash)
    {
        if (stop is null || _autoStop is { } known && stop.At <= known.At) return;
        _autoStop = stop;
        if (flash && stop.Elements.Count > 0) ShowFlash(FlashKind.ShiftEnd, ShiftEndTexts.Stopped(stop.At), Elements(stop.Elements), now);
        ShowShiftEnd(now);
    }

    // The idle line goes: a scan here (or, on a viewer, a row after the stop), or the next shift start.
    public void StoppedLineGone(DateTimeOffset now)
    {
        if (_autoStop is not { } stop || _lineGoneFor == stop.At) return;
        _lineGoneFor = stop.At;
        ShowShiftEnd(now);
    }

    // "Ordre 58556 · Pos. 5 · stk. 3", and how many more.
    static string Elements(IReadOnlyList<Barcode> elements) =>
        Element(elements[0]) + (elements.Count > 1 ? $" og {elements.Count - 1} til" : "");

    // When the element was stopped at a shift end here, if that was the station's last stop and within the window.
    DateTimeOffset? StoppedAtShiftEnd(Barcode barcode, DateTimeOffset now) =>
        _autoStop is { } stop && now - stop.At <= CloudSync.Window && stop.Elements.Any(b => b.Raw == barcode.Raw) ? stop.At : null;

    void ShowShiftEnd(DateTimeOffset now)
    {
        var state = ShiftEndTexts.StateOf(_due, now);
        if (_due is { } due && state != ShiftEndState.None)
        {
            ShiftEndTitle = ShiftEndTexts.Title(state, due);
            ShiftEndText = ShiftEndTexts.Countdown(due.DueAt, now);
        }
        else if (!_state.HasWork && _autoStop is { } stop && _lineGoneFor != stop.At && now - stop.At <= CloudSync.Window)
        {
            StoppedText = ShiftEndTexts.Stopped(stop.At);
            state = ShiftEndState.Stopped;
        }
        ShiftEndState = state;
    }

    // What OptiCloud says this station is working on, after a restart or on a viewer: the elements in
    // progress, and those on pause (Session). No flash: nobody just scanned.
    public void Restore(IReadOnlyList<ActiveElement> active, IReadOnlyList<PausedElement> paused, DateTimeOffset now)
    {
        if (active.Count == 0 && paused.Count == 0)
        {
            if (_state.HasWork) { _state.Reset(); Show(now); }
            return;
        }
        // The same elements: only their In's ScanIds may be new, kept for the stop at shift end.
        if (_state.Active.SequenceEqual(active.OrderBy(a => a.Since).TakeLast(MaxActive))
            && _state.Paused.SequenceEqual(paused.OrderBy(p => p.Element.Since).ThenBy(p => p.Barcode.Raw, StringComparer.Ordinal)))
        {
            foreach (var a in active)
                if (a.InScanId is { } id && _state.Find(a.Barcode.Raw) is { InScanId: null }) _state.NoteInScanId(a.Barcode.Raw, id);
            return;
        }
        _state.Restore(active, paused);
        Show(now);
    }

    public void Tick(DateTimeOffset now)
    {
        if (IsBusy) ElapsedText = Format.Duration(_state.Elapsed(now));
        if (IsPaused && _state.PausedSince is { } since) PauseText = OutcomeTexts.PauseTime(now - since);
        if (_due is not null || ShiftEndState != ShiftEndState.None) ShowShiftEnd(now);
        foreach (var r in Rows) r.Tick(now, MarkAfter);
        if (IsPakning) RefreshPacking(now);
        if (Flash != FlashKind.None && now >= _flashUntil) Flash = FlashKind.None;
    }

    // A flash of words worked out elsewhere (the Pakning station's when the piece was stopped at
    // another station on its check-out).
    public void ShowFlash(OutcomeFlash flash, DateTimeOffset now)
    {
        if (IsPakning) LastAnswer = (flash, now);
        ShowFlash(flash.Warn ? FlashKind.Rejected : FlashKind.In, flash.Title, flash.Detail, now);
    }

    void ShowFlash(FlashKind kind, string title, string detail, DateTimeOffset now)
    {
        FlashTitle = title;
        FlashDetail = detail;
        _flashUntil = now + (kind is FlashKind.Rejected or FlashKind.ShiftEnd ? FlashRejected : FlashOk);
        // A second scan while one shows: drop to None first, so the tile flashes again.
        if (Flash != FlashKind.None) Flash = FlashKind.None;
        Flash = kind;
    }

    // The tile after a change: the element scanned in last (or, on pause, the one paused last, its
    // timer frozen; or the one scanned ready last, no timer), and at a station with several, a row per
    // element in progress, on pause or ready. A row that stays as it was keeps its view model.
    void Show(DateTimeOffset now)
    {
        var paused = _state.Paused.Count > 0 ? _state.Paused[^1] : null;
        var ready = _state.Ready.Count > 0 ? _state.Ready[^1] : null;
        if (_state.Current is { } current)
        {
            IsBusy = true;
            Code = current.Raw;
            OrderNumber = current.Order.ToString();
            DetailText = $"{current.PositionLabel} · stk. {current.Piece}";
            ElapsedText = Format.Duration(_state.Elapsed(now));
        }
        else if (paused is not null)
        {
            IsBusy = false;
            Code = paused.Barcode.Raw;
            OrderNumber = paused.Barcode.Order.ToString();
            DetailText = $"{paused.Barcode.PositionLabel} · stk. {paused.Barcode.Piece}";
            ElapsedText = Format.Duration(paused.Before);
        }
        else if (ready is not null)
        {
            IsBusy = false;
            Code = ready.Barcode.Raw;
            OrderNumber = ready.Barcode.Order.ToString();
            DetailText = $"{ready.Barcode.PositionLabel} · stk. {ready.Barcode.Piece}";
            ElapsedText = "";
        }
        else
        {
            IsBusy = false;
            Code = OrderNumber = DetailText = null;
            ElapsedText = "";
        }
        IsPaused = _state.Session == SessionState.Paused;
        PauseText = _state.PausedSince is { } since ? OutcomeTexts.PauseTime(now - since) : "";
        IsSessionReady = IsSession && _state.Session == SessionState.Running && !_state.IsBusy;
        IsWaiting = _state.Session == SessionState.Ready;
        var held = _state.Paused.Count(p => p.Held);
        IsOnlyHeld = held > 0 && !_state.IsBusy;
        CountText = IsWaiting ? OutcomeTexts.ReadyCount(_state.Ready.Count) : OutcomeTexts.ActiveCount(_state.Active.Count, held);
        if (!IsMulti) return;

        var keep = Rows.ToDictionary(r => (r.Element, r.IsPaused, r.IsHeld, r.IsWaiting));
        Rows.Clear();
        foreach (var a in _state.Active)
        {
            var row = keep.GetValueOrDefault((a, false, false, false)) ?? new ActiveRowViewModel(this, a);
            row.Tick(now, MarkAfter);
            Rows.Add(row);
        }
        foreach (var p in _state.Paused)
        {
            var row = keep.GetValueOrDefault((p.Element, true, p.Held, false)) ?? new ActiveRowViewModel(this, p.Element, p);
            row.Tick(now, MarkAfter);
            Rows.Add(row);
        }
        foreach (var r in _state.Ready)
        {
            var element = new ActiveElement(r.Barcode, r.At);
            var row = keep.GetValueOrDefault((element, false, false, true)) ?? new ActiveRowViewModel(this, element, waiting: true);
            row.Tick(now, MarkAfter);
            Rows.Add(row);
        }
        OnPropertyChanged(nameof(RowSlots));
    }
}

// One element in progress on the tile of a station with several: its order, position and piece,
// its own timer and its own stop button. Marked once it has been worked longer than "Marker efter"
// (its active time: a pause left out). On pause (Session, paused given): grey, its timer frozen at
// the time it worked; its stop ends it with a Mark. On hold (paused, Held; plan §13): the same, with
// "på hold siden 10:42" and Fortsæt for its hold button. Waiting (Session, scanned ready before
// START): grey, no timer ("klar"), no stop; Element.Since is when it was scanned ready.
// Session rows in progress have a hold button (Hold); on hold it says Fortsæt.
public sealed partial class ActiveRowViewModel(StationViewModel station, ActiveElement element, PausedElement? paused = null, bool waiting = false) : ObservableObject
{
    public bool IsPaused => paused is not null;
    public bool IsHeld => paused is { Held: true };
    public bool IsWaiting => waiting;
    public bool HasHoldButton => station.HoldOn && !waiting && (paused is null || paused.Held);
    public string HoldButtonText => IsHeld ? "Fortsæt" : "Hold";
    public string HeldText => paused is { Held: true } p ? OutcomeTexts.HeldSince(p.At) : "";
    public StationViewModel Station => station;
    public ActiveElement Element => element;
    public Barcode Barcode => element.Barcode;
    public string Code => element.Barcode.Raw;
    public string OrderNumber => element.Barcode.Order.ToString();
    public string DetailText => $"{element.Barcode.PositionLabel} · stk. {element.Barcode.Piece}";

    [ObservableProperty] public partial string ElapsedText { get; private set; } = "";
    [ObservableProperty] public partial bool IsMarked { get; private set; }

    internal void Tick(DateTimeOffset now, TimeSpan markAfter)
    {
        if (waiting)
        {
            ElapsedText = "klar";
            return;
        }
        var elapsed = paused?.Before ?? element.Elapsed(now);
        ElapsedText = Format.Duration(elapsed < TimeSpan.Zero ? TimeSpan.Zero : elapsed);
        IsMarked = elapsed > markAfter;
    }
}
