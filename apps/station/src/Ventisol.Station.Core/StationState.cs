namespace Ventisol.Station.Core;

// Rejected: nothing is stored. Reason says why, for the log (the tile has its own words).
// Mark: a row that carries no time and never pairs (docs/plan-scan-commands.md §6.1).
public enum ScanKind { In, Out, Switched, Rejected, Mark }

// Why a row was written: the Event column of VentisolScans. Scan is an ordinary scan and is left
// out of the row. The values belong to docs/plan-scan-commands.md §6.1; a newer app may add more.
public enum ScanEventKind { Scan, Pause, Resume, Hold, CheckedOut, Undo, ShiftEnd }

public sealed record ScanResult(ScanKind Kind, StationConfig Station, Barcode Barcode, DateTimeOffset At, TimeSpan? Duration = null, string? Reason = null)
{
    // Why the row is written; Scan for an ordinary scan.
    public ScanEventKind Event { get; init; }

    // When switching orders, this holds the previous order that was stopped.
    public Barcode? Previous { get; init; }

    // In: how many elements are in progress at the station now, this one included.
    public int ActiveCount { get; init; }

    // The row's ScanId when it is fixed here: a ShiftEnd Out's id, derived from its In's
    // (ShiftEndRule.StopId). Null: the row gets a new one.
    public Guid? ScanId { get; init; }
}

// One element in progress at a station, and since when (its latest In). InScanId: the ScanId of its
// In row, for the derived id of a stop at shift end; null until known (an element from an old journal
// line, or not yet noted after a scan). It is not part of what the element is: the same element since
// the same time is equal whether its id is known or not.
// Earlier: at a Session station, the passes of this element's chain before its latest In (it was
// paused and resumed, docs/plan-scan-commands.md §5.2); empty for every other element. Before is
// their sum, the time worked earlier in this session, and Elapsed counts it in.
public sealed record ActiveElement(Barcode Barcode, DateTimeOffset Since, Guid? InScanId = null)
{
    public IReadOnlyList<Pass> Earlier { get; init; } = [];

    public TimeSpan Before => Earlier.Aggregate(TimeSpan.Zero, (t, p) => t + p.Length);

    public TimeSpan Elapsed(DateTimeOffset now) => Before + (now - Since);

    // Its chain's passes when it ends at end: the earlier ones and the latest, Since to end.
    public IReadOnlyList<Pass> PassesTo(DateTimeOffset end) => [.. Earlier, new Pass(Since, end)];

    public bool Equals(ActiveElement? other) =>
        other is not null && Barcode == other.Barcode && Since == other.Since && Earlier.SequenceEqual(other.Earlier);

    public override int GetHashCode() => HashCode.Combine(Barcode, Since, Before);
}

// One element on pause at a Session station: the element as it was in progress (its latest In, its
// earlier passes) and when it was paused (its Pause Out). Before: the time it has worked in this
// session, the pause left out. Its passes end at the pause.
// Held: put on hold by its own row button (docs/plan-scan-commands.md §13), not by the station's
// PAUSE: START leaves it, the shift end keeps it, only its row button or a scan of it resumes it.
// The row is the same Pause Out either way. PauseScanId: that row's ScanId when known, the key of
// this PC's mark that the pause is a hold (HeldMarks). Not part of what the pause is, as InScanId.
public sealed record PausedElement(ActiveElement Element, DateTimeOffset At)
{
    public Barcode Barcode => Element.Barcode;
    public TimeSpan Before => Element.Elapsed(At);
    public IReadOnlyList<Pass> Passes => Element.PassesTo(At);

    public bool Held { get; init; }
    public Guid? PauseScanId { get; init; }

    public bool Equals(PausedElement? other) =>
        other is not null && Element.Equals(other.Element) && At == other.At && Held == other.Held;

    public override int GetHashCode() => HashCode.Combine(Element, At, Held);
}

// One element scanned ready (klar) at a Session station before START, and when: no clock runs and
// nothing is stored for it (docs/plan-scan-commands.md §5.2). START scans it in.
public sealed record ReadyElement(Barcode Barcode, DateTimeOffset At);

// A Session station's state (docs/plan-scan-commands.md §5.1). Idle: nothing in progress, nothing
// paused, nothing ready. Ready: no session, 1 or more elements scanned ready, waiting for START.
// Running: the session is open, 0 or more elements in progress. Paused: the clocks are stopped, the
// elements that were in progress are kept as the paused set. Elements on hold (§13) never make the
// station Paused: they sit beside any of these states.
public enum SessionState { Idle, Ready, Running, Paused }

// What a station is working on: the elements in progress there, oldest first. The first scan of an
// element starts it, a second scan of the same element ends it. What a different element does while
// one is in progress depends on the station's "Max i gang" (StationConfig.MaxActive):
// - 1: it stops the element in progress and starts the new one (Switched).
// - more: it starts beside the others (In), until MaxActive are in progress; one more is Rejected.
// That is Scan, the Enkel rule. A Session station (SessionWorkflow) uses SessionScan and the
// commands Start, Pause and Hold instead (docs/plan-scan-commands.md §5), and keeps its paused set here.
public sealed class StationState(StationConfig station)
{
    public const string FullReason = "max i gang";

    readonly List<ActiveElement> _active = [];
    readonly List<PausedElement> _paused = [];
    // Session: the elements scanned ready before START, in the order scanned. Only in memory: a
    // restart or the shift end clears it, and nothing was stored for them (plan §5.2).
    readonly List<ReadyElement> _ready = [];
    // A session was started (START) and not paused or held since: Running even with nothing in
    // progress. Only in memory: a restart brings it back as Idle (plan §5.1).
    bool _open;

    public StationConfig Station { get; private set; } = station;

    // Its machine is called something else in OptiPeople (StationNames). What is in progress stays.
    public void Rename(string name) => Station = Station with { Name = name };

    public int MaxActive => Math.Clamp(Station.MaxActive, 1, StationConfig.MaxActiveLimit);

    // Oldest first. The last is the one scanned in last.
    public IReadOnlyList<ActiveElement> Active => _active;

    // The elements on pause here (Session), in the order they were in progress: those the station's
    // PAUSE stopped and those on hold (Held). Empty at an Enkel station, unless the rows say otherwise
    // (a viewer, or the Arbejdsform was changed).
    public IReadOnlyList<PausedElement> Paused => _paused;

    // A station-wide PAUSE is on: an element on pause that is not on hold.
    public bool IsStationPaused => _paused.Any(p => !p.Held);

    // When the station was paused: the latest PAUSE of its paused set (holds left out); null with none.
    public DateTimeOffset? PausedSince => IsStationPaused ? _paused.Where(p => !p.Held).Max(p => p.At) : null;

    // The elements scanned ready here (Session), waiting for START, in the order scanned. No clock
    // runs for them, nothing is stored. Empty at every other station.
    public IReadOnlyList<ReadyElement> Ready => _ready;

    public ReadyElement? FindReady(string raw) => _ready.FirstOrDefault(r => r.Barcode.Raw == raw);

    public SessionState Session =>
        _active.Count > 0 || _open ? SessionState.Running
        : IsStationPaused ? SessionState.Paused
        : _ready.Count > 0 ? SessionState.Ready
        : SessionState.Idle;

    // The element scanned in last, and since when: at a station with 1, the one in progress.
    public Barcode? Current => _active.Count > 0 ? _active[^1].Barcode : null;
    public DateTimeOffset? StartedAt => _active.Count > 0 ? _active[^1].Since : null;

    public bool IsBusy => _active.Count > 0;
    public bool IsFull => _active.Count >= MaxActive;

    // Something is in progress or on pause (or on hold) here.
    public bool HasWork => _active.Count > 0 || _paused.Count > 0;

    // Something a stop at shift end ends: in progress, or on pause by PAUSE. On hold stays (§13).
    public bool HasShiftWork => _active.Count > 0 || IsStationPaused;

    public ActiveElement? Find(string raw) => _active.FirstOrDefault(a => a.Barcode.Raw == raw);

    public PausedElement? FindPaused(string raw) => _paused.FirstOrDefault(p => p.Barcode.Raw == raw);

    public bool Has(string raw) => Find(raw) is not null;

    // How long the element scanned in last has been in progress (its time before a pause included).
    public TimeSpan Elapsed(DateTimeOffset now) => _active.Count > 0 ? _active[^1].Elapsed(now) : TimeSpan.Zero;

    public ScanResult Scan(Barcode barcode, DateTimeOffset now)
    {
        // An element in progress here: this scan ends it, whatever else is in progress.
        if (Find(barcode.Raw) is { } running)
        {
            _active.Remove(running);
            return new ScanResult(ScanKind.Out, Station, barcode, now, now - running.Since);
        }

        // One at a time: stop the element in progress, start the new one.
        if (MaxActive == 1 && _active.Count > 0)
        {
            var previous = _active[0];
            _active.Clear();
            Add(new ActiveElement(barcode, now));
            return new ScanResult(ScanKind.Switched, Station, barcode, now, now - previous.Since) { Previous = previous.Barcode, ActiveCount = 1 };
        }

        if (IsFull)
            return new ScanResult(ScanKind.Rejected, Station, barcode, now, Reason: FullReason) { ActiveCount = _active.Count };

        Add(new ActiveElement(barcode, now));
        return new ScanResult(ScanKind.In, Station, barcode, now) { ActiveCount = _active.Count };
    }

    // ----- Session (docs/plan-scan-commands.md §5.2)

    // An element at a Session station. In progress: it ends (Out), the session goes on. Ready: it
    // leaves the ready list, nothing stored. On hold: it goes on (ResumeHeld, §13). On pause, or the
    // station paused: refused (scan Start first). Beyond "Max i gang" (in progress and ready together): refused; Session never switches,
    // also with 1. Running: it starts beside the others. Idle or Ready: it is scanned ready, no clock,
    // nothing stored, until START (plan §2.2).
    public StationOutcome SessionScan(Barcode barcode, DateTimeOffset now)
    {
        if (Find(barcode.Raw) is { } running)
        {
            _active.Remove(running);
            return new StationOutcome(OutcomeKind.Out, [new ScanResult(ScanKind.Out, Station, barcode, now, now - running.Since)])
            {
                Element = barcode,
                Duration = running.Elapsed(now),
                Count = _active.Count,
                Done = [WorkRecord.Chain(Station, barcode, running.PassesTo(now), ScanEventKind.Scan)],
            };
        }
        if (FindReady(barcode.Raw) is { } ready)
        {
            _ready.Remove(ready);
            return new StationOutcome(OutcomeKind.Unready, []) { Element = barcode, Count = _ready.Count };
        }
        if (FindPaused(barcode.Raw) is { Held: true }) return ResumeHeld(barcode.Raw, now)!;
        if (FindPaused(barcode.Raw) is not null || Session == SessionState.Paused)
            return StationOutcome.Refused(OutcomeReason.PauseFirst, barcode);
        if (_active.Count + _ready.Count >= MaxActive)
            return StationOutcome.Refused(OutcomeReason.Full, barcode) with { Count = MaxActive };
        if (Session != SessionState.Running)
        {
            _ready.Add(new ReadyElement(barcode, now));
            return new StationOutcome(OutcomeKind.Ready, []) { Element = barcode, Count = _ready.Count };
        }

        Add(new ActiveElement(barcode, now));
        return new StationOutcome(OutcomeKind.In, [new ScanResult(ScanKind.In, Station, barcode, now) { ActiveCount = _active.Count }])
        {
            Element = barcode,
            Count = _active.Count,
        };
    }

    // START. Something on pause: every paused element is scanned in again (an In with Resume each),
    // stamped 1 ms apart in the order they were in progress, so the one scanned in last stays the last
    // (plan §5.2). Running: nothing (commands set a state). Elements ready: each is scanned in (an
    // ordinary In) at the START, stamped 1 ms apart in the order they were scanned ready, for the same
    // reason; their clock starts here (plan §2.2). Idle: the session opens, nothing stored.
    // Elements on hold are not paused by PAUSE: they stay on hold (§13).
    public StationOutcome Start(DateTimeOffset now)
    {
        if (IsStationPaused)
        {
            var resumed = _paused.Where(p => !p.Held).OrderBy(p => p.Element.Since).ToList();
            _paused.RemoveAll(resumed.Contains);
            var records = new List<ScanResult>();
            foreach (var (p, i) in resumed.Select((p, i) => (p, i)))
            {
                var at = now.AddMilliseconds(i);
                Add(new ActiveElement(p.Barcode, at) { Earlier = p.Passes });
                records.Add(new ScanResult(ScanKind.In, Station, p.Barcode, at) { Event = ScanEventKind.Resume });
            }
            _open = true;
            return new StationOutcome(OutcomeKind.Resumed, [.. records.Select(r => r with { ActiveCount = _active.Count })])
            {
                Count = records.Count,
            };
        }
        if (Session == SessionState.Running) return StationOutcome.Unchanged(OutcomeReason.AlreadyRunning) with { Count = _active.Count };
        _open = true;
        if (_ready.Count == 0) return new StationOutcome(OutcomeKind.Started, []);
        var ready = _ready.ToList();
        _ready.Clear();
        var rows = new List<ScanResult>();
        foreach (var (r, i) in ready.Select((r, i) => (r, i)))
        {
            var at = now.AddMilliseconds(i);
            Add(new ActiveElement(r.Barcode, at));
            rows.Add(new ScanResult(ScanKind.In, Station, r.Barcode, at));
        }
        return new StationOutcome(OutcomeKind.Started, [.. rows.Select(r => r with { ActiveCount = _active.Count })])
        {
            Count = rows.Count,
            Element = rows.Count == 1 ? rows[0].Barcode : null,
        };
    }

    // PAUSE. Every element in progress is scanned out (an Out with Pause, its segment since its last
    // In) and kept on pause with its time so far. Already paused: nothing. Nothing in progress: refused.
    public StationOutcome Pause(DateTimeOffset now)
    {
        if (_active.Count == 0)
            return Session == SessionState.Paused
                ? StationOutcome.Unchanged(OutcomeReason.AlreadyPaused) with { Count = _paused.Count(p => !p.Held) }
                : StationOutcome.Refused(OutcomeReason.NothingInProgress);
        var records = _active.Select(a => new ScanResult(ScanKind.Out, Station, a.Barcode, now, now - a.Since) { Event = ScanEventKind.Pause }).ToList();
        _paused.AddRange(_active.Select(a => new PausedElement(a, now)));
        _active.Clear();
        _open = false;
        return new StationOutcome(OutcomeKind.Paused, records) { Count = records.Count };
    }

    // Does the HOLD card end the elements on hold (§13)? Decided "no for now" (2026-12-17): they stay
    // on hold, no row, their held.json marks kept, until Fortsæt, a scan of them or the row stop.
    // Set true to have HOLD end them with the rest again (a Mark with Hold each).
    const bool HoldEndsHeld = false;

    // HOLD: the session ends. Every element in progress is scanned out (an Out with Hold), every
    // paused one is closed (a Mark with Hold, no time); those on hold stay (HoldEndsHeld). The ready
    // list is cleared, nothing stored for it (ReadyCleared when that was all). Nothing in progress,
    // paused or ready (held ones left out): refused (and a session open with nothing in it ends too:
    // nothing was stored for it).
    public StationOutcome Hold(DateTimeOffset now)
    {
        _open = false;
        var cleared = ClearReady();
        Func<PausedElement, bool> ends = p => HoldEndsHeld || !p.Held;
        if (_active.Count == 0 && !_paused.Any(ends))
            return cleared > 0
                ? new StationOutcome(OutcomeKind.ReadyCleared, []) { Count = cleared }
                : StationOutcome.Refused(OutcomeReason.NothingInProgress);
        var (records, done) = EndAll(now, ScanEventKind.Hold, _ => true, ends);
        return new StationOutcome(OutcomeKind.Held, records) { Count = records.Count, Done = done };
    }

    // One paused element ends without a scan (the stop on its tile row, on pause or on hold): a Mark
    // with Hold, its record done at its pause. Null when it is not on pause here.
    public StationOutcome? EndPaused(string raw, DateTimeOffset now)
    {
        if (FindPaused(raw) is not { } p) return null;
        var (records, done) = EndAll(now, ScanEventKind.Hold, _ => false, x => x == p);
        return new StationOutcome(OutcomeKind.Held, records) { Element = p.Barcode, Count = 1, Duration = p.Before, Done = done };
    }

    // ----- Hold one element (docs/plan-scan-commands.md §13)

    // The hold button on an element's row: it alone is scanned out (an Out with Pause, as PAUSE writes
    // it, its ScanId fixed here for this PC's mark, HeldMarks) and kept on hold with its time so far.
    // The session goes on for the others. Null when it is not in progress here.
    public StationOutcome? HoldOne(string raw, DateTimeOffset now)
    {
        if (Find(raw) is not { } a) return null;
        var id = Guid.NewGuid();
        _active.Remove(a);
        _paused.Add(new PausedElement(a, now) { Held = true, PauseScanId = id });
        _open = true;
        return new StationOutcome(OutcomeKind.OnHold,
            [new ScanResult(ScanKind.Out, Station, a.Barcode, now, now - a.Since) { Event = ScanEventKind.Pause, ScanId = id }])
        {
            Element = a.Barcode,
            Duration = a.Elapsed(now),
            Count = _active.Count,
        };
    }

    // An element on hold goes on (its row's Fortsæt, or a scan of it): an In with Resume, so its chain
    // goes on. Refused while the station is on PAUSE (scan Start first: no clock starts in a break),
    // while elements scanned ready wait for START (StartFirst), and beyond "Max i gang" (in progress and ready together). The session is open after it. Null
    // when it is not on hold here.
    public StationOutcome? ResumeHeld(string raw, DateTimeOffset now)
    {
        if (FindPaused(raw) is not { Held: true } p) return null;
        if (Session == SessionState.Paused) return StationOutcome.Refused(OutcomeReason.PauseFirst, p.Barcode);
        // Elements scanned ready wait for START: resuming now would open the session past them.
        if (Session == SessionState.Ready) return StationOutcome.Refused(OutcomeReason.StartFirst, p.Barcode);
        if (_active.Count + _ready.Count >= MaxActive) return StationOutcome.Refused(OutcomeReason.Full, p.Barcode) with { Count = MaxActive };
        _paused.Remove(p);
        Add(new ActiveElement(p.Barcode, now) { Earlier = p.Passes });
        _open = true;
        return new StationOutcome(OutcomeKind.Resumed,
            [new ScanResult(ScanKind.In, Station, p.Barcode, now) { Event = ScanEventKind.Resume, ActiveCount = _active.Count }])
        {
            Element = p.Barcode,
            Count = _active.Count,
        };
    }

    // A row of the element at another station (an ordinary In there, plan §5.2) takes it off the
    // paused set here, with no row of its own: its record is done at its pause, as ScanReplay ends it
    // (Event Pause). A later START here resumes the rest. Null when it is not on pause here.
    public WorkRecord? LeavePause(string raw)
    {
        if (FindPaused(raw) is not { } p) return null;
        _paused.Remove(p);
        return WorkRecord.Chain(Station, p.Barcode, p.Passes, ScanEventKind.Pause);
    }

    // Every paused element ends, as a changed Arbejdsform does on Gem (plan §4): a Mark with Hold
    // each. The elements in progress stay.
    public (IReadOnlyList<ScanResult> Records, IReadOnlyList<WorkRecord> Done) EndAllPaused(DateTimeOffset now) =>
        EndAll(now, ScanEventKind.Hold, _ => false, _ => true);

    // The ready list is cleared, nothing stored (HOLD, the shift end). How many were ready.
    public int ClearReady()
    {
        var n = _ready.Count;
        _ready.Clear();
        return n;
    }

    // A shift of schedule ended after the first element was scanned ready, at or before now: the
    // ready list goes with the shift (plan §5.3). False with nothing ready or no schedule.
    public bool ReadyOutlivedShift(ShiftSchedule? schedule, DateTimeOffset now, TimeZoneInfo zone)
    {
        if (schedule is null || _ready.Count == 0) return false;
        var first = _ready.Min(r => r.At);
        return schedule.Spans(first, now, zone).Any(s => s.End > first && s.End <= now);
    }

    // ----- Restore

    // Back to what OptiCloud holds, after a restart or on a viewer: this element in progress since then,
    // and nothing else.
    public void Restore(Barcode barcode, DateTimeOffset startedAt) => Restore([new ActiveElement(barcode, startedAt)]);

    // The same for every element in progress here. More than MaxActive: the latest ones. The paused
    // set too, as the rows have it (none given: none on pause). A session with nothing stored
    // (Running with no element) is not in the rows: the station is Idle after it. The ready list (not
    // in the rows either) stays while nothing is in progress or on pause, else it is cleared.
    public void Restore(IEnumerable<ActiveElement> active, IEnumerable<PausedElement>? paused = null)
    {
        _active.Clear();
        foreach (var a in active.OrderBy(a => a.Since).TakeLast(MaxActive)) Add(a);
        _paused.Clear();
        if (paused is not null) _paused.AddRange(paused.OrderBy(p => p.Element.Since).ThenBy(p => p.Barcode.Raw, StringComparer.Ordinal));
        _open = false;
        if (HasWork) _ready.Clear();
    }

    // Nothing in progress or on pause, as OptiCloud has it. The ready list stays: it is not stored.
    public void Reset()
    {
        _active.Clear();
        _paused.Clear();
        _open = false;
    }

    // The In row of an element in progress here was recorded with this ScanId. False when it is not in progress.
    public bool NoteInScanId(string raw, Guid scanId)
    {
        var i = _active.FindIndex(a => a.Barcode.Raw == raw);
        if (i < 0) return false;
        _active[i] = _active[i] with { InScanId = scanId };
        return true;
    }

    // Every element in progress since at or before at ends at at (an Out each, oldest first), with ev
    // as its Event: the stop at shift end (docs/plan-shift-end.md §4.2), all at the same time. An
    // element scanned in after at is not stopped and stays in progress: an Out before its In is no
    // pass (a catch-up stopping yesterday's element after this morning's In). A ShiftEnd Out gets its
    // derived ScanId (ShiftEndRule.StopId).
    public IReadOnlyList<ScanResult> StopAll(DateTimeOffset at, ScanEventKind ev)
    {
        var stopped = _active.Where(a => a.Since <= at).ToList();
        var results = stopped.Select(a => Out(a, at, ev)).ToList();
        _active.RemoveAll(stopped.Contains);
        return results;
    }

    // The stop at shift end of everything here (docs/plan-shift-end.md §2.4): as StopAll for the
    // elements in progress, then a Mark with ev for each one on pause since at or before at (it closes
    // the pause, no time). One on hold stays on the station (§13), but the session ends with the shift
    // when nothing is left in progress. The rows in that order, and the records they finish. At an
    // Enkel station nothing is on pause, so it is StopAll.
    public (IReadOnlyList<ScanResult> Records, IReadOnlyList<WorkRecord> Done) EndAll(DateTimeOffset at, ScanEventKind ev)
    {
        var ended = EndAll(at, ev, a => a.Since <= at, p => !p.Held && p.At <= at);
        if (ended.Records.Count > 0 && _active.Count == 0) _open = false;
        return ended;
    }

    (IReadOnlyList<ScanResult> Records, IReadOnlyList<WorkRecord> Done) EndAll(DateTimeOffset at, ScanEventKind ev,
        Func<ActiveElement, bool> endActive, Func<PausedElement, bool> endPaused)
    {
        var stopped = _active.Where(endActive).ToList();
        var closed = _paused.Where(endPaused).ToList();
        var records = stopped.Select(a => Out(a, at, ev)).Concat(closed.Select(p => Mark(p, at, ev))).ToList();
        var done = stopped.Select(a => WorkRecord.Chain(Station, a.Barcode, a.PassesTo(at), ev))
            .Concat(closed.Select(p => WorkRecord.Chain(Station, p.Barcode, p.Passes, ev))).ToList();
        _active.RemoveAll(stopped.Contains);
        _paused.RemoveAll(closed.Contains);
        if (!HasWork) _open = false;
        return (records, done);
    }

    ScanResult Out(ActiveElement a, DateTimeOffset at, ScanEventKind ev) => new(ScanKind.Out, Station, a.Barcode, at, at - a.Since)
    {
        Event = ev,
        ScanId = ev == ScanEventKind.ShiftEnd ? ShiftEndRule.StopId(a, Station.Number) : null,
    };

    // A paused element's Mark: no time. At shift end its id is derived from its last In's, as that
    // In's Out would have been (that In was closed by its Pause Out, so no ShiftEnd Out shares it).
    ScanResult Mark(PausedElement p, DateTimeOffset at, ScanEventKind ev) => new(ScanKind.Mark, Station, p.Barcode, at)
    {
        Event = ev,
        ScanId = ev == ScanEventKind.ShiftEnd ? ShiftEndRule.StopId(p.Element, Station.Number) : null,
    };

    // In order of Since; one with the same Since goes after, so the last is the one scanned last.
    void Add(ActiveElement a)
    {
        var at = _active.FindLastIndex(x => x.Since <= a.Since) + 1;
        _active.Insert(at, a);
    }
}
