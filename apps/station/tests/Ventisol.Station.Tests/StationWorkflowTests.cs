using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Tests;

// The engines behind a scan (docs/plan-scan-commands.md §5, §7.3): Enkel as every station worked
// before, Session with the Start, Pause and Hold cards.
public class StationWorkflowTests
{
    static readonly DateTimeOffset T0 = new(2026, 10, 21, 8, 0, 0, TimeSpan.FromHours(2));
    static Barcode Code(string raw) => Barcode.TryParse(raw, out var b) ? b : throw new ArgumentException(raw);
    static ScanCode Scan(string raw, params Barcode[] inProgress) => ScanCodes.Classify(raw, null, inProgress);
    static readonly ScanCode Start = ScanCodes.Classify("VS-START", null);
    static readonly ScanCode Pause = ScanCodes.Classify("VS-PAUSE", null);
    static readonly ScanCode Hold = ScanCodes.Classify("VS-HOLD", null);

    const string A = "058556050103", B = "058557010101", C = "058558020101", D = "058556050101", E = "058556050102";

    static (StationState State, IStationWorkflow Flow) Station(StationWorkMode mode, int max = 4)
    {
        var state = new StationState(StationConfig.Defaults[2] with { MaxActive = max, WorkMode = mode });
        return (state, StationWorkflow.For(state));
    }

    // ----- Enkel: today's behaviour through the workflow (StationStateTests hold the rule itself)

    [Fact]
    public void Enkel_is_picked_for_enkel_and_for_pakning_at_an_assembly_station()
    {
        Assert.IsType<EnkelWorkflow>(Station(StationWorkMode.Enkel).Flow);
        Assert.IsType<EnkelWorkflow>(Station(StationWorkMode.Pakning).Flow);
        Assert.IsType<SessionWorkflow>(Station(StationWorkMode.Session).Flow);
        Assert.IsType<PackingWorkflow>(Packing().Flow);
        Assert.IsType<EnkelWorkflow>(StationWorkflow.For(new StationState(StationConfig.Defaults[6])));
    }

    [Fact]
    public void Enkel_first_scan_starts_second_ends_with_one_row_each()
    {
        var (s, flow) = Station(StationWorkMode.Enkel, max: 1);

        var start = flow.Handle(Scan(A), T0);
        Assert.Equal(OutcomeKind.In, start.Kind);
        var row = Assert.Single(start.Records);
        Assert.Equal((ScanKind.In, A, T0, ScanEventKind.Scan), (row.Kind, row.Barcode.Raw, row.At, row.Event));

        var end = flow.Handle(Scan(A), T0.AddMinutes(12));
        Assert.Equal(OutcomeKind.Out, end.Kind);
        Assert.Equal(TimeSpan.FromMinutes(12), end.Duration);
        Assert.Equal((ScanKind.Out, TimeSpan.FromMinutes(12)), (end.Records[0].Kind, end.Records[0].Duration!.Value));
        var done = Assert.Single(end.Done);
        Assert.Equal(new WorkRecord(s.Station, Code(A), T0, T0.AddMinutes(12)), done);
        Assert.Null(done.Passes);
        Assert.False(s.IsBusy);
    }

    [Fact]
    public void Enkel_switch_records_the_out_then_the_in_and_the_stopped_one_is_done()
    {
        var (s, flow) = Station(StationWorkMode.Enkel, max: 1);
        flow.Handle(Scan(A), T0);

        var r = flow.Handle(Scan(B), T0.AddMinutes(5));

        Assert.Equal(OutcomeKind.Switched, r.Kind);
        Assert.Equal((A, B), (r.Previous!.Raw, r.Element!.Raw));
        Assert.Equal(TimeSpan.FromMinutes(5), r.Duration);
        Assert.Equal([(ScanKind.Out, A), (ScanKind.In, B)], r.Records.Select(x => (x.Kind, x.Barcode.Raw)));
        Assert.Equal(TimeSpan.FromMinutes(5), r.Records[0].Duration);
        Assert.Equal(new WorkRecord(s.Station, Code(A), T0, T0.AddMinutes(5)), Assert.Single(r.Done));
        Assert.Equal(B, s.Current?.Raw);
    }

    [Fact]
    public void Enkel_beyond_the_max_is_refused_with_nothing_to_record()
    {
        var (s, flow) = Station(StationWorkMode.Enkel, max: 2);
        flow.Handle(Scan(A), T0);
        flow.Handle(Scan(B), T0);

        var r = flow.Handle(Scan(C), T0.AddMinutes(1));

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.Full, 2), (r.Kind, r.Reason, r.Count));
        Assert.Empty(r.Records);
        Assert.Equal(2, s.Active.Count);
    }

    [Theory]
    [InlineData("VS-START")]
    [InlineData("VS-PAUSE")]
    [InlineData("vs+hold")]
    [InlineData("VS-UNDO")]
    [InlineData("VS-PL-2611251007")]
    public void Enkel_refuses_every_card_and_stores_nothing(string raw)
    {
        var (s, flow) = Station(StationWorkMode.Enkel);
        flow.Handle(Scan(A), T0);

        var r = flow.Handle(Scan(raw), T0.AddMinutes(1));

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.NotUsedHere), (r.Kind, r.Reason));
        Assert.Empty(r.Records);
        Assert.Equal(raw, r.Code!.Raw);
        Assert.Equal([A], s.Active.Select(a => a.Barcode.Raw));
    }

    [Theory]
    [InlineData("VS-XYZ", OutcomeReason.UnknownCard)]
    [InlineData("VS-HOLD-GLAS", OutcomeReason.UnknownCard)]
    [InlineData("VS-PL-0042", OutcomeReason.UnknownCard)]
    [InlineData("5701234567892", OutcomeReason.Unreadable)]
    public void Unknown_payloads_are_refused_in_either_mode(string raw, OutcomeReason reason)
    {
        foreach (var mode in new[] { StationWorkMode.Enkel, StationWorkMode.Session })
        {
            var r = Station(mode).Flow.Handle(Scan(raw), T0);
            Assert.Equal((OutcomeKind.Rejected, reason), (r.Kind, r.Reason));
            Assert.Empty(r.Records);
        }
    }

    // ----- Session: the normal day (plan §2.2)

    [Fact]
    public void Session_start_opens_the_session_and_stores_nothing()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        Assert.Equal(SessionState.Idle, s.Session);

        var r = flow.Handle(Start, T0);

        Assert.Equal(OutcomeKind.Started, r.Kind);
        Assert.Empty(r.Records);
        Assert.Equal(SessionState.Running, s.Session);
        Assert.False(s.IsBusy);
    }

    [Fact]
    public void Session_elements_start_at_their_own_scans_and_one_scanned_again_ends_alone()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        Assert.Equal(1, flow.Handle(Scan(A), T0.AddMinutes(1)).Count);
        Assert.Equal(2, flow.Handle(Scan(B), T0.AddMinutes(2)).Count);
        var third = flow.Handle(Scan(C), T0.AddMinutes(3));
        Assert.Equal((OutcomeKind.In, 3), (third.Kind, third.Count));
        Assert.Equal([T0.AddMinutes(1), T0.AddMinutes(2), T0.AddMinutes(3)], s.Active.Select(a => a.Since));

        var early = flow.Handle(Scan(B, s.Active.Select(a => a.Barcode).ToArray()), T0.AddMinutes(10));

        Assert.Equal(OutcomeKind.Out, early.Kind);
        var row = Assert.Single(early.Records);
        Assert.Equal((ScanKind.Out, ScanEventKind.Scan, TimeSpan.FromMinutes(8)), (row.Kind, row.Event, row.Duration!.Value));
        Assert.Equal([A, C], s.Active.Select(a => a.Barcode.Raw));
        Assert.Equal(SessionState.Running, s.Session);
    }

    [Fact]
    public void Session_hold_scans_out_everything_in_progress_and_the_station_is_idle()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0.AddMinutes(1));
        flow.Handle(Scan(B), T0.AddMinutes(2));

        var r = flow.Handle(Hold, T0.AddMinutes(61));

        Assert.Equal((OutcomeKind.Held, 2), (r.Kind, r.Count));
        Assert.Equal([(ScanKind.Out, A, ScanEventKind.Hold, 60), (ScanKind.Out, B, ScanEventKind.Hold, 59)],
            r.Records.Select(x => (x.Kind, x.Barcode.Raw, x.Event, (int)x.Duration!.Value.TotalMinutes)));
        Assert.Equal([ScanEventKind.Hold, ScanEventKind.Hold], r.Done.Select(d => d.EndEvent));
        Assert.Equal(SessionState.Idle, s.Session);
        Assert.False(s.HasWork);
    }

    // ----- Session: elements first, START starts the clock (plan §2.2, as built 2026-12-01)

    [Fact]
    public void Session_an_element_with_no_session_is_ready_no_clock_and_nothing_stored()
    {
        var (s, flow) = Station(StationWorkMode.Session);

        var r = flow.Handle(Scan(A), T0);

        Assert.Equal((OutcomeKind.Ready, 1, A), (r.Kind, r.Count, r.Element!.Raw));
        Assert.Empty(r.Records);
        Assert.Empty(r.Done);
        Assert.Equal(SessionState.Ready, s.Session);
        Assert.Empty(s.Active);
        Assert.False(s.IsBusy);
        Assert.False(s.HasWork);
        Assert.Equal([(A, T0)], s.Ready.Select(x => (x.Barcode.Raw, x.At)));
        Assert.Equal(2, flow.Handle(Scan(B), T0.AddMinutes(1)).Count);
    }

    [Fact]
    public void Session_start_scans_every_ready_element_in_at_the_start_1_ms_apart_in_scan_order()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Scan(B), T0);
        flow.Handle(Scan(A), T0.AddMinutes(1));
        flow.Handle(Scan(C), T0.AddMinutes(2));
        var start = T0.AddMinutes(10);

        var r = flow.Handle(Start, start);

        Assert.Equal((OutcomeKind.Started, 3), (r.Kind, r.Count));
        Assert.Equal([(B, start), (A, start.AddMilliseconds(1)), (C, start.AddMilliseconds(2))], r.Records.Select(x => (x.Barcode.Raw, x.At)));
        Assert.All(r.Records, x => Assert.Equal((ScanKind.In, ScanEventKind.Scan, 3), (x.Kind, x.Event, x.ActiveCount)));
        Assert.Equal(SessionState.Running, s.Session);
        Assert.Empty(s.Ready);
        // The clock starts at START, not at the scan; the one scanned last stays the last.
        Assert.Equal([start, start.AddMilliseconds(1), start.AddMilliseconds(2)], s.Active.Select(a => a.Since));
        Assert.Equal(C, s.Current?.Raw);
        Assert.Equal(TimeSpan.FromMinutes(5), s.Active[0].Elapsed(start.AddMinutes(5)));
    }

    [Fact]
    public void Session_an_element_scanned_after_start_starts_at_once()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Scan(A), T0);
        flow.Handle(Start, T0.AddMinutes(1));

        var r = flow.Handle(Scan(B), T0.AddMinutes(2));

        Assert.Equal((OutcomeKind.In, 2), (r.Kind, r.Count));
        Assert.Equal((ScanKind.In, T0.AddMinutes(2)), (Assert.Single(r.Records).Kind, r.Records[0].At));
        Assert.Empty(s.Ready);
    }

    [Fact]
    public void Session_a_ready_element_scanned_again_leaves_the_list_and_nothing_is_stored()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Scan(A), T0);
        flow.Handle(Scan(B), T0.AddMinutes(1));

        var r = flow.Handle(Scan(A, Code(A), Code(B)), T0.AddMinutes(2));

        Assert.Equal((OutcomeKind.Unready, 1, A), (r.Kind, r.Count, r.Element!.Raw));
        Assert.Empty(r.Records);
        Assert.Equal([B], s.Ready.Select(x => x.Barcode.Raw));
        flow.Handle(Scan(B, Code(B)), T0.AddMinutes(3));
        Assert.Equal(SessionState.Idle, s.Session);
        // START now opens an empty session, as with nothing scanned.
        var start = flow.Handle(Start, T0.AddMinutes(4));
        Assert.Equal((OutcomeKind.Started, 0), (start.Kind, start.Count));
        Assert.Empty(start.Records);
    }

    [Fact]
    public void Session_max_counts_ready_elements_too()
    {
        var (s, flow) = Station(StationWorkMode.Session, max: 2);
        flow.Handle(Scan(A), T0);
        flow.Handle(Scan(B), T0);

        var r = flow.Handle(Scan(C), T0.AddMinutes(1));

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.Full, 2), (r.Kind, r.Reason, r.Count));
        Assert.Empty(r.Records);
        Assert.Equal([A, B], s.Ready.Select(x => x.Barcode.Raw));
        // With one: a second ready one is refused, as a second running one is.
        var (one, oneFlow) = Station(StationWorkMode.Session, max: 1);
        oneFlow.Handle(Scan(A), T0);
        Assert.Equal(OutcomeReason.Full, oneFlow.Handle(Scan(B), T0).Reason);
        Assert.Equal([A], one.Ready.Select(x => x.Barcode.Raw));
    }

    [Fact]
    public void Session_hold_with_only_ready_elements_clears_them_and_stores_nothing()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Scan(A), T0);
        flow.Handle(Scan(B), T0);

        var r = flow.Handle(Hold, T0.AddMinutes(5));

        Assert.Equal((OutcomeKind.ReadyCleared, 2), (r.Kind, r.Count));
        Assert.Empty(r.Records);
        Assert.Empty(r.Done);
        Assert.Empty(s.Ready);
        Assert.Equal(SessionState.Idle, s.Session);
        Assert.Equal(OutcomeReason.NothingInProgress, flow.Handle(Hold, T0.AddMinutes(6)).Reason);
    }

    [Fact]
    public void Session_pause_with_only_ready_elements_is_refused_and_keeps_them()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Scan(A), T0);

        var r = flow.Handle(Pause, T0.AddMinutes(1));

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.NothingInProgress), (r.Kind, r.Reason));
        Assert.Equal([A], s.Ready.Select(x => x.Barcode.Raw));
    }

    [Fact]
    public void Session_an_element_while_paused_is_not_made_ready()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Scan(A), T0);
        flow.Handle(Start, T0);
        flow.Handle(Pause, T0.AddMinutes(5));

        var r = flow.Handle(Scan(B), T0.AddMinutes(6));

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.PauseFirst), (r.Kind, r.Reason));
        Assert.Empty(s.Ready);
        // START resumes only the paused one.
        Assert.Equal([A], flow.Handle(Start, T0.AddMinutes(10)).Records.Select(x => x.Barcode.Raw));
    }

    [Fact]
    public void Session_the_ready_list_goes_with_the_shift()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        var zone = TimeZoneInfo.CreateCustomTimeZone("test", TimeSpan.FromHours(2), "test", "test");
        var shift = ShiftSchedule.Standard(new TimeOnly(6, 0), new TimeOnly(14, 0));
        // Wednesday 08:00.
        flow.Handle(Scan(A), T0);

        Assert.False(s.ReadyOutlivedShift(shift, T0.AddHours(5).AddMinutes(59), zone));
        Assert.False(s.ReadyOutlivedShift(null, T0.AddHours(7), zone));
        Assert.True(s.ReadyOutlivedShift(shift, T0.AddHours(6), zone));
        Assert.Equal(1, s.ClearReady());
        Assert.Equal(SessionState.Idle, s.Session);
        Assert.False(s.ReadyOutlivedShift(shift, T0.AddHours(7), zone));
    }

    [Fact]
    public void Session_restore_keeps_the_ready_list_unless_work_is_restored()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Scan(A), T0);

        s.Restore([]);
        s.Reset();
        Assert.Equal([A], s.Ready.Select(x => x.Barcode.Raw));

        s.Restore([new ActiveElement(Code(B), T0)]);
        Assert.Empty(s.Ready);
        Assert.Equal(SessionState.Running, s.Session);
    }

    [Fact]
    public void Enkel_has_no_ready_list_an_element_starts_at_its_scan()
    {
        var (s, flow) = Station(StationWorkMode.Enkel);

        var r = flow.Handle(Scan(A), T0);

        Assert.Equal((OutcomeKind.In, T0), (r.Kind, Assert.Single(r.Records).At));
        Assert.Empty(s.Ready);
    }

    [Fact]
    public void Session_never_switches_one_beyond_the_max_is_refused_also_with_one()
    {
        var (s, flow) = Station(StationWorkMode.Session, max: 1);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);

        var r = flow.Handle(Scan(B), T0.AddMinutes(1));

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.Full, 1), (r.Kind, r.Reason, r.Count));
        Assert.Empty(r.Records);
        Assert.Equal([A], s.Active.Select(a => a.Barcode.Raw));
    }

    // ----- Session: a break (plan §2.3)

    [Fact]
    public void Session_pause_scans_everything_out_with_pause_and_keeps_it_with_its_time()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);
        flow.Handle(Scan(B), T0.AddMinutes(10));

        var r = flow.Handle(Pause, T0.AddMinutes(30));

        Assert.Equal((OutcomeKind.Paused, 2), (r.Kind, r.Count));
        Assert.Equal([(ScanKind.Out, A, ScanEventKind.Pause, 30), (ScanKind.Out, B, ScanEventKind.Pause, 20)],
            r.Records.Select(x => (x.Kind, x.Barcode.Raw, x.Event, (int)x.Duration!.Value.TotalMinutes)));
        Assert.Empty(r.Done);
        Assert.Equal(SessionState.Paused, s.Session);
        Assert.False(s.IsBusy);
        Assert.Equal([A, B], s.Paused.Select(p => p.Barcode.Raw));
        Assert.Equal([TimeSpan.FromMinutes(30), TimeSpan.FromMinutes(20)], s.Paused.Select(p => p.Before));
        Assert.Equal(T0.AddMinutes(30), s.PausedSince);
    }

    [Fact]
    public void Session_start_after_a_pause_resumes_in_order_1_ms_apart_and_the_timers_go_on()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);
        flow.Handle(Scan(B), T0.AddMinutes(10));
        flow.Handle(Scan(C), T0.AddMinutes(12));
        flow.Handle(Pause, T0.AddMinutes(30));
        var back = T0.AddMinutes(45);

        var r = flow.Handle(Start, back);

        Assert.Equal((OutcomeKind.Resumed, 3), (r.Kind, r.Count));
        Assert.Equal([(A, back), (B, back.AddMilliseconds(1)), (C, back.AddMilliseconds(2))], r.Records.Select(x => (x.Barcode.Raw, x.At)));
        Assert.All(r.Records, x => Assert.Equal((ScanKind.In, ScanEventKind.Resume), (x.Kind, x.Event)));
        Assert.Equal(SessionState.Running, s.Session);
        Assert.Empty(s.Paused);
        // The one scanned in last stays the last.
        Assert.Equal(C, s.Current?.Raw);
        // A's timer: 30 min before the pause, 10 since.
        Assert.Equal(TimeSpan.FromMinutes(30), s.Active[0].Before);
        Assert.Equal(TimeSpan.FromMinutes(40), s.Active[0].Elapsed(back.AddMinutes(10)));
    }

    [Fact]
    public void Session_an_element_out_after_a_resume_is_one_record_of_two_passes_without_the_pause()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);
        flow.Handle(Pause, T0.AddMinutes(30));
        flow.Handle(Start, T0.AddMinutes(45));

        var r = flow.Handle(Scan(A, Code(A)), T0.AddMinutes(60));

        Assert.Equal(OutcomeKind.Out, r.Kind);
        // The row carries its segment, the tile the time worked.
        Assert.Equal(TimeSpan.FromMinutes(15), r.Records[0].Duration);
        Assert.Equal(TimeSpan.FromMinutes(45), r.Duration);
        var done = Assert.Single(r.Done);
        Assert.Equal((T0, T0.AddMinutes(60), TimeSpan.FromMinutes(45)), (done.Start, done.End, done.Active));
        Assert.Equal([new Pass(T0, T0.AddMinutes(30)), new Pass(T0.AddMinutes(45), T0.AddMinutes(60))], done.Passes!);
    }

    [Fact]
    public void Session_an_element_while_paused_is_refused_and_nothing_stored()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);
        flow.Handle(Pause, T0.AddMinutes(5));

        // A new one, and the paused one itself (§5.2: paused, element scanned).
        var other = flow.Handle(Scan(B), T0.AddMinutes(6));
        var paused = flow.Handle(Scan(A, Code(A)), T0.AddMinutes(7));

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.PauseFirst, B), (other.Kind, other.Reason, other.Element!.Raw));
        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.PauseFirst, A), (paused.Kind, paused.Reason, paused.Element!.Raw));
        Assert.Empty(other.Records);
        Assert.Empty(paused.Records);
        Assert.Equal(SessionState.Paused, s.Session);
        Assert.Equal([A], s.Paused.Select(p => p.Barcode.Raw));
    }

    // §5.2: a paused element scanned at another station is an ordinary In there and leaves the paused
    // set here, as the replay has it; a later START resumes only the rest (not the element at two
    // stations, timed twice).
    [Fact]
    public void Session_a_paused_element_scanned_in_at_another_station_leaves_the_paused_set_as_the_replay_has_it()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        var other = new StationState(StationConfig.Defaults[3]);
        var rows = new List<ScanResult>();
        flow.Handle(Start, T0);
        rows.AddRange(flow.Handle(Scan(A), T0).Records);
        rows.AddRange(flow.Handle(Scan(B), T0.AddMinutes(1)).Records);
        rows.AddRange(flow.Handle(Pause, T0.AddMinutes(5)).Records);

        var there = new EnkelWorkflow(other).Handle(Scan(A), T0.AddMinutes(10));
        rows.AddRange(there.Records);
        var left = s.LeavePause(A);

        Assert.Equal((A, T0, T0.AddMinutes(5), ScanEventKind.Pause), (left!.Barcode.Raw, left.Start, left.End, left.EndEvent));
        Assert.Null(s.LeavePause(A));
        Assert.Null(other.LeavePause(A));
        Assert.Equal([B], s.Paused.Select(p => p.Barcode.Raw));
        var replay = ScanReplay.Replay(rows.Select(r => ScanEvent.From(r, null)!), [s.Station, other.Station]);
        Assert.Equal([B], replay.Paused[s.Station.Number].Select(p => p.Barcode.Raw));
        Assert.Contains(left, replay.Done);

        var resumed = flow.Handle(Start, T0.AddMinutes(20));
        Assert.Equal([B], resumed.Records.Select(r => r.Barcode.Raw));
        Assert.Equal([B], s.Active.Select(a => a.Barcode.Raw));
        Assert.Equal([A], other.Active.Select(a => a.Barcode.Raw));
    }

    [Fact]
    public void Session_hold_while_paused_closes_each_paused_element_with_a_mark()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);
        flow.Handle(Scan(B), T0.AddMinutes(10));
        flow.Handle(Pause, T0.AddMinutes(30));

        var r = flow.Handle(Hold, T0.AddMinutes(50));

        Assert.Equal((OutcomeKind.Held, 2), (r.Kind, r.Count));
        Assert.All(r.Records, x => Assert.Equal((ScanKind.Mark, ScanEventKind.Hold, T0.AddMinutes(50), (TimeSpan?)null), (x.Kind, x.Event, x.At, x.Duration)));
        // Done at the pause, with the time worked before it.
        Assert.Equal([(A, T0.AddMinutes(30), 30), (B, T0.AddMinutes(30), 20)],
            r.Done.Select(d => (d.Barcode.Raw, d.End, (int)d.Active.TotalMinutes)));
        Assert.Equal(SessionState.Idle, s.Session);
    }

    // ----- Session: commands set a state (plan §2.5, §5.3)

    [Fact]
    public void Session_start_twice_does_nothing_the_second_time()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0.AddMinutes(1));

        var r = flow.Handle(Start, T0.AddMinutes(2));

        Assert.Equal((OutcomeKind.NoChange, OutcomeReason.AlreadyRunning, 1), (r.Kind, r.Reason, r.Count));
        Assert.Empty(r.Records);
        // Also with nothing in it yet.
        var (_, empty) = Station(StationWorkMode.Session);
        empty.Handle(Start, T0);
        Assert.Equal(OutcomeReason.AlreadyRunning, empty.Handle(Start, T0.AddSeconds(5)).Reason);
    }

    [Fact]
    public void Session_pause_twice_does_nothing_the_second_time()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);
        flow.Handle(Pause, T0.AddMinutes(1));

        var r = flow.Handle(Pause, T0.AddMinutes(2));

        Assert.Equal((OutcomeKind.NoChange, OutcomeReason.AlreadyPaused, 1), (r.Kind, r.Reason, r.Count));
        Assert.Empty(r.Records);
        Assert.Equal(T0.AddMinutes(1), s.PausedSince);
    }

    [Fact]
    public void Session_pause_or_hold_with_nothing_in_progress_is_refused()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.NothingInProgress), Kind(flow.Handle(Pause, T0)));
        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.NothingInProgress), Kind(flow.Handle(Hold, T0)));

        // Running with nothing in it: PAUSE refused; HOLD refused too, and the empty session ends.
        flow.Handle(Start, T0);
        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.NothingInProgress), Kind(flow.Handle(Pause, T0.AddMinutes(1))));
        Assert.Equal(SessionState.Running, s.Session);
        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.NothingInProgress), Kind(flow.Handle(Hold, T0.AddMinutes(2))));
        Assert.Equal(SessionState.Idle, s.Session);

        static (OutcomeKind, OutcomeReason) Kind(StationOutcome o) => (o.Kind, o.Reason);
    }

    [Fact]
    public void Session_the_last_element_out_leaves_the_session_open()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);

        flow.Handle(Scan(A, Code(A)), T0.AddMinutes(5));

        Assert.Equal(SessionState.Running, s.Session);
        Assert.Equal(OutcomeReason.AlreadyRunning, flow.Handle(Start, T0.AddMinutes(6)).Reason);
    }

    [Theory]
    [InlineData("VS-UNDO")]
    [InlineData("VS-PRINT")]
    [InlineData("VS-REPRINT")]
    [InlineData("VS-CLEAR")]
    [InlineData("VS-PL-2611251007")]
    public void Session_refuses_the_packing_cards_and_pallet_labels(string raw)
    {
        var (_, flow) = Station(StationWorkMode.Session);
        var r = flow.Handle(Scan(raw), T0);
        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.NotUsedHere), (r.Kind, r.Reason));
        Assert.Empty(r.Records);
    }

    // ----- One paused element (plan §5.2: the stop on a paused row)

    [Fact]
    public void Ending_one_paused_element_marks_only_that_one()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);
        flow.Handle(Scan(B), T0.AddMinutes(1));
        flow.Handle(Pause, T0.AddMinutes(11));

        var r = s.EndPaused(A, T0.AddMinutes(20))!;

        Assert.Equal((ScanKind.Mark, A, ScanEventKind.Hold), (r.Records[0].Kind, r.Records[0].Barcode.Raw, r.Records[0].Event));
        Assert.Single(r.Records);
        Assert.Equal(TimeSpan.FromMinutes(11), r.Duration);
        Assert.Equal([B], s.Paused.Select(p => p.Barcode.Raw));
        Assert.Null(s.EndPaused(A, T0.AddMinutes(21)));
        // A later START resumes the rest.
        Assert.Equal([B], flow.Handle(Start, T0.AddMinutes(30)).Records.Select(x => x.Barcode.Raw));
        Assert.Equal(TimeSpan.FromMinutes(10), s.Active[0].Before);
    }

    [Fact]
    public void Ending_the_last_paused_element_leaves_the_station_idle()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);
        flow.Handle(Pause, T0.AddMinutes(5));

        s.EndPaused(A, T0.AddMinutes(6));

        Assert.Equal(SessionState.Idle, s.Session);
        Assert.Equal(OutcomeKind.Started, flow.Handle(Start, T0.AddMinutes(7)).Kind);
    }

    [Fact]
    public void A_changed_arbejdsform_ends_every_paused_element_and_keeps_those_in_progress()
    {
        var s = new StationState(StationConfig.Defaults[2] with { MaxActive = 4 });
        s.Restore([new ActiveElement(Code(C), T0.AddMinutes(30))],
            [new PausedElement(new ActiveElement(Code(A), T0), T0.AddMinutes(10)), new PausedElement(new ActiveElement(Code(B), T0), T0.AddMinutes(10))]);

        var (records, done) = s.EndAllPaused(T0.AddMinutes(40));

        Assert.Equal([(ScanKind.Mark, A), (ScanKind.Mark, B)], records.Select(r => (r.Kind, r.Barcode.Raw)));
        Assert.Equal(2, done.Count);
        Assert.Empty(s.Paused);
        Assert.Equal([C], s.Active.Select(a => a.Barcode.Raw));
    }

    // ----- Shift end (docs/plan-shift-end.md §2.4)

    [Fact]
    public void Shift_end_stops_the_running_and_marks_the_paused_with_derived_ids()
    {
        var (s, flow) = Station(StationWorkMode.Session);
        flow.Handle(Start, T0);
        flow.Handle(Scan(A), T0);
        flow.Handle(Pause, T0.AddMinutes(30));
        // A paused set and, from the rows, one in progress too.
        s.Restore([new ActiveElement(Code(B), T0.AddMinutes(40), Guid.NewGuid())], s.Paused.ToList());

        var (records, done) = s.EndAll(T0.AddHours(6), ScanEventKind.ShiftEnd);

        Assert.Equal([(ScanKind.Out, B), (ScanKind.Mark, A)], records.Select(r => (r.Kind, r.Barcode.Raw)));
        Assert.All(records, r => Assert.Equal((ScanEventKind.ShiftEnd, T0.AddHours(6)), (r.Event, r.At)));
        Assert.All(records, r => Assert.NotNull(r.ScanId));
        Assert.Equal([ScanEventKind.ShiftEnd, ScanEventKind.ShiftEnd], done.Select(d => d.EndEvent));
        Assert.Equal(T0.AddMinutes(30), done[1].End);
        Assert.Equal(SessionState.Idle, s.Session);
        // The same stop again derives the same id (StopAll's rule for an In with no known id).
        var again = new StationState(s.Station);
        again.Restore([], [new PausedElement(new ActiveElement(Code(A), T0), T0.AddMinutes(30))]);
        Assert.Equal(records[1].ScanId, again.EndAll(T0.AddHours(6), ScanEventKind.ShiftEnd).Records[0].ScanId);
    }

    [Fact]
    public void Shift_end_at_an_enkel_station_is_stop_all()
    {
        var (s, flow) = Station(StationWorkMode.Enkel, max: 2);
        flow.Handle(Scan(A), T0);
        flow.Handle(Scan(B), T0.AddHours(20));
        var copy = new StationState(s.Station);
        copy.Restore(s.Active);

        var (records, done) = s.EndAll(T0.AddHours(6), ScanEventKind.ShiftEnd);

        Assert.Equal(copy.StopAll(T0.AddHours(6), ScanEventKind.ShiftEnd), records);
        Assert.Equal([new WorkRecord(s.Station, Code(A), T0, T0.AddHours(6), ScanEventKind.ShiftEnd)], done);
        Assert.Equal([B], s.Active.Select(a => a.Barcode.Raw));
    }

    // ----- ActiveElement.Before

    [Fact]
    public void An_element_counts_its_time_before_a_pause_and_equals_by_it()
    {
        var plain = new ActiveElement(Code(A), T0);
        var resumed = plain with { Earlier = [new Pass(T0.AddHours(-1), T0.AddMinutes(-30))] };

        Assert.Equal(TimeSpan.Zero, plain.Before);
        Assert.Equal(TimeSpan.FromMinutes(5), plain.Elapsed(T0.AddMinutes(5)));
        Assert.Equal(TimeSpan.FromMinutes(30), resumed.Before);
        Assert.Equal(TimeSpan.FromMinutes(35), resumed.Elapsed(T0.AddMinutes(5)));
        Assert.NotEqual(plain, resumed);
        Assert.Equal(resumed, resumed with { InScanId = Guid.NewGuid(), Earlier = [new Pass(T0.AddHours(-1), T0.AddMinutes(-30))] });
    }

    [Fact]
    public void A_record_of_one_pass_is_a_plain_record()
    {
        var one = WorkRecord.Chain(StationConfig.Defaults[0], Code(A), [new Pass(T0, T0.AddMinutes(5))], ScanEventKind.Scan);
        Assert.Equal(new WorkRecord(StationConfig.Defaults[0], Code(A), T0, T0.AddMinutes(5)), one);
        Assert.Null(one.Passes);
        Assert.Equal(TimeSpan.FromMinutes(5), one.Active);
    }
    // ----- Pakning (docs/plan-packing-checklist.md §2.4, §6)

    static (StationState State, PackingWorkflow Flow) Packing()
    {
        var state = new StationState(StationConfig.Defaults[6] with { WorkMode = StationWorkMode.Pakning });
        return (state, (PackingWorkflow)StationWorkflow.For(state));
    }

    [Fact]
    public void Pakning_checks_an_element_out_with_one_out_row()
    {
        var (s, flow) = Packing();

        var o = flow.Handle(Scan(A), T0);

        Assert.Equal(OutcomeKind.CheckedOut, o.Kind);
        var row = Assert.Single(o.Records);
        Assert.Equal((ScanKind.Out, ScanEventKind.CheckedOut, TimeSpan.Zero), (row.Kind, row.Event, row.Duration));
        Assert.Equal(Scan(A), o.Code);
        Assert.False(s.IsBusy);
        Assert.Equal(58556, flow.Packing.ActiveOrder);
        Assert.Equal("Ordre 58556 åbnet", OutcomeTexts.Flash(o, s.Station, false).Title);

        var again = flow.Handle(Scan(A), T0.AddMinutes(1));
        Assert.Equal((OutcomeKind.NoChange, OutcomeReason.AlreadyChecked), (again.Kind, again.Reason));
        Assert.Empty(again.Records);
    }

    [Fact]
    public void Pakning_checks_out_an_element_in_progress_there_as_its_out()
    {
        var (s, flow) = Packing();
        s.Scan(Code(A), T0.AddMinutes(-4));

        var o = flow.Handle(Scan(A), T0);

        Assert.Equal(TimeSpan.FromMinutes(4), Assert.Single(o.Records).Duration);
        Assert.Equal(T0.AddMinutes(-4), Assert.Single(o.Done).Start);
        Assert.False(s.IsBusy);
    }

    [Theory]
    [InlineData("VS-START")]
    [InlineData("VS-PAUSE")]
    [InlineData("VS-HOLD")]
    public void Pakning_refuses_the_session_cards(string card)
    {
        var (s, flow) = Packing();

        var o = flow.Handle(ScanCodes.Classify(card, null), T0);

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.NotUsedHere), (o.Kind, o.Reason));
        Assert.Empty(o.Records);
        Assert.Equal(new OutcomeFlash(true, "Kortet bruges ikke her", "Stationen kører Pakning"), OutcomeTexts.Flash(o, s.Station, false));
    }

    [Theory]
    [InlineData("VS-UNDO")]
    [InlineData("VS-PRINT")]
    [InlineData("VS-REPRINT")]
    [InlineData("VS-CLEAR")]
    [InlineData("VS-PL-2611251007")]
    public void Pakning_refuses_the_pallet_cards_and_labels_until_pallets_are_built(string card)
    {
        var (s, flow) = Packing();
        flow.Handle(Scan(A), T0);

        var o = flow.Handle(ScanCodes.Classify(card, null), T0.AddMinutes(1));

        Assert.Equal((OutcomeKind.Rejected, OutcomeReason.PalletsNotReady), (o.Kind, o.Reason));
        Assert.Empty(o.Records);
        Assert.True(flow.Packing.Active!.IsChecked(Code(A)));
        Assert.Equal(new OutcomeFlash(true, "Palle-scanning ved pakning er ikke klar endnu", card), OutcomeTexts.Flash(o, s.Station, false));
    }

    [Fact]
    public void Pakning_says_what_an_unknown_scan_looked_like()
    {
        var (s, flow) = Packing();

        Assert.Equal("Ukendt kort", OutcomeTexts.Flash(flow.Handle(ScanCodes.Classify("VS-FOO", null), T0), s.Station, false).Title);
        Assert.Equal("Ukendt stregkode", OutcomeTexts.Flash(flow.Handle(ScanCodes.Classify("ABC-123", null), T0), s.Station, false).Title);
    }
}
