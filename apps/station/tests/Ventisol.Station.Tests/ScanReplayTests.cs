using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;
using static Ventisol.Station.Tests.TestScans;

namespace Ventisol.Station.Tests;

public class ScanReplayTests
{
    static readonly DateTimeOffset T0 = new(2026, 10, 21, 6, 0, 0, TimeSpan.Zero);
    const string A = "058556050103", B = "058556050102", C = "058556050101";

    static ReplayResult Replay(params ScanEvent[] events) => ScanReplay.Replay(events, TestStations.Named);

    [Fact]
    public void An_in_without_an_out_is_in_progress_since_the_in()
    {
        var r = Replay(In(A, 1, T0));

        Assert.Equal(new ActiveElement(Code(A), T0), Assert.Single(r.InProgress[1]));
        Assert.Empty(r.Done);
    }

    [Fact]
    public void An_in_and_its_out_make_one_record_in_any_order()
    {
        var r = Replay(Out(A, 1, T0.AddMinutes(12)), In(B, 2, T0.AddMinutes(1)), In(A, 1, T0), Out(B, 2, T0.AddMinutes(3)));

        Assert.Empty(r.InProgress);
        Assert.Equal(2, r.Done.Count);
        Assert.Equal(new WorkRecord(TestStations.Named[1], Code(B), T0.AddMinutes(1), T0.AddMinutes(3)), r.Done[0]);
        Assert.Equal(new WorkRecord(TestStations.Named[0], Code(A), T0, T0.AddMinutes(12)), r.Done[1]);
    }

    [Fact]
    public void A_rework_scan_adds_a_second_record()
    {
        var r = Replay(In(A, 1, T0), Out(A, 1, T0.AddMinutes(10)), In(A, 1, T0.AddMinutes(30)), Out(A, 1, T0.AddMinutes(35)));

        Assert.Equal([TimeSpan.FromMinutes(10), TimeSpan.FromMinutes(5)], r.Done.Select(d => d.Duration));
    }

    [Fact]
    public void A_rework_scan_in_again_is_in_progress()
    {
        var r = Replay(In(A, 1, T0), Out(A, 1, T0.AddMinutes(10)), In(A, 1, T0.AddMinutes(30)));

        Assert.Single(r.Done);
        Assert.Equal(T0.AddMinutes(30), Assert.Single(r.InProgress[1]).Since);
    }

    [Fact]
    public void An_out_without_an_in_is_skipped()
    {
        var r = Replay(Out(A, 1, T0), In(B, 1, T0.AddMinutes(1)));

        Assert.Empty(r.Done);
        Assert.Equal(Code(B), Assert.Single(r.InProgress[1]).Barcode);
    }

    [Fact]
    public void An_out_without_an_in_gets_its_start_back_from_its_duration()
    {
        var r = Replay(Scan(A, 1, ScanDirection.Out, T0.AddMinutes(10), duration: 600));

        Assert.Equal(new WorkRecord(TestStations.Named[0], Code(A), T0, T0.AddMinutes(10)), Assert.Single(r.Done));
    }

    [Fact]
    public void A_second_in_while_one_is_open_wins()
    {
        var r = Replay(In(A, 1, T0), In(A, 1, T0.AddMinutes(30)), Out(A, 1, T0.AddMinutes(40)));

        Assert.Equal(T0.AddMinutes(30), Assert.Single(r.Done).Start);
        Assert.Empty(r.InProgress);
    }

    [Fact]
    public void Pairs_by_station_number_not_by_name()
    {
        var renamed = Out(A, 1, T0.AddMinutes(5)) with { Station = "Station 11" };

        var r = Replay(In(A, 1, T0), renamed);

        Assert.Equal(TimeSpan.FromMinutes(5), Assert.Single(r.Done).Duration);
    }

    [Fact]
    public void With_today_done_is_what_ends_today_and_in_progress_spans_midnight()
    {
        var midnight = T0.AddHours(-6);
        var r = ScanReplay.Replay(
        [
            In(A, 1, midnight.AddHours(-2)),
            In(B, 2, midnight.AddHours(-3)), Out(B, 2, T0),
            In(C, 3, midnight.AddHours(-5)), Out(C, 3, midnight.AddHours(-4)),
        ], TestStations.Named, midnight);

        Assert.Equal(midnight.AddHours(-2), Assert.Single(r.InProgress[1]).Since);
        var done = Assert.Single(r.Done);
        Assert.Equal((Code(B), midnight.AddHours(-3), T0), (done.Barcode, done.Start, done.End));
    }

    [Fact]
    public void The_same_scan_twice_counts_once()
    {
        var a = In(A, 1, T0);

        var r = Replay(a, a, Out(A, 1, T0.AddMinutes(1)));

        Assert.Single(r.Done);
    }

    [Fact]
    public void The_same_element_at_two_stations_is_two_records()
    {
        var r = Replay(In(A, 1, T0), Out(A, 1, T0.AddMinutes(5)), In(A, 7, T0.AddMinutes(6)), Out(A, 7, T0.AddMinutes(8)));

        Assert.Equal([1, 7], r.Done.Select(d => d.Station.Number));
        Assert.Equal(StationKind.Packing, r.Done[1].Station.Kind);
    }

    [Fact]
    public void A_station_the_settings_do_not_know_is_taken_from_the_scan_without_its_name()
    {
        // The name on a scan row is never a station's name: only OptiPeople's machine names one.
        var r = ScanReplay.Replay([In(A, 9, T0), Out(A, 9, T0.AddMinutes(1))], TestStations.Named);

        Assert.Equal(new StationConfig(9, ""), r.Done[0].Station);
    }

    [Fact]
    public void State_restored_from_a_replay_carries_on_like_before()
    {
        var r = Replay(In(A, 1, T0));
        var s = new StationState(TestStations.Named[0]);
        s.Restore(r.InProgress[1]);

        var end = s.Scan(Code(A), T0.AddMinutes(4));

        Assert.Equal(ScanKind.Out, end.Kind);
        Assert.Equal(TimeSpan.FromMinutes(4), end.Duration);
    }

    [Fact]
    public void Reset_clears_a_station()
    {
        var s = new StationState(TestStations.Named[0]);
        s.Restore(Code(A), T0);

        s.Reset();

        Assert.False(s.IsBusy);
        Assert.Null(s.StartedAt);
    }

    [Fact]
    public void A_station_set_up_for_several_keeps_its_latest_open_ins_up_to_its_max()
    {
        StationConfig[] stations = [.. TestStations.Named.Select(s => s.Number == 3 ? s with { MaxActive = 2 } : s)];

        var r = ScanReplay.Replay([In(A, 3, T0), In(B, 3, T0.AddMinutes(5)), In(C, 3, T0.AddMinutes(10)), In(A, 1, T0), In(B, 1, T0.AddMinutes(1))], stations);

        Assert.Equal([new ActiveElement(Code(B), T0.AddMinutes(5)), new ActiveElement(Code(C), T0.AddMinutes(10))], r.InProgress[3]);
        Assert.Equal([new ActiveElement(Code(B), T0.AddMinutes(1))], r.InProgress[1]);

        // maxOpen, when given for a station, is its max.
        var given = ScanReplay.Replay([In(A, 3, T0), In(B, 3, T0.AddMinutes(5)), In(C, 3, T0.AddMinutes(10))], stations, maxOpen: new Dictionary<int, int> { [3] = 6 });
        Assert.Equal(3, given.InProgress[3].Count);
    }

    // A Mark carries no time and never pairs. One with no pause to close changes nothing: not an
    // Out, not an In, not a record.
    [Fact]
    public void A_mark_row_is_left_out_of_the_pairing()
    {
        var mark = Scan(A, 1, ScanDirection.Mark, T0.AddMinutes(5)) with { Event = ScanEventKind.Hold };
        var orphan = Scan(B, 1, ScanDirection.Mark, T0.AddMinutes(6), duration: 60) with { Event = ScanEventKind.ShiftEnd };

        var open = Replay(In(A, 1, T0), mark, orphan);
        var closed = Replay(In(A, 1, T0), mark, Out(A, 1, T0.AddMinutes(10)));

        Assert.Equal(new ActiveElement(Code(A), T0), Assert.Single(open.InProgress[1]));
        Assert.Empty(open.Done);
        Assert.Empty(closed.InProgress);
        Assert.Equal(new WorkRecord(TestStations.Named[0], Code(A), T0, T0.AddMinutes(10)), Assert.Single(closed.Done));
    }

    // --- Session: chains and pauses (docs/plan-scan-commands.md §7.5)

    static ScanEvent PauseOut(string barcode, int station, DateTimeOffset at, int seconds) =>
        Scan(barcode, station, ScanDirection.Out, at, seconds) with { Event = ScanEventKind.Pause };

    static ScanEvent ResumeIn(string barcode, int station, DateTimeOffset at) => In(barcode, station, at) with { Event = ScanEventKind.Resume };

    static ScanEvent Mark(string barcode, int station, DateTimeOffset at, ScanEventKind ev) =>
        Scan(barcode, station, ScanDirection.Mark, at) with { Event = ev };

    [Fact]
    public void A_pause_and_its_resume_make_one_record_of_two_passes()
    {
        var r = Replay(
            In(A, 1, T0),
            PauseOut(A, 1, T0.AddMinutes(10), 600),
            ResumeIn(A, 1, T0.AddMinutes(30)),
            Out(A, 1, T0.AddMinutes(35)) with { Event = ScanEventKind.ShiftEnd });

        Assert.Empty(r.InProgress);
        Assert.Empty(r.Paused);
        var d = Assert.Single(r.Done);
        Assert.Equal((T0, T0.AddMinutes(35), ScanEventKind.ShiftEnd), (d.Start, d.End, d.EndEvent));
        Assert.Equal(TimeSpan.FromMinutes(15), d.Active);
        Assert.Equal(TimeSpan.FromMinutes(35), d.Duration);
    }

    [Fact]
    public void After_a_restart_while_paused_the_station_is_paused_and_start_resumes_with_the_time_before()
    {
        var station = TestStations.Named[2] with { MaxActive = 4, WorkMode = StationWorkMode.Session };
        var inA = In(A, 3, T0);
        var rows = new[] { inA, In(B, 3, T0.AddMinutes(5)), PauseOut(A, 3, T0.AddMinutes(30), 1800), PauseOut(B, 3, T0.AddMinutes(30), 1500) };

        var r = ScanReplay.Replay(rows, [station]);
        var state = new StationState(station);
        state.Restore(r.InProgress.GetValueOrDefault(3) ?? [], r.Paused[3]);

        Assert.Equal(SessionState.Paused, state.Session);
        Assert.Equal([(A, 30), (B, 25)], state.Paused.Select(p => (p.Barcode.Raw, (int)p.Before.TotalMinutes)));
        Assert.Equal(inA.ScanId, state.Paused[0].Element.InScanId);
        Assert.Equal(T0.AddMinutes(30), state.PausedSince);

        var resumed = StationWorkflow.For(state).Handle(ScanCodes.Classify("VS-START", null), T0.AddMinutes(45));
        Assert.Equal([A, B], resumed.Records.Select(x => x.Barcode.Raw));
        Assert.Equal(TimeSpan.FromMinutes(40), state.Active[0].Elapsed(T0.AddMinutes(55)));
    }

    [Fact]
    public void After_a_restart_while_running_again_an_element_keeps_its_time_before_and_ends_as_one_record()
    {
        var station = TestStations.Named[2] with { MaxActive = 4, WorkMode = StationWorkMode.Session };
        var rows = new[] { In(A, 3, T0), PauseOut(A, 3, T0.AddMinutes(30), 1800), ResumeIn(A, 3, T0.AddMinutes(40)) };

        var r = ScanReplay.Replay(rows, [station]);
        var state = new StationState(station);
        state.Restore(r.InProgress[3], r.Paused.GetValueOrDefault(3));

        var a = Assert.Single(state.Active);
        Assert.Equal((T0.AddMinutes(40), TimeSpan.FromMinutes(30)), (a.Since, a.Before));
        Assert.Equal(SessionState.Running, state.Session);

        var outcome = StationWorkflow.For(state).Handle(ScanCodes.Classify(A, null, [Code(A)]), T0.AddMinutes(50));
        var done = Assert.Single(outcome.Done);
        // The same record the rows give once its Out is in.
        var after = ScanReplay.Replay([.. rows, ScanEvent.From(outcome.Records[0], null)!], [station]);
        Assert.Equal(Assert.Single(after.Done), done);
        Assert.Equal(TimeSpan.FromMinutes(40), done.Active);
    }

    [Fact]
    public void A_mark_closes_a_pause_and_the_record_ends_at_its_pause_with_the_marks_event()
    {
        var r = Replay(In(A, 3, T0), PauseOut(A, 3, T0.AddMinutes(20), 1200), Mark(A, 3, T0.AddMinutes(50), ScanEventKind.Hold));

        Assert.Empty(r.Paused);
        var d = Assert.Single(r.Done);
        Assert.Equal((T0, T0.AddMinutes(20), ScanEventKind.Hold), (d.Start, d.End, d.EndEvent));
        Assert.Empty(r.AutoStopped);
    }

    [Fact]
    public void A_paused_element_scanned_anywhere_else_leaves_the_pause_and_its_record_is_done_at_the_pause()
    {
        var r = Replay(
            In(A, 3, T0), In(B, 3, T0),
            PauseOut(A, 3, T0.AddMinutes(30), 1800), PauseOut(B, 3, T0.AddMinutes(30), 1800),
            In(A, 4, T0.AddMinutes(40)));

        var d = Assert.Single(r.Done);
        Assert.Equal((A, 3, T0.AddMinutes(30), ScanEventKind.Pause), (d.Barcode.Raw, d.Station.Number, d.End, d.EndEvent));
        Assert.Equal([B], r.Paused[3].Select(p => p.Barcode.Raw));
        Assert.Equal([A], r.InProgress[4].Select(a => a.Barcode.Raw));
        Assert.Equal(TimeSpan.Zero, r.InProgress[4][0].Before);
    }

    [Fact]
    public void A_plain_in_after_a_pause_at_the_same_station_is_a_new_pass_not_a_resume()
    {
        var r = Replay(In(A, 3, T0), PauseOut(A, 3, T0.AddMinutes(30), 1800), In(A, 3, T0.AddMinutes(40)));

        Assert.Equal(T0.AddMinutes(30), Assert.Single(r.Done).End);
        Assert.Equal(TimeSpan.Zero, Assert.Single(r.InProgress[3]).Before);
    }

    // At the same time the order is: In, Pause Out, Resume In, any other Out, Mark (as the portal's
    // pairing, apps/web lib/derive/pairing.ts tieRank), whatever order the rows come in.
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void A_pause_and_a_resume_in_the_same_second_keep_the_pass_and_run_on_in_either_order(bool resumeFirst)
    {
        var pause = PauseOut(A, 3, T0.AddMinutes(30), 1800);
        var resume = ResumeIn(A, 3, T0.AddMinutes(30));
        ScanEvent[] tie = resumeFirst ? [resume, pause] : [pause, resume];

        var running = Replay([In(A, 3, T0), .. tie]);
        Assert.Empty(running.Paused);
        Assert.Empty(running.Done);
        var a = Assert.Single(running.InProgress[3]);
        Assert.Equal((T0.AddMinutes(30), TimeSpan.FromMinutes(30)), (a.Since, a.Before));

        var done = Replay([In(A, 3, T0), .. tie, Out(A, 3, T0.AddMinutes(40)) with { Event = ScanEventKind.Hold }]);
        var d = Assert.Single(done.Done);
        Assert.Equal((T0, T0.AddMinutes(40), TimeSpan.FromMinutes(40), ScanEventKind.Hold), (d.Start, d.End, d.Active, d.EndEvent));
    }

    [Fact]
    public void At_the_same_time_an_in_comes_first_and_a_mark_last()
    {
        var at = T0.AddMinutes(30);
        ScanEvent[] rows = [Mark(A, 3, at, ScanEventKind.Hold), Out(B, 3, at), ResumeIn(A, 3, at), PauseOut(A, 3, at, 0), In(B, 3, at)];

        Assert.Equal([rows[4], rows[3], rows[2], rows[1], rows[0]], rows.OrderBy(e => e.At).ThenBy(ScanReplay.TieRank));
    }

    [Fact]
    public void A_pause_whose_in_is_before_the_window_is_timed_from_its_duration()
    {
        var r = Replay(PauseOut(A, 3, T0, 3600));

        var p = Assert.Single(r.Paused[3]);
        Assert.Equal((T0.AddHours(-1), (Guid?)null, TimeSpan.FromHours(1)), (p.Element.Since, p.Element.InScanId, p.Before));
    }

    [Fact]
    public void Enkel_rows_give_no_passes_and_nothing_on_pause()
    {
        var r = Replay(In(A, 1, T0), Out(A, 1, T0.AddMinutes(10)), In(B, 1, T0.AddMinutes(11)));

        Assert.Null(Assert.Single(r.Done).Passes);
        Assert.Empty(r.Paused);
        Assert.Empty(r.InProgress[1][0].Earlier);
    }

    // --- Stop at shift end (docs/plan-shift-end.md §4.5, §4.6, §6.4)

    static ScanEvent ShiftEndOut(string barcode, int station, DateTimeOffset at, int seconds) =>
        Scan(barcode, station, ScanDirection.Out, at, seconds) with { Event = ScanEventKind.ShiftEnd };

    [Fact]
    public void A_shift_end_out_ends_the_record_auto_stopped_and_the_station_shows_its_stop()
    {
        var r = Replay(In(A, 3, T0), In(B, 3, T0.AddMinutes(20)), ShiftEndOut(A, 3, T0.AddHours(2), 7200), ShiftEndOut(B, 3, T0.AddHours(2), 6000),
            In(C, 1, T0), Out(C, 1, T0.AddMinutes(30)));

        Assert.Empty(r.InProgress);
        Assert.Equal([false, true, true], r.Done.Select(d => d.AutoStopped));
        Assert.Equal(ScanEventKind.ShiftEnd, r.Done[1].EndEvent);
        var stop = Assert.Single(r.AutoStopped);
        Assert.Equal(3, stop.Key);
        Assert.Equal(T0.AddHours(2), stop.Value.At);
        Assert.Equal([B, A], stop.Value.Elements.Select(b => b.Raw).Order(StringComparer.Ordinal));
    }

    [Fact]
    public void After_a_restart_a_stopped_element_is_not_in_progress_and_an_open_one_keeps_its_in_id()
    {
        var a = In(A, 1, T0);
        var b = In(B, 2, T0.AddMinutes(5));

        var r = Replay(a, ShiftEndOut(A, 1, T0.AddHours(2), 7200), b);

        Assert.False(r.InProgress.ContainsKey(1));
        Assert.Equal(b.ScanId, Assert.Single(r.InProgress[2]).InScanId);
        Assert.True(Assert.Single(r.Done).AutoStopped);
    }

    [Fact]
    public void A_late_out_within_12_hours_of_the_stop_ends_the_record_instead()
    {
        var r = Replay(In(A, 1, T0), ShiftEndOut(A, 1, T0.AddHours(2), 7200), Out(A, 1, T0.AddHours(3)) with { DurationSec = 10800 });

        var record = Assert.Single(r.Done);
        Assert.Equal((T0, T0.AddHours(3), ScanEventKind.Scan), (record.Start, record.End, record.EndEvent));
        Assert.Empty(r.AutoStopped);

        // Exactly 12 hours still wins.
        Assert.Equal(T0.AddHours(14), Assert.Single(Replay(In(A, 1, T0), ShiftEndOut(A, 1, T0.AddHours(2), 7200), Out(A, 1, T0.AddHours(14))).Done).End);
    }

    [Fact]
    public void A_late_out_more_than_12_hours_after_the_stop_is_skipped()
    {
        var late = Scan(A, 1, ScanDirection.Out, T0.AddHours(15), 54000);

        var r = Replay(In(A, 1, T0), ShiftEndOut(A, 1, T0.AddHours(2), 7200), late);

        var record = Assert.Single(r.Done);
        Assert.Equal((T0.AddHours(2), ScanEventKind.ShiftEnd), (record.End, record.EndEvent));

        // With today after the stop: the stop is not today's, and the late Out makes nothing.
        Assert.Empty(ScanReplay.Replay([In(A, 1, T0), ShiftEndOut(A, 1, T0.AddHours(2), 7200), late], TestStations.Named, T0.AddHours(10)).Done);
    }

    [Fact]
    public void A_late_out_moves_a_stop_from_before_today_into_today()
    {
        var r = ScanReplay.Replay([In(A, 1, T0), ShiftEndOut(A, 1, T0.AddHours(2), 7200), Out(A, 1, T0.AddHours(5))], TestStations.Named, T0.AddHours(4));

        var record = Assert.Single(r.Done);
        Assert.Equal((T0, T0.AddHours(5)), (record.Start, record.End));
    }

    [Fact]
    public void After_a_stop_the_next_morning_scan_is_an_in_and_starts_a_new_pass()
    {
        var morning = T0.AddHours(24);
        var r = Replay(In(A, 1, T0), ShiftEndOut(A, 1, T0.AddHours(2), 7200), In(A, 1, morning));

        Assert.Equal(new ActiveElement(Code(A), morning), Assert.Single(r.InProgress[1]));
        Assert.True(Assert.Single(r.Done).AutoStopped);
        // Yesterday's stop is still known within the window, for the "Startet igen" text.
        Assert.Equal(T0.AddHours(2), r.AutoStopped[1].At);

        // And its Out pairs with that In, not with the stop.
        var done = Replay(In(A, 1, T0), ShiftEndOut(A, 1, T0.AddHours(2), 7200), In(A, 1, morning), Out(A, 1, morning.AddMinutes(30)));
        Assert.Equal([(T0, T0.AddHours(2)), (morning, morning.AddMinutes(30))], done.Done.Select(d => (d.Start, d.End)));
    }

    [Fact]
    public void A_shift_end_mark_closes_a_pause_and_marks_its_record()
    {
        var mark = Scan(A, 3, ScanDirection.Mark, T0.AddHours(6)) with { Event = ScanEventKind.ShiftEnd };

        var r = Replay(In(A, 3, T0), Out(A, 3, T0.AddMinutes(30)) with { Event = ScanEventKind.Pause }, mark);

        var record = Assert.Single(r.Done);
        Assert.Equal((T0.AddMinutes(30), ScanEventKind.ShiftEnd), (record.End, record.EndEvent));
        Assert.Equal(T0.AddHours(6), r.AutoStopped[3].At);
        // A late Out does not follow a closed pause: it is timed from its own DurationSec as before.
        Assert.Equal(2, Replay(In(A, 3, T0), Out(A, 3, T0.AddMinutes(30)) with { Event = ScanEventKind.Pause }, mark,
            Scan(A, 3, ScanDirection.Out, T0.AddHours(7), 60)).Done.Count);
    }
    // ----- Pakning (docs/plan-packing-checklist.md §5)

    static ScanEvent CheckOut(string barcode, DateTimeOffset at, int duration = 0) =>
        Scan(barcode, 7, ScanDirection.Out, at, duration) with { Event = ScanEventKind.CheckedOut };

    static ScanEvent Undo(string barcode, DateTimeOffset at, int station = 7) =>
        Scan(barcode, station, ScanDirection.Mark, at) with { Event = ScanEventKind.Undo };

    [Fact]
    public void A_check_out_is_a_record_of_no_length_marked_as_a_check_out()
    {
        var r = Replay(CheckOut(A, T0));

        var d = Assert.Single(r.Done);
        Assert.True(d.IsCheckout);
        Assert.Equal(TimeSpan.Zero, d.Active);
        Assert.Equal(T0, d.Start);
        Assert.Empty(r.InProgress);
    }

    [Fact]
    public void An_undo_cancels_the_latest_check_out_of_its_barcode_there_and_is_dropped()
    {
        var r = Replay(CheckOut(A, T0), CheckOut(B, T0.AddMinutes(1)), CheckOut(A, T0.AddMinutes(30)), Undo(A, T0.AddMinutes(31)),
            Undo(B, T0.AddMinutes(32), station: 1));

        Assert.Equal([(A, T0), (B, T0.AddMinutes(1))], r.Done.Select(d => (d.Barcode.Raw, d.End)));
    }

    [Fact]
    public void An_undo_before_any_check_out_does_nothing()
    {
        var r = Replay(Undo(A, T0), CheckOut(A, T0.AddMinutes(1)));

        Assert.Equal(T0.AddMinutes(1), Assert.Single(r.Done).End);
    }

    [Fact]
    public void Ordinary_records_are_not_check_outs()
    {
        var r = Replay(In(A, 7, T0), Out(A, 7, T0.AddMinutes(5)));

        Assert.False(Assert.Single(r.Done).IsCheckout);
    }
}
