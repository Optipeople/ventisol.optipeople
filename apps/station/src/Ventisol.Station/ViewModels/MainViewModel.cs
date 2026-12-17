using System.Collections.ObjectModel;
using System.Reflection;
using CommunityToolkit.Mvvm.ComponentModel;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.ViewModels;

public sealed partial class MainViewModel : ObservableObject
{
    DateTimeOffset _reportRefreshed, _widgetsRefreshed;
    DateTime _day = DateTime.Today;
    // Apply has run once: what it reads after that is new to the screen.
    bool _applied;

    public MainViewModel(IEnumerable<StationConfig> stations)
    {
        Stations = [.. stations.Select(s => new StationViewModel(s))];
        Report = new ReportViewModel(this);
        Tick(DateTimeOffset.Now);
    }

    public IReadOnlyList<StationViewModel> Stations { get; }
    public ReportViewModel Report { get; }

    // Clocks, numbers and lists placed among the stations.
    public ObservableCollection<WidgetViewModel> Widgets { get; } = [];

    // What is done today, as OptiCloud has it (every station, every PC), plus this screen's own
    // scans since it was last read. The widgets and the report count from it.
    public List<WorkRecord> History { get; } = [];

    public string Version { get; } =
        Assembly.GetExecutingAssembly().GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion.Split('+')[0] ?? "?";

    [ObservableProperty] public partial string ClockText { get; private set; } = "";
    [ObservableProperty] public partial string DateText { get; private set; } = "";
    [ObservableProperty] public partial bool ShowingReport { get; set; }

    // The menu's OptiCloud and update rows. Health colours the dot: Ok, Warn or Alarm.
    [ObservableProperty] public partial string CloudText { get; set; } = "Ikke sat op";
    [ObservableProperty] public partial string CloudHealth { get; set; } = "Warn";
    [ObservableProperty] public partial string UpdateText { get; set; } = "Ikke installeret";

    // The screen's role, as set up. A viewer has no scanners, so the menu leaves their rows out.
    public bool IsViewer { get; init; }
    public bool ShowsScanners => !IsViewer;
    public string RoleText => IsViewer ? "Visning" : "Scanstation";
    // What a free station says. Nobody scans at a viewer, so it doesn't ask for a scan (CloudHealth.IdleText).
    [ObservableProperty] public partial string IdleText { get; set; } = "Scan et element";

    // The line over the stations when OptiCloud can't be reached (CloudHealth), else null.
    [ObservableProperty] public partial string? BannerText { get; set; }

    // When the last scan came in anywhere, so updates wait for a quiet moment.
    public DateTimeOffset LastScanAt { get; private set; } = DateTimeOffset.MinValue;

    // Raised for each row a station records (scan in, scan out, a Mark): what goes to OptiCloud.
    public event EventHandler<ScanResult>? Recorded;

    // Raised for every scan that reaches a station, read or not.
    public event EventHandler? Scanned;

    // Raised for every scan that reaches a station (read, refused, unreadable or a repeat): activity
    // there, which moves a stop at shift end on (docs/plan-shift-end.md §4.1). The station's number.
    public event EventHandler<(int Station, DateTimeOffset At)>? Activity;

    readonly RepeatScans _repeats = new();

    // Whether an order is known to exist (an order PDF), to read a label that fits both barcode layouts.
    public Func<int, bool>? OrderExists { get; init; }

    // The highest order number known to exist (the newest order PDF), or null: what keeps a retail
    // code that reads as an order far above it from passing as an element.
    public Func<int?>? NewestOrder { get; init; }

    // The order of the last element read here (kept across restarts by the window), or else of the last
    // one done today: the work going on now.
    int? _lastOrder;
    public int? LastOrder { get => _lastOrder; init => _lastOrder = value; }
    OrderHints Hints => new(OrderExists, _lastOrder ?? History.MaxBy(r => r.End)?.Barcode.Order, NewestOrder?.Invoke());

    // Raised when a scan reads an order other than the last one, so the window can keep it.
    public event EventHandler<int>? LastOrderChanged;

    // A scan from scanner n. The raw text is exactly what the scanner sent.
    // Classified first (ScanCodes.Classify): an element, a command card, a pallet label or unknown.
    // Then the station's workflow answers it (StationViewModel.Handle: Enkel or Session by its
    // Arbejdsform), its rows are recorded in order, and Scanned is raised once.
    // At a Pakning station an element is checked out (PackingWorkflow). One still in progress or on
    // pause at another station on this PC is stopped there first, at the same time (StopReason.CheckedOut),
    // so the order is not left "on a station" (docs/plan-packing-checklist.md §4).
    public void Scan(int scannerNumber, string raw, DateTimeOffset now)
    {
        var station = Stations.FirstOrDefault(s => s.Number == scannerNumber);
        if (station is null) return;
        LastScanAt = now;
        Activity?.Invoke(this, (station.Number, now));

        // A new scan: the strict reading, so a retail code on a box is not taken for an element.
        // An element in progress, on pause or ready at this station is read whatever its order, so it
        // can always be scanned out; its order is not noted as the last one (the strict rules never passed it).
        var code = ScanCodes.Classify(raw, Hints,
            station.State.Active.Select(a => a.Barcode).Concat(station.State.Paused.Select(p => p.Barcode))
                .Concat(station.State.Ready.Select(r => r.Barcode)));
        if (code is ElementCode { Strict: true, Barcode: var read } && _lastOrder != read.Order)
        {
            _lastOrder = read.Order;
            LastOrderChanged?.Invoke(this, read.Order);
        }
        // The scanner read the label (or card) twice: the second read would scan it straight out again.
        if (code is ElementCode e && _repeats.IsRepeat(station.Number, e.Barcode, now)) return;
        if (code is CommandCode c && _repeats.IsRepeat(station.Number, ScanCodes.Prefix + c.Command.ToString().ToUpperInvariant(), now)) return;

        // Pakning: stopped elsewhere first, so its Out goes before the check-out. Only when the scan
        // checks it out: one already checked out writes nothing, here or elsewhere.
        var stoppedAt = station.Packing is { } packing && code is ElementCode piece && packing.WillCheck(piece.Barcode)
            ? StopElsewhere(station, piece.Barcode, now) : null;

        var outcome = station.Handle(code, now);
        History.AddRange(outcome.Done);
        foreach (var r in outcome.Records) Record(station, r);
        if (stoppedAt is not null && outcome is { Kind: OutcomeKind.CheckedOut, Element: { } checkedOut, Packing.Completed: false })
            station.ShowFlash(Core.Packing.PackingTexts.StoppedElsewhere(checkedOut, stoppedAt), now);
        // A check-out, or a piece already checked out that made its order the active one: saved, its
        // list and its history read.
        if (outcome.Kind == OutcomeKind.CheckedOut || outcome.Packing is { Activated: true }) PackingChanged?.Invoke(this, station.Number);
        Answered?.Invoke(this, (station, outcome));
        // The Pakkeliste answers at the next tick, not a second later.
        if (station.IsPakning) _widgetsRefreshed = DateTimeOffset.MinValue;
        Scanned?.Invoke(this, EventArgs.Empty);
    }

    // Raised for every scan a station answered, with its answer (the Pakning station's sound).
    public event EventHandler<(StationViewModel Station, StationOutcome Outcome)>? Answered;

    // Raised after a change to a Pakning station's checklists (its number): a check-out there, another
    // order made active there, or a piece of it scanned in at an assembly station. The window saves packing.json and loads lists.
    public event EventHandler<int>? PackingChanged;

    // The element in progress or on pause at any other station here ends there (an Out, or a Mark
    // for one on pause), as a stop on its tile would. The name of the station it was at, or null.
    string? StopElsewhere(StationViewModel packing, Barcode barcode, DateTimeOffset now)
    {
        string? at = null;
        foreach (var s in Stations.Where(s => s != packing && (s.Has(barcode.Raw) || s.State.FindPaused(barcode.Raw) is not null)).ToList())
            if (Stop(s.Number, barcode.Raw, StopReason.CheckedOut, now)) at ??= s.Label;
        return at;
    }

    // The element barcode at station was stopped in OptiPeople or by hand on its tile: it ends there as
    // an Out, recorded like a scan's. Not a scan: no Scanned, and updates don't wait for it. False when
    // the station no longer has that element in progress (it was scanned out or switched meanwhile).
    // At a station with several in progress only that one ends. One on pause (Session) ends with a
    // Mark, its record done at its pause.
    public bool Stop(int station, string barcode, StopReason reason, DateTimeOffset now)
    {
        var s = Stations.FirstOrDefault(x => x.Number == station);
        if (s?.Stop(barcode, reason, now) is not { } result) return false;
        History.AddRange(result.Done);
        foreach (var r in result.Records) Record(s, r);
        return true;
    }

    // The hold button on an element's row (Session, docs/plan-scan-commands.md §13): Hold on one in
    // progress, Fortsæt on one on hold. Its row is recorded like a scan's, and it counts as activity
    // at the station (a scan's would). The answer, null when the element is neither here.
    public StationOutcome? HoldButton(int station, string barcode, DateTimeOffset now)
    {
        if (Stations.FirstOrDefault(x => x.Number == station) is not { } s) return null;
        var outcome = s.Has(barcode) ? s.HoldOne(barcode, now) : s.ResumeHeld(barcode, now);
        if (outcome is null) return null;
        LastScanAt = now;
        Activity?.Invoke(this, (s.Number, now));
        foreach (var r in outcome.Records) Record(s, r);
        return outcome;
    }

    // Every element on pause at station ends, as a changed Arbejdsform does on Gem
    // (docs/plan-scan-commands.md §4): a Mark with Hold each, recorded like a scan. The rows.
    public IReadOnlyList<ScanResult> EndPaused(int station, DateTimeOffset now)
    {
        if (Stations.FirstOrDefault(x => x.Number == station) is not { } s) return [];
        var ended = s.State.Paused.Select(p => p.Barcode.Raw).ToList()
            .Select(raw => s.Stop(raw, StopReason.Manual, now)).OfType<StationOutcome>().ToList();
        foreach (var o in ended) { History.AddRange(o.Done); foreach (var r in o.Records) Record(s, r); }
        return [.. ended.SelectMany(o => o.Records)];
    }

    // Every element in progress at station stops at at, the stop at shift end (docs/plan-shift-end.md
    // §4.2): an Out each with Event ShiftEnd and its derived ScanId, raised as Recorded in In order,
    // then kept as done; every one on pause (Session) gets a Mark with ShiftEnd. Not a scan: no
    // Scanned, LastScanAt unchanged. The rows, none when nothing was in progress or on pause (the
    // window logs them, with the shift end they follow).
    public IReadOnlyList<ScanResult> ShiftEnd(int station, DateTimeOffset at, DateTimeOffset now)
    {
        if (Stations.FirstOrDefault(x => x.Number == station) is not { } s) return [];
        var (results, done) = s.ShiftEnd(at, now);
        foreach (var r in results) Recorded?.Invoke(this, r);
        History.AddRange(done);
        _widgetsRefreshed = _reportRefreshed = DateTimeOffset.MinValue;
        return results;
    }

    // An In gets its ScanId here, so the station knows it (StationState.NoteInScanId): a stop at
    // shift end derives its own from it.
    // An In at an assembly station of a piece checked out at a Pakning station here sends it back to
    // production on that checklist (rework, docs/plan-packing-checklist.md §4).
    void Record(StationViewModel station, ScanResult r)
    {
        if (r is { Kind: ScanKind.In, ScanId: null })
        {
            r = r with { ScanId = Guid.NewGuid() };
            station.State.NoteInScanId(r.Barcode.Raw, r.ScanId!.Value);
        }
        if (r.Kind == ScanKind.In && station.Config.Kind == StationKind.Assembly)
            foreach (var p in Stations)
                if (p.Packing?.Find(r.Barcode.Order)?.Return(r.Barcode, station.Label, r.At) == true) PackingChanged?.Invoke(this, p.Number);
        // A row of an element on pause at another station here takes it off that paused set, as the
        // replay does (docs/plan-scan-commands.md §5.2): a START there must not resume it too.
        if (r.Kind is ScanKind.In or ScanKind.Out)
            foreach (var s in Stations.Where(s => s != station))
                if (s.LeavePause(r.Barcode.Raw, r.At) is { } left) History.Add(left);
        Recorded?.Invoke(this, r);
    }

    // The latest stop at shift end per station, as the rows have it. flash: new stops flash (a viewer).
    public void ApplyAutoStopped(IReadOnlyDictionary<int, AutoStop> stops, DateTimeOffset now, bool flash)
    {
        foreach (var s in Stations) s.ApplyAutoStop(stops.GetValueOrDefault(s.Number), now, flash);
    }

    // The last element finished at a station today, if any.
    public WorkRecord? LastDoneAt(int station) =>
        History.Where(r => r.Station.Number == station).MaxBy(r => r.End);

    // Today as OptiCloud has it: on start, so a restart loses nothing, and on a viewer every few seconds.
    public void Apply(ReplayResult today, DateTimeOffset now)
    {
        History.Clear();
        History.AddRange(today.Done);
        foreach (var s in Stations)
        {
            s.Restore(today.InProgress.GetValueOrDefault(s.Number) ?? [], today.Paused.GetValueOrDefault(s.Number) ?? [], now);
        }
        // A viewer sees a stop at shift end when its row arrives; the first read only shows the idle line.
        ApplyAutoStopped(today.AutoStopped, now, flash: IsViewer && _applied);
        _applied = true;
        _widgetsRefreshed = _reportRefreshed = DateTimeOffset.MinValue;
    }

    // OptiCloud read again on a scan station: what is done today follows it, so the widgets and the
    // report count other PCs' scans too. The stations here keep their own state: they take the scans.
    public void ApplyDone(ReplayResult today)
    {
        History.Clear();
        History.AddRange(today.Done);
        _widgetsRefreshed = _reportRefreshed = DateTimeOffset.MinValue;
    }

    public void Tick(DateTimeOffset now)
    {
        // The report is about today: at midnight what finished yesterday drops off.
        if (now.Date != _day)
        {
            _day = now.Date;
            History.RemoveAll(r => r.End.Date < _day);
        }

        ClockText = now.ToString("HH':'mm");
        DateText = now.ToString("dddd d. MMMM");
        foreach (var s in Stations) s.Tick(now);

        if (Widgets.Count > 0 && now - _widgetsRefreshed >= TimeSpan.FromSeconds(1)) RefreshWidgets(now);

        if (ShowingReport && now - _reportRefreshed >= TimeSpan.FromSeconds(1))
        {
            Report.Refresh(now);
            _reportRefreshed = now;
        }
    }

    // The widgets refresh at the next tick (a list arrived for a Pakkeliste).
    public void RefreshSoon() => _widgetsRefreshed = DateTimeOffset.MinValue;

    public WidgetViewModel AddWidget(WidgetViewModel w)
    {
        Widgets.Add(w);
        RefreshWidgets(DateTimeOffset.Now);
        return w;
    }

    public void RemoveWidget(string id)
    {
        if (Widgets.FirstOrDefault(w => w.Id == id) is not { } w) return;
        Widgets.Remove(w);
        if (w is DocumentWidget d) d.Document.Close();
    }

    void RefreshWidgets(DateTimeOffset now)
    {
        var states = Stations.Select(s => s.State).ToList();
        var orders = DayReport.Orders(History, states, now);
        var kpis = DayReport.Totals(History, states, now);
        foreach (var w in Widgets) w.Update(now, kpis, orders);
        _widgetsRefreshed = now;
    }

    partial void OnShowingReportChanged(bool value)
    {
        if (value) { Report.Refresh(DateTimeOffset.Now); _reportRefreshed = DateTimeOffset.Now; }
    }
}
