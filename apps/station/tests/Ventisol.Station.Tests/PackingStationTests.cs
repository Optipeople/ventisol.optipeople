using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;
using Ventisol.Station.Core.Packing;
using static Ventisol.Station.Tests.TestScans;

namespace Ventisol.Station.Tests;

public class PackingStationTests
{
    static readonly DateTimeOffset T0 = new(2026, 11, 25, 10, 42, 0, TimeSpan.FromHours(1));
    static readonly StationConfig Pack = StationConfig.Defaults[6] with { WorkMode = StationWorkMode.Pakning };

    static PackingStation WithList()
    {
        var p = new PackingStation();
        p.SetList(PackingDocs.List58830());
        return p;
    }

    static OutcomeFlash Flash(StationOutcome o) => OutcomeTexts.Flash(o, Pack, multi: false);

    [Fact]
    public void The_first_scan_opens_the_order_and_checks_the_piece_out_as_an_out_of_zero()
    {
        var p = WithList();

        var o = p.Scan(Pack, Code("058830020101"), T0);

        Assert.Equal(OutcomeKind.CheckedOut, o.Kind);
        var row = Assert.Single(o.Records);
        Assert.Equal((ScanKind.Out, ScanEventKind.CheckedOut, TimeSpan.Zero), (row.Kind, row.Event, row.Duration));
        Assert.NotNull(row.ScanId);
        Assert.Equal(row.ScanId, p.Active!.Tick(Code("058830020101"))!.ScanId);
        var e = ScanEvent.From(row, null, "PC")!;
        Assert.Equal((ScanDirection.Out, 0, StationKind.Packing), (e.Direction, e.DurationSec, e.StationKind));
        var done = Assert.Single(o.Done);
        Assert.True(done.IsCheckout);
        Assert.Equal(58830, p.ActiveOrder);
        Assert.Equal(new OutcomeFlash(false, "Ordre 58830 åbnet", "Pos. 2 stk. 1 tjekket ud · 1 af 8"), Flash(o));
    }

    [Fact]
    public void Each_next_piece_counts_up_and_the_last_completes_the_order()
    {
        var p = WithList();
        var pieces = PackingDocs.List58830().ExpectedPieces().ToList();
        p.Scan(Pack, pieces[0], T0);

        var second = p.Scan(Pack, pieces[1], T0.AddMinutes(1));
        Assert.Equal(new OutcomeFlash(false, "Pos. 1 stk. 2 tjekket ud", "2 af 8"), Flash(second));

        foreach (var b in pieces.Skip(2).SkipLast(1)) p.Scan(Pack, b, T0.AddMinutes(2));
        var last = p.Scan(Pack, pieces[^1], T0.AddMinutes(3));
        Assert.Equal(new OutcomeFlash(false, "Ordre 58830 er færdig", "8 af 8 tjekket ud · Klar til transport"), Flash(last));
        Assert.True(last.Packing!.Completed);

        // It stays on screen two minutes, then the idle text; it is not in the strip (complete).
        Assert.Same(p.Active, p.Shown(T0.AddMinutes(4)));
        Assert.Null(p.Shown(T0.AddMinutes(5)));
        Assert.Empty(p.OpenOrders(T0.AddMinutes(5)));
    }

    [Fact]
    public void A_piece_already_checked_writes_nothing_and_says_when()
    {
        var p = WithList();
        p.Scan(Pack, Code("058830030101"), T0);

        var again = p.Scan(Pack, Code("058830030101"), T0.AddMinutes(3));

        Assert.Equal((OutcomeKind.NoChange, OutcomeReason.AlreadyChecked), (again.Kind, again.Reason));
        Assert.Empty(again.Records);
        Assert.Empty(again.Done);
        Assert.Equal(new OutcomeFlash(true, "Pos. 3 stk. 1 er allerede tjekket ud", "tjekket ud kl. 10:42"), Flash(again));
    }

    [Fact]
    public void Another_order_switches_the_list_and_the_half_done_one_stays_open_in_the_strip()
    {
        var p = WithList();
        p.Scan(Pack, Code("058830010101"), T0);
        p.Scan(Pack, Code("058830010102"), T0.AddMinutes(1));

        var o = p.Scan(Pack, Code("058831010101"), T0.AddMinutes(2));

        Assert.Equal(58831, p.ActiveOrder);
        Assert.Equal((58830, 6), (o.Packing!.SwitchedFrom, o.Packing.Missing));
        Assert.Equal(new OutcomeFlash(true, "Skiftet til ordre 58831", "Ordre 58830 mangler 6 · Pos. 1 stk. 1 tjekket ud"), Flash(o));
        Assert.Equal([58830], p.OpenOrders(T0.AddMinutes(2)).Select(c => c.Order));
        Assert.Equal("58830  2 af 8", PackingTexts.Strip(p.OpenOrders(T0.AddMinutes(2))[0]));

        // Back to 58830: its ticks are there, 58831 goes to the strip.
        var back = p.Scan(Pack, Code("058830010103"), T0.AddMinutes(3));
        Assert.Equal(3, back.Packing!.Count);
        Assert.False(back.Packing.Opened);
        Assert.Equal([58831], p.OpenOrders(T0.AddMinutes(3)).Select(c => c.Order));
    }

    [Fact]
    public void An_order_quiet_for_14_days_leaves_the_strip_but_stays_open()
    {
        var p = WithList();
        p.Scan(Pack, Code("058830010101"), T0);
        p.Scan(Pack, Code("058831010101"), T0.AddDays(1));

        Assert.Single(p.OpenOrders(T0.AddDays(14)));
        Assert.Empty(p.OpenOrders(T0.AddDays(15)));
        Assert.True(PackingStation.IsOpen(p.Find(58830)!));
    }

    // A piece already checked out of another order makes that order active, nothing stored: the
    // window then saves, reads its list and its history, as on a check-out (Activated).
    [Fact]
    public void A_piece_already_checked_of_another_order_activates_it_and_says_so()
    {
        var p = WithList();
        p.Scan(Pack, Code("058830010101"), T0);
        var first = p.Scan(Pack, Code("058831010101"), T0.AddMinutes(1));
        Assert.True(first.Packing!.Activated);

        var back = p.Scan(Pack, Code("058830010101"), T0.AddMinutes(2));
        var same = p.Scan(Pack, Code("058830010101"), T0.AddMinutes(3));
        var next = p.Scan(Pack, Code("058830010102"), T0.AddMinutes(4));

        Assert.Equal((OutcomeKind.NoChange, true, 58830), (back.Kind, back.Packing!.Activated, p.ActiveOrder));
        Assert.False(same.Packing!.Activated);
        Assert.False(next.Packing!.Activated);
    }

    // Complete orders not active and quiet past the strip's 14 days leave memory; open ones, the
    // active one and recent ones stay.
    [Fact]
    public void Prune_drops_complete_orders_older_than_the_strip()
    {
        var p = WithList();
        foreach (var b in p.Find(58830)!.List!.ExpectedPieces()) p.Scan(Pack, b, T0);
        p.SetList(PackingDocs.List58830() with { Order = 58831 });
        p.Scan(Pack, Code("058831010101"), T0.AddMinutes(1));
        p.SetList(PackingDocs.List58830() with { Order = 58832 });
        foreach (var b in p.Find(58832)!.List!.ExpectedPieces()) p.Scan(Pack, b, T0.AddDays(10));
        p.Scan(Pack, Code("058831010102"), T0.AddDays(10));

        Assert.False(p.Prune(T0.AddDays(14)));
        Assert.True(p.Prune(T0.AddDays(15)));

        Assert.Null(p.Find(58830));
        Assert.NotNull(p.Find(58831));
        Assert.NotNull(p.Find(58832));
        Assert.False(p.Prune(T0.AddDays(15)));
    }

    [Fact]
    public void A_piece_not_on_the_list_is_checked_out_anyway()
    {
        var p = WithList();
        p.Scan(Pack, Code("058830010101"), T0);

        var o = p.Scan(Pack, Code("058830070101"), T0.AddMinutes(1));

        Assert.Equal(OutcomeKind.CheckedOut, o.Kind);
        Assert.Single(o.Records);
        Assert.Equal(new OutcomeFlash(true, "Pos. 7 stk. 1 er ikke på produktionslisten", "tjekket ud alligevel"), Flash(o));
    }

    [Fact]
    public void While_the_list_loads_the_tick_is_kept_and_counted_when_it_comes()
    {
        var p = new PackingStation();

        var o = p.Scan(Pack, Code("058830010101"), T0);

        Assert.Equal(OutcomeKind.CheckedOut, o.Kind);
        Assert.Equal(new OutcomeFlash(false, "Ordre 58830 åbnet", "Pos. 1 stk. 1 tjekket ud · Henter produktionslisten …"), Flash(o));
        Assert.Equal([58830], p.NeedList());

        p.SetList(PackingDocs.List58830());
        Assert.Equal("1 af 8", PackingTexts.Counter(p.Active!));
        Assert.Empty(p.NeedList());
    }

    [Fact]
    public void Without_a_production_list_the_first_scan_warns_and_the_counter_says_the_list_is_unknown()
    {
        var p = new PackingStation();
        p.SetList(PackingList.FromScans(58830, []));

        var o = p.Scan(Pack, Code("058830010101"), T0);
        Assert.Equal(new OutcomeFlash(true, "Ingen produktionsliste for ordre 58830", "Pos. 1 stk. 1 tjekket ud · viser kun de scannede"), Flash(o));

        var next = p.Scan(Pack, Code("058830010102"), T0.AddMinutes(1));
        Assert.Equal(new OutcomeFlash(false, "Pos. 1 stk. 2 tjekket ud", "2 tjekket ud · listen kendes ikke"), Flash(next));
        Assert.False(p.Active!.IsComplete);
    }

    [Fact]
    public void A_piece_in_progress_at_packing_itself_is_checked_out_with_its_time()
    {
        var p = WithList();
        var running = new ActiveElement(Code("058830010101"), T0.AddMinutes(-5));

        var o = p.Scan(Pack, running.Barcode, T0, running);

        var row = Assert.Single(o.Records);
        Assert.Equal(TimeSpan.FromMinutes(5), row.Duration);
        Assert.Equal(300, ScanEvent.From(row, null, "PC")!.DurationSec);
        Assert.Equal(T0.AddMinutes(-5), Assert.Single(o.Done).Start);
    }

    // Checked out on day 1, back at Station 30, packed again two days on: the window rows hold neither
    // the check-out nor the rework In, before or after a restart. The scan checks it out again (a row).
    [Fact]
    public void A_piece_back_from_rework_older_than_the_rows_is_checked_out_again_also_after_a_restart()
    {
        var p = WithList();
        var b = Code("058830010101");
        p.Scan(Pack, b, T0);
        Assert.True(p.Find(58830)!.Return(b, "Station 30", T0.AddHours(1)));

        p.Apply([], 7);
        var back = new PackingStation();
        PackingStore.Load(PackingStore.Serialize([(7, p)]), new Dictionary<int, PackingStation> { [7] = back });
        back.Apply([], 7);

        foreach (var station in new[] { p, back })
        {
            Assert.False(station.Find(58830)!.IsChecked(b));
            var again = station.Scan(Pack, b, T0.AddHours(40));
            Assert.Equal(OutcomeKind.CheckedOut, again.Kind);
            Assert.True(again.Packing!.Again);
            Assert.Equal(ScanEventKind.CheckedOut, Assert.Single(again.Records).Event);
        }
    }

    // What decides, before the scan, whether a piece in progress at an assembly station is stopped
    // there: only a scan that checks it out stops it. Already checked out: no row anywhere. Back from
    // rework (its In at the assembly station): checked out again, so stopped there first.
    [Fact]
    public void Only_a_scan_that_checks_the_piece_out_stops_it_elsewhere()
    {
        var p = WithList();
        var b = Code("058830010101");
        Assert.True(p.WillCheck(b));
        Assert.True(p.WillCheck(Code("058831010101")));

        p.Scan(Pack, b, T0);
        Assert.False(p.WillCheck(b));
        Assert.Equal(OutcomeKind.NoChange, p.Scan(Pack, b, T0.AddMinutes(1)).Kind);

        p.Find(58830)!.Return(b, "Station 30", T0.AddMinutes(5));
        Assert.True(p.WillCheck(b));
        Assert.Equal(OutcomeKind.CheckedOut, p.Scan(Pack, b, T0.AddMinutes(30)).Kind);
        Assert.False(p.WillCheck(b));
    }

    [Fact]
    public void Apply_rebuilds_the_orders_from_the_rows_and_keeps_the_active_one()
    {
        var p = WithList();
        p.Scan(Pack, Code("058830010101"), T0);
        var other = Scan("058831020101", 7, ScanDirection.Out, T0.AddMinutes(-60), 0) with { Event = ScanEventKind.CheckedOut };
        var rework = In("058830010101", 3, T0.AddMinutes(30));

        p.Apply([other, rework]);

        Assert.Equal(58830, p.ActiveOrder);
        Assert.Equal("Station 30", p.Active!.Tick(Code("058830010101"))!.ReturnedTo);
        Assert.True(p.Find(58831)!.IsChecked(Code("058831020101")));
        Assert.Equal(58831, PackingStation.ActiveFromRows([other, rework], 7));
        Assert.Null(PackingStation.ActiveFromRows([other], 6));
    }

    [Fact]
    public void The_tile_short_form_and_the_texts()
    {
        var p = WithList();
        p.Scan(Pack, Code("058830010101"), T0);

        Assert.Equal("Ordre 58830 · 1 af 8", PackingTexts.Short(p.Active!));
        Assert.Equal("Tilbage i produktion (Station 30)", PackingTexts.Returned("Station 30"));
        Assert.Equal(new OutcomeFlash(true, "Pos. 3 stk. 2 var stadig i gang på Station 30", "stoppet dér · tjekket ud her"),
            PackingTexts.StoppedElsewhere(Code("058830030102"), "Station 30"));
    }
    [Fact]
    public void The_widget_texts()
    {
        var p = WithList();
        Assert.Equal("1485 x 1380", PackingTexts.Size("1485,0 * 1380,0"));
        Assert.Equal("1485,5 x 1380", PackingTexts.Size("1485,5 * 1380,0"));
        Assert.Equal("", PackingTexts.Size(null));

        p.Scan(Pack, Code("058830010101"), T0);
        p.Scan(Pack, Code("058830070101"), T0);
        var c = p.Active!;
        Assert.Equal("Jensen Byg ApS · Lev. uge 48", PackingTexts.Header(c));
        Assert.Equal(["1 af 3", "0 af 4", "0 af 1", "ekstra"], c.Rows().Select(PackingTexts.RowCount));
        Assert.Equal("Stk. 1 tjekket ud kl. 10:42", PackingTexts.ChipTip(c.Rows()[0].Chips[0]));
        Assert.Null(PackingTexts.ChipTip(c.Rows()[0].Chips[1]));
        Assert.Equal("Henter produktionslisten …", PackingTexts.Header(new PackingChecklist(1)));
        Assert.Equal("Uden produktionsliste", PackingTexts.Header(new PackingChecklist(1, PackingList.FromScans(1, []))));

        p.Scan(Pack, Code("058831010101"), T0);
        p.SetList(PackingList.FromScans(58831, []));
        p.Scan(Pack, Code("058832010101"), T0);
        Assert.Equal("Åbne ordrer: 58830  1 af 8   ·   58831  1 tjekket ud · listen kendes ikke", PackingTexts.OpenStrip(p.OpenOrders(T0)));
        Assert.Null(PackingTexts.OpenStrip([]));
    }
    [Fact]
    public void The_sound_follows_the_flash_and_complete_has_its_own()
    {
        var p = new PackingStation();
        p.SetList(PackingList.FromDocument(58830, PackingDocs.Document(58830, PackingDocs.Position(1, 2))));

        Assert.Equal(PackingCue.Ok, PackingTexts.Cue(p.Scan(Pack, Code("058830010101"), T0), Pack));
        Assert.Equal(PackingCue.Warn, PackingTexts.Cue(p.Scan(Pack, Code("058830010101"), T0), Pack));
        Assert.Equal(PackingCue.Warn, PackingTexts.Cue(p.Scan(Pack, Code("058830090101"), T0), Pack));
        Assert.Equal(PackingCue.Done, PackingTexts.Cue(p.Scan(Pack, Code("058830010102"), T0), Pack));
        Assert.Equal(PackingCue.Warn, PackingTexts.Cue(StationOutcome.Refused(OutcomeReason.PalletsNotReady), Pack));
    }

    // A viewer shows the order of the newest check-out at that station, whatever else the rows hold.
    [Fact]
    public void The_viewer_takes_the_order_of_the_newest_check_out_at_its_station()
    {
        ScanEvent CheckOut(string b, int station, int minutes) =>
            Scan(b, station, ScanDirection.Out, T0.AddMinutes(minutes), 0) with { Event = ScanEventKind.CheckedOut };
        var rows = new[]
        {
            CheckOut("058830010101", 7, 0),
            CheckOut("058831010101", 7, 5),
            CheckOut("058832010101", 6, 9),
            Out("058833010101", 7, T0.AddMinutes(10)),
            In("058834010101", 7, T0.AddMinutes(11)),
            Scan("058831010101", 7, ScanDirection.Mark, T0.AddMinutes(12)) with { Event = ScanEventKind.Undo },
        };

        Assert.Equal(58831, PackingStation.ActiveFromRows(rows, 7));
        Assert.Equal(58832, PackingStation.ActiveFromRows(rows, 6));
        Assert.Null(PackingStation.ActiveFromRows(rows, 1));

        var viewer = new PackingStation();
        viewer.Apply(rows, station: 7);
        viewer.Activate(PackingStation.ActiveFromRows(rows, 7));
        Assert.Equal(58831, viewer.ActiveOrder);
        Assert.Equal([58830], viewer.OpenOrders(T0.AddMinutes(13)).Select(c => c.Order));
    }
}
