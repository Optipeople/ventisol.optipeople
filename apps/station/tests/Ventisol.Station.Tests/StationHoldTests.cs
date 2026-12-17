using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Tests;

// Hold one element at a Session station (docs/plan-scan-commands.md §13): its row's button puts it
// on hold (a Pause Out), Fortsæt or a scan of it resumes it (a Resume In). START, PAUSE and the shift
// end leave it, and HOLD too (for now); a restart brings it back on hold.
public class StationHoldTests
{
    static readonly DateTimeOffset T0 = new(2026, 10, 21, 8, 0, 0, TimeSpan.FromHours(2));
    static Barcode Code(string raw) => Barcode.TryParse(raw, out var b) ? b : throw new ArgumentException(raw);
    static ScanCode Scan(string raw, params Barcode[] known) => ScanCodes.Classify(raw, null, known);
    static readonly ScanCode Start = ScanCodes.Classify("VS-START", null);
    static readonly ScanCode Pause = ScanCodes.Classify("VS-PAUSE", null);
    static readonly ScanCode Hold = ScanCodes.Classify("VS-HOLD", null);

    const string A = "058556050103", B = "058557010101", C = "058558020101", D = "058556050101";

    static (StationState State, IStationWorkflow Flow) Running(int max, params string[] elements)
    {
        var state = new StationState(StationConfig.Defaults[2] with { MaxActive = max, WorkMode = StationWorkMode.Session });
        var flow = StationWorkflow.For(state);
        flow.Handle(Start, T0);
        foreach (var e in elements) flow.Handle(Scan(e), T0);
        return (state, flow);
    }

    [Fact]
    public void Hold_one_of_several_writes_its_pause_out_and_the_others_run_on()
    {
        var (s, _) = Running(6, A, B, C);

        var r = s.HoldOne(B, T0.AddMinutes(20))!;

        Assert.Equal((OutcomeKind.OnHold, B, 2), (r.Kind, r.Element!.Raw, r.Count));
        var row = Assert.Single(r.Records);
        Assert.Equal((ScanKind.Out, B, ScanEventKind.Pause, TimeSpan.FromMinutes(20)), (row.Kind, row.Barcode.Raw, row.Event, row.Duration!.Value));
        Assert.NotNull(row.ScanId);
        var held = Assert.Single(s.Paused);
        Assert.True(held.Held);
        Assert.Equal(row.ScanId, held.PauseScanId);
        Assert.Equal([A, C], s.Active.Select(a => a.Barcode.Raw));
        Assert.Equal(SessionState.Running, s.Session);
        Assert.Null(s.PausedSince);
        Assert.Null(s.HoldOne(B, T0.AddMinutes(21)));
    }

    [Fact]
    public void Holding_every_element_keeps_the_station_running_and_a_new_scan_starts_at_once()
    {
        var (s, flow) = Running(2, A, B);
        s.HoldOne(A, T0.AddMinutes(10));
        s.HoldOne(B, T0.AddMinutes(11));

        Assert.Equal(SessionState.Running, s.Session);
        Assert.False(s.IsStationPaused);
        Assert.False(s.IsFull);

        // Held ones do not count toward "Max i gang" (2 here).
        var c = flow.Handle(Scan(C), T0.AddMinutes(12));
        var d = flow.Handle(Scan(D), T0.AddMinutes(13));
        Assert.Equal((OutcomeKind.In, OutcomeKind.In), (c.Kind, d.Kind));
        Assert.Equal([C, D], s.Active.Select(a => a.Barcode.Raw));
    }

    [Fact]
    public void Start_does_not_resume_held_ones_but_resumes_those_paused_by_pause()
    {
        var (s, flow) = Running(6, A, B, C);
        s.HoldOne(A, T0.AddMinutes(10));
        var p = flow.Handle(Pause, T0.AddMinutes(30));

        Assert.Equal((OutcomeKind.Paused, 2), (p.Kind, p.Count));
        Assert.Equal(SessionState.Paused, s.Session);
        Assert.Equal(T0.AddMinutes(30), s.PausedSince);

        var r = flow.Handle(Start, T0.AddMinutes(45));

        Assert.Equal((OutcomeKind.Resumed, 2), (r.Kind, r.Count));
        Assert.Equal([B, C], r.Records.Select(x => x.Barcode.Raw));
        Assert.Equal([B, C], s.Active.Select(a => a.Barcode.Raw));
        var held = Assert.Single(s.Paused);
        Assert.Equal((A, true), (held.Barcode.Raw, held.Held));
        Assert.Equal(SessionState.Running, s.Session);
    }

    [Fact]
    public void Start_with_only_held_ones_does_nothing_to_them()
    {
        var (s, flow) = Running(6, A);
        s.HoldOne(A, T0.AddMinutes(10));

        var r = flow.Handle(Start, T0.AddMinutes(20));

        Assert.Equal((OutcomeKind.NoChange, OutcomeReason.AlreadyRunning), (r.Kind, r.Reason));
        Assert.Empty(r.Records);
        Assert.True(Assert.Single(s.Paused).Held);
    }

    [Fact]
    public void A_scan_of_a_held_element_resumes_it_and_its_chain_goes_on()
    {
        var (s, flow) = Running(6, A, B);
        s.HoldOne(A, T0.AddMinutes(10));

        var r = flow.Handle(Scan(A, Code(A)), T0.AddMinutes(40));

        Assert.Equal((OutcomeKind.Resumed, A, 2), (r.Kind, r.Element!.Raw, r.Count));
        var row = Assert.Single(r.Records);
        Assert.Equal((ScanKind.In, ScanEventKind.Resume, T0.AddMinutes(40)), (row.Kind, row.Event, row.At));
        Assert.Empty(s.Paused);
        Assert.Equal(TimeSpan.FromMinutes(10), s.Find(A)!.Before);

        // Scanned out later: one record, the hold left out.
        var done = Assert.Single(flow.Handle(Scan(A, Code(A)), T0.AddMinutes(50)).Done);
        Assert.Equal(TimeSpan.FromMinutes(20), done.Active);
        Assert.Equal(2, done.Passes!.Count);
    }

    [Fact]
    public void Resuming_a_held_element_respects_max_i_gang()
    {
        var (s, flow) = Running(2, A, B);
        s.HoldOne(A, T0.AddMinutes(10));
        flow.Handle(Scan(C), T0.AddMinutes(11));

        var scan = flow.Handle(Scan(A, Code(A)), T0.AddMinutes(12));
        var button = s.ResumeHeld(A, T0.AddMinutes(12))!;

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.Full, 2), (scan.Kind, scan.Reason, scan.Count));
        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.Full), (button.Kind, button.Reason));
        Assert.Empty(scan.Records);
        Assert.True(Assert.Single(s.Paused).Held);
    }

    [Fact]
    public void A_held_element_is_not_resumed_during_a_station_pause()
    {
        var (s, flow) = Running(6, A, B);
        s.HoldOne(A, T0.AddMinutes(10));
        flow.Handle(Pause, T0.AddMinutes(20));

        var scan = flow.Handle(Scan(A, Code(A)), T0.AddMinutes(25));
        var button = s.ResumeHeld(A, T0.AddMinutes(25))!;

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.PauseFirst), (scan.Kind, scan.Reason));
        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.PauseFirst), (button.Kind, button.Reason));
        Assert.Contains(s.Paused, p => p.Barcode.Raw == A && p.Held);
    }

    [Fact]
    public void Resume_after_a_restart_with_only_held_ones_opens_the_session()
    {
        var s = new StationState(StationConfig.Defaults[2] with { MaxActive = 4, WorkMode = StationWorkMode.Session });
        s.Restore([], [new PausedElement(new ActiveElement(Code(A), T0), T0.AddMinutes(10)) { Held = true }]);
        Assert.Equal(SessionState.Idle, s.Session);

        var r = s.ResumeHeld(A, T0.AddMinutes(30))!;

        Assert.Equal(OutcomeKind.Resumed, r.Kind);
        Assert.Equal(SessionState.Running, s.Session);
    }

    [Fact]
    public void The_shift_end_keeps_held_ones_and_ends_the_rest()
    {
        var (s, flow) = Running(6, A, B, C);
        s.HoldOne(A, T0.AddMinutes(10));
        s.HoldOne(B, T0.AddMinutes(11));
        flow.Handle(Pause, T0.AddMinutes(20));
        Assert.True(s.HasShiftWork);

        var (records, done) = s.EndAll(T0.AddHours(6), ScanEventKind.ShiftEnd);

        Assert.Equal([(ScanKind.Mark, C)], records.Select(r => (r.Kind, r.Barcode.Raw)));
        Assert.Single(done);
        Assert.Equal([A, B], s.Paused.Select(p => p.Barcode.Raw));
        Assert.All(s.Paused, p => Assert.True(p.Held));
        Assert.False(s.HasShiftWork);
        Assert.True(s.HasWork);
        // The session ended with the shift: the next element waits for START.
        Assert.Equal(SessionState.Idle, s.Session);
        Assert.Equal(OutcomeKind.Ready, flow.Handle(Scan(D), T0.AddHours(20)).Kind);
    }

    [Fact]
    public void A_held_element_waits_while_elements_scanned_ready_wait_for_start()
    {
        var s = new StationState(StationConfig.Defaults[2] with { MaxActive = 4, WorkMode = StationWorkMode.Session });
        var flow = StationWorkflow.For(s);
        s.Restore([], [new PausedElement(new ActiveElement(Code(A), T0), T0.AddMinutes(10)) { Held = true }]);
        Assert.Equal(OutcomeKind.Ready, flow.Handle(Scan(C), T0.AddMinutes(20)).Kind);

        var r = flow.Handle(Scan(A, Code(A)), T0.AddMinutes(21));

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.StartFirst), (r.Kind, r.Reason));
        Assert.Equal("Scan Start først", OutcomeTexts.Flash(r, s.Station, true).Title);
        Assert.Equal(OutcomeKind.Started, flow.Handle(Start, T0.AddMinutes(22)).Kind);
        Assert.Equal(OutcomeKind.Resumed, flow.Handle(Scan(A, Code(A)), T0.AddMinutes(23)).Kind);
    }

    [Fact]
    public void The_shift_end_watch_does_not_count_down_for_held_ones_only()
    {
        var station = new StationConfig(1, "Station 10", MaxActive: 3, WorkMode: StationWorkMode.Session);
        var s = new StationState(station);
        s.Restore([], [new PausedElement(new ActiveElement(Code(A), T0), T0.AddMinutes(10)) { Held = true }]);
        var watch = new ShiftEndWatch(cloudSetUp: false, started: T0);
        watch.Loaded(new LoadedScans([], T0));

        var check = watch.Check(s, ShiftSchedule.Standard(new(6, 0), new(14, 0)), [], TimeSpan.FromMinutes(60), T0.AddHours(20), TimeZoneInfo.Utc);

        Assert.Equal(ShiftEndVerdict.Nothing, check.Verdict);
    }

    // HOLD leaves held ones on hold (decided "no for now", 2026-12-17; StationState.HoldEndsHeld).
    [Fact]
    public void The_hold_card_leaves_held_ones_on_hold()
    {
        var (s, flow) = Running(6, A, B, C);
        s.HoldOne(A, T0.AddMinutes(10));
        flow.Handle(Pause, T0.AddMinutes(20));
        flow.Handle(Start, T0.AddMinutes(25));
        s.HoldOne(B, T0.AddMinutes(27));
        flow.Handle(Pause, T0.AddMinutes(28));

        var r = flow.Handle(Hold, T0.AddMinutes(30));

        // C (paused by PAUSE) is closed; A and B (on hold) get no row.
        Assert.Equal((OutcomeKind.Held, 1), (r.Kind, r.Count));
        Assert.Equal([(ScanKind.Mark, C)], r.Records.Select(x => (x.Kind, x.Barcode.Raw)));
        Assert.Equal([A, B], s.Paused.Select(p => p.Barcode.Raw));
        Assert.All(s.Paused, p => Assert.True(p.Held));
        Assert.Equal(SessionState.Idle, s.Session);
        Assert.False(s.IsStationPaused);

        // A new session as at any Idle station: scan ready, START. A held one resumes on its scan;
        // the row stop ends the other.
        Assert.Equal(OutcomeKind.Ready, flow.Handle(Scan(D), T0.AddMinutes(31)).Kind);
        Assert.Equal(OutcomeKind.Started, flow.Handle(Start, T0.AddMinutes(31)).Kind);
        Assert.True(s.FindPaused(A)!.Held);
        Assert.Equal(OutcomeKind.Resumed, flow.Handle(Scan(A), T0.AddMinutes(32)).Kind);
        Assert.Equal([D, A], s.Active.Select(a => a.Barcode.Raw));
        Assert.Equal(ScanKind.Mark, s.EndPaused(B, T0.AddMinutes(33))!.Records[0].Kind);
        Assert.Empty(s.Paused);
    }

    [Fact]
    public void The_hold_card_with_only_held_ones_says_nothing_in_progress()
    {
        var (s, flow) = Running(6, A);
        s.HoldOne(A, T0.AddMinutes(10));

        var r = flow.Handle(Hold, T0.AddMinutes(30));

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.NothingInProgress), (r.Kind, r.Reason));
        Assert.Empty(r.Records);
        Assert.True(Assert.Single(s.Paused).Held);
        Assert.Equal(SessionState.Idle, s.Session);
    }

    [Fact]
    public void After_the_hold_card_a_restart_keeps_a_held_one_on_hold()
    {
        var (s, flow) = Running(6, A, B);
        var rows = Rows(new StationOutcome(OutcomeKind.In,
            [new ScanResult(ScanKind.In, s.Station, Code(A), T0) { ScanId = Guid.NewGuid() },
             new ScanResult(ScanKind.In, s.Station, Code(B), T0) { ScanId = Guid.NewGuid() }]));
        rows.AddRange(Rows(s.HoldOne(A, T0.AddMinutes(10))!, flow.Handle(Hold, T0.AddMinutes(30))));

        // Without this PC's mark: B ran on past A's Pause Out, so A is a hold.
        var replay = ScanReplay.Replay(rows, [s.Station]);
        var p = Assert.Single(replay.Paused[s.Station.Number]);
        Assert.Equal((A, true), (p.Barcode.Raw, p.Held));
        Assert.Empty(replay.InProgress.GetValueOrDefault(s.Station.Number, []));
    }

    [Fact]
    public void The_row_stop_on_a_held_element_ends_it_with_a_mark()
    {
        var (s, _) = Running(6, A, B);
        s.HoldOne(A, T0.AddMinutes(10));

        var r = s.EndPaused(A, T0.AddMinutes(30))!;

        Assert.Equal((ScanKind.Mark, ScanEventKind.Hold), (r.Records[0].Kind, r.Records[0].Event));
        Assert.Equal(TimeSpan.FromMinutes(10), Assert.Single(r.Done).Active);
        Assert.Empty(s.Paused);
    }

    // ----- Replay after a restart

    static ScanEvent Row(ScanResult r) => ScanEvent.From(r, null, "TEST-PC")!;

    // The rows a station wrote, as the journal would have them.
    static List<ScanEvent> Rows(params StationOutcome[] outcomes) => [.. outcomes.SelectMany(o => o.Records).Select(Row)];

    [Fact]
    public void Replay_tells_a_marked_hold_from_a_pause()
    {
        var (s, _) = Running(6, A);
        var rows = Rows(new StationOutcome(OutcomeKind.In, [new ScanResult(ScanKind.In, s.Station, Code(A), T0)]));
        // A alone running: its hold looks just like a PAUSE in the rows.
        var hold = s.HoldOne(A, T0.AddMinutes(10))!;
        rows.AddRange(Rows(hold));
        var stations = new[] { s.Station };

        var marked = ScanReplay.Replay(rows, stations, held: new HashSet<Guid> { hold.Records[0].ScanId!.Value });
        var unmarked = ScanReplay.Replay(rows, stations);

        Assert.True(Assert.Single(marked.Paused[s.Station.Number]).Held);
        // Without the mark and with nothing else running then: taken as paused by PAUSE.
        Assert.False(Assert.Single(unmarked.Paused[s.Station.Number]).Held);
    }

    [Fact]
    public void Replay_without_a_mark_sees_a_hold_when_another_element_ran_on()
    {
        var station = StationConfig.Defaults[2] with { MaxActive = 6, WorkMode = StationWorkMode.Session };
        var inA = new ScanResult(ScanKind.In, station, Code(A), T0) { ScanId = Guid.NewGuid() };
        var inB = new ScanResult(ScanKind.In, station, Code(B), T0) { ScanId = Guid.NewGuid() };
        var holdA = new ScanResult(ScanKind.Out, station, Code(A), T0.AddMinutes(10), TimeSpan.FromMinutes(10)) { Event = ScanEventKind.Pause };
        var pauseB = new ScanResult(ScanKind.Out, station, Code(B), T0.AddMinutes(30), TimeSpan.FromMinutes(30)) { Event = ScanEventKind.Pause };
        var inC = new ScanResult(ScanKind.In, station, Code(C), T0.AddMinutes(1)) { ScanId = Guid.NewGuid() };
        var pauseC = new ScanResult(ScanKind.Out, station, Code(C), T0.AddMinutes(30), TimeSpan.FromMinutes(29)) { Event = ScanEventKind.Pause };

        // A held while B and C ran; then PAUSE stopped B and C at once.
        var r = ScanReplay.Replay([.. new[] { inA, inB, holdA, inC, pauseB, pauseC }.Select(Row)], [station]);

        var paused = r.Paused[station.Number].ToDictionary(p => p.Barcode.Raw);
        Assert.True(paused[A].Held);
        Assert.False(paused[B].Held);
        Assert.False(paused[C].Held);
    }

    [Fact]
    public void Replay_does_not_take_a_missed_scan_out_for_an_element_running_on()
    {
        var station = StationConfig.Defaults[2] with { MaxActive = 1, WorkMode = StationWorkMode.Session };
        // B's In never got its Out (missed); then A ran alone and PAUSE stopped it.
        var rows = new[]
        {
            new ScanResult(ScanKind.In, station, Code(B), T0.AddHours(-3)) { ScanId = Guid.NewGuid() },
            new ScanResult(ScanKind.In, station, Code(A), T0) { ScanId = Guid.NewGuid() },
            new ScanResult(ScanKind.Out, station, Code(A), T0.AddMinutes(30), TimeSpan.FromMinutes(30)) { Event = ScanEventKind.Pause },
        };

        var r = ScanReplay.Replay([.. rows.Select(Row)], [station]);

        Assert.False(Assert.Single(r.Paused[station.Number]).Held);
    }

    [Fact]
    public void A_restored_held_element_keeps_its_rules()
    {
        var (s, flow) = Running(6, A, B);
        var rows = Rows(new StationOutcome(OutcomeKind.In,
            [new ScanResult(ScanKind.In, s.Station, Code(A), T0) { ScanId = s.Find(A)!.InScanId ?? Guid.NewGuid() },
             new ScanResult(ScanKind.In, s.Station, Code(B), T0) { ScanId = Guid.NewGuid() }]));
        rows.AddRange(Rows(s.HoldOne(A, T0.AddMinutes(10))!));

        var replay = ScanReplay.Replay(rows, [s.Station]);
        var again = new StationState(s.Station);
        again.Restore(replay.InProgress[s.Station.Number], replay.Paused[s.Station.Number]);

        Assert.Equal(s.Paused, again.Paused);
        Assert.Equal([B], again.Active.Select(a => a.Barcode.Raw));
        Assert.Equal(SessionState.Running, again.Session);
        // START leaves it; a scan of it resumes it.
        StationWorkflow.For(again).Handle(Pause, T0.AddMinutes(20));
        StationWorkflow.For(again).Handle(Start, T0.AddMinutes(25));
        Assert.True(again.FindPaused(A)!.Held);
        Assert.Equal(OutcomeKind.Resumed, StationWorkflow.For(again).Handle(Scan(A, Code(A)), T0.AddMinutes(30)).Kind);
    }

    // ----- held.json

    [Fact]
    public void Held_marks_round_trip_and_old_ones_go()
    {
        var marks = new HeldMarks();
        var (old, recent) = (Guid.NewGuid(), Guid.NewGuid());
        Assert.True(marks.Add(old, T0));
        Assert.True(marks.Add(recent, T0.AddHours(30)));
        Assert.False(marks.Add(recent, T0.AddHours(30)));

        var back = HeldMarks.FromJson(marks.ToJson());
        Assert.Equal(marks.Ids.OrderBy(x => x), back.Ids.OrderBy(x => x));

        Assert.True(back.Prune(T0.AddHours(61)));
        Assert.Equal([recent], back.Ids);
    }

    [Fact]
    public void A_broken_held_file_reads_as_none_and_says_so()
    {
        var log = new List<string>();

        Assert.Equal(0, HeldMarks.FromJson("{ not json", log.Add).Count);
        Assert.Equal(0, HeldMarks.FromJson(null, log.Add).Count);
        Assert.Single(log);
    }

    // ----- Texts

    [Fact]
    public void The_tile_words_for_a_hold_and_its_resume()
    {
        var (s, flow) = Running(6, A, B);
        var hold = s.HoldOne(A, T0.AddMinutes(10))!;
        var resume = flow.Handle(Scan(A, Code(A)), T0.AddMinutes(20));

        Assert.Equal(new OutcomeFlash(false, "På hold", "Ordre 58556 · Pos. 5 · stk. 3 · tiden er stoppet"), OutcomeTexts.Flash(hold, s.Station, true));
        Assert.Equal(new OutcomeFlash(false, "Fortsætter", "Ordre 58556 · Pos. 5 · stk. 3 · 2 i gang"), OutcomeTexts.Flash(resume, s.Station, true));
        Assert.Equal("3 i gang", OutcomeTexts.ActiveCount(3, 0));
        Assert.Equal("2 på hold", OutcomeTexts.ActiveCount(0, 2));
        Assert.Equal("3 i gang · 1 på hold", OutcomeTexts.ActiveCount(3, 1));
        Assert.Equal("på hold siden 08:10", OutcomeTexts.HeldSince(T0.AddMinutes(10), TimeZoneInfo.CreateCustomTimeZone("T", TimeSpan.FromHours(2), "T", "T")));
    }
}
