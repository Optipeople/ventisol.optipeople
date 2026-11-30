using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;
using Ventisol.Station.Core.Documents;
using Ventisol.Station.Core.Packing;
using static Ventisol.Station.Tests.TestScans;

namespace Ventisol.Station.Tests;

public class PackingChecklistTests
{
    static readonly DateTimeOffset T0 = new(2026, 11, 25, 8, 0, 0, TimeSpan.Zero);

    static ScanEvent CheckOut(string barcode, DateTimeOffset at) => Scan(barcode, 7, ScanDirection.Out, at, 0) with { Event = ScanEventKind.CheckedOut };

    static ScanEvent Undo(string barcode, DateTimeOffset at) => Scan(barcode, 7, ScanDirection.Mark, at) with { Event = ScanEventKind.Undo };

    [Fact]
    public void Each_check_counts_one_more_and_the_last_completes_the_order()
    {
        var c = new PackingChecklist(58830, PackingDocs.List58830());
        var all = c.List!.ExpectedPieces().ToList();

        var first = c.Check(all[0], T0);
        Assert.Equal((PackingResultKind.Checked, 1, 8, false, false), (first.Kind, first.Count, first.Expected, first.Completed, first.Extra));
        foreach (var (b, i) in all.Skip(1).SkipLast(1).Select((b, i) => (b, i))) c.Check(b, T0.AddMinutes(i + 1));
        Assert.False(c.IsComplete);
        Assert.Equal(1, c.Missing);

        var last = c.Check(all[^1], T0.AddMinutes(10));
        Assert.True(last.Completed);
        Assert.Equal(8, last.Count);
        Assert.True(c.IsComplete);
        Assert.Equal(T0.AddMinutes(10), c.LastCheck);
        Assert.All(c.Rows(), r => Assert.True(r.Done));
    }

    [Fact]
    public void A_piece_already_checked_is_not_checked_again_and_keeps_its_time()
    {
        var c = new PackingChecklist(58830, PackingDocs.List58830());
        c.Check(Code("058830010101"), T0);

        var again = c.Check(Code("058830010101"), T0.AddMinutes(5));

        Assert.Equal(PackingResultKind.AlreadyChecked, again.Kind);
        Assert.Equal(T0, again.At);
        Assert.Equal(T0, c.Tick(Code("058830010101"))!.At);
        Assert.Equal(1, c.Count);
    }

    [Fact]
    public void A_piece_not_on_the_list_is_checked_as_an_extra_and_not_counted()
    {
        var c = new PackingChecklist(58830, PackingDocs.List58830());

        var above = c.Check(Code("058830020105"), T0);
        var other = c.Check(Code("058830070101"), T0.AddMinutes(1));

        Assert.True(above.Extra);
        Assert.True(other.Extra);
        Assert.Equal(0, c.Count);
        Assert.Equal(2, c.CheckedOut);
        var extras = c.Rows().Where(r => r.Extra).ToList();
        Assert.Equal([2, 7], extras.Select(r => r.Position.Number));
        Assert.Equal("Fast karm", extras[0].Position.Text);
        Assert.Equal([5], extras[0].Chips.Select(x => x.Piece));
    }

    [Fact]
    public void Uncheck_takes_the_tick_off()
    {
        var c = new PackingChecklist(58830, PackingDocs.List58830());
        c.Check(Code("058830010101"), T0);

        Assert.Equal(PackingResultKind.Undone, c.Uncheck(Code("058830010101")).Kind);
        Assert.Equal(PackingResultKind.NotChecked, c.Uncheck(Code("058830010101")).Kind);
        Assert.Equal(0, c.Count);
    }

    [Fact]
    public void A_rework_in_after_a_check_out_sends_it_back_and_opens_the_order_again()
    {
        var c = new PackingChecklist(58830, PackingDocs.List58830());
        foreach (var b in c.List!.ExpectedPieces()) c.Check(b, T0);
        Assert.True(c.IsComplete);

        c.Apply([In("058830020102", 3, T0.AddHours(1))]);

        Assert.False(c.IsComplete);
        Assert.Equal(7, c.Count);
        var chip = c.Rows()[1].Chips[1];
        Assert.Equal((PieceState.Returned, "Station 30"), (chip.State, chip.ReturnedTo));

        var back = c.Check(Code("058830020102"), T0.AddHours(2));
        Assert.True(back.Again);
        Assert.True(back.Completed);
        Assert.Equal(T0.AddHours(2), c.Tick(Code("058830020102"))!.At);
    }

    [Fact]
    public void Apply_rebuilds_from_check_outs_undos_and_rework()
    {
        var c = new PackingChecklist(58830, PackingDocs.List58830());
        c.Apply([
            CheckOut("058830010101", T0),
            CheckOut("058830010101", T0.AddMinutes(1)),
            CheckOut("058830010102", T0.AddMinutes(2)),
            Undo("058830010102", T0.AddMinutes(3)),
            CheckOut("058830020101", T0.AddMinutes(4)),
            In("058830020101", 3, T0.AddMinutes(30)),
            Out("058830020101", 3, T0.AddMinutes(40)),
            In("058830030101", 3, T0.AddMinutes(1)),
            CheckOut("058831010101", T0),
        ]);

        Assert.Equal(T0, c.Tick(Code("058830010101"))!.At);
        Assert.Null(c.Tick(Code("058830010102")));
        Assert.Equal("Station 30", c.Tick(Code("058830020101"))!.ReturnedTo);
        Assert.Null(c.Tick(Code("058830030101")));
        Assert.Equal(1, c.Count);
        Assert.Equal(2, c.Ticks.Count);
    }

    [Fact]
    public void Apply_keeps_a_tick_recorded_here_and_not_read_back_yet()
    {
        var c = new PackingChecklist(58830, PackingDocs.List58830());
        var sent = CheckOut("058830010101", T0);
        c.Check(sent.Barcode, sent.At, sent.ScanId);
        c.Check(Code("058830010102"), T0.AddMinutes(1), Guid.NewGuid());

        c.Apply([sent, CheckOut("058830010103", T0.AddMinutes(2))]);

        Assert.Equal(3, c.Count);
        Assert.Equal(sent.ScanId, c.Tick(sent.Barcode)!.ScanId);
    }

    // Checked out on day 1, back at Station 30 an hour later; two days on the 36-hour window holds
    // neither its CheckedOut nor its rework In. It stays back in production.
    [Fact]
    public void Apply_keeps_a_piece_back_in_production_when_the_rows_no_longer_hold_its_rework()
    {
        var c = new PackingChecklist(58830, PackingDocs.List58830());
        var b = Code("058830020102");
        var checkOut = CheckOut(b.Raw, T0);
        c.Apply([checkOut, In(b.Raw, 3, T0.AddHours(1))]);
        Assert.False(c.IsChecked(b));

        c.Apply([]);
        c.Apply([CheckOut("058830010101", T0.AddHours(40))]);

        Assert.False(c.IsChecked(b));
        Assert.Equal("Station 30", c.Tick(b)!.ReturnedTo);
        Assert.True(c.HasReturned);
        var again = c.Check(b, T0.AddHours(41), Guid.NewGuid());
        Assert.Equal((PackingResultKind.Checked, true), (again.Kind, again.Again));
    }

    [Fact]
    public void A_newer_list_keeps_the_ticks_and_a_piece_that_dropped_off_becomes_an_extra()
    {
        var c = new PackingChecklist(58830, PackingDocs.List58830());
        c.Check(Code("058830020104"), T0);
        c.Check(Code("058830010101"), T0);
        Assert.Equal(2, c.Count);

        c.SetList(PackingList.FromDocument(58830, PackingDocs.Document(58830, PackingDocs.Position(1, 3), PackingDocs.Position(2, 3))));

        Assert.Equal(1, c.Count);
        Assert.Equal(6, c.Expected);
        Assert.True(c.IsExtra(Code("058830020104")));
        Assert.True(Assert.Single(c.Rows(), r => r.Extra).Chips.Single().State == PieceState.Checked);
    }

    [Fact]
    public void A_BS_list_that_comes_later_turns_its_extras_into_counted_pieces_and_keeps_the_ticks()
    {
        var list = PackingDocs.Document(58931, PackingDocs.Position(1, 1), PackingDocs.Position(3, 1));
        var c = new PackingChecklist(58931, PackingList.FromDocument(58931, list));
        c.Check(Code("058931010101"), T0);
        var bue = c.Check(Code("058931020101"), T0);
        Assert.True(bue.Extra);
        Assert.Equal((1, 2), (c.Count, c.Expected));

        c.SetList(PackingList.FromDocuments(58931, list, PackingDocs.Document(58931, PackingDocs.Position(2, 2, system: "Bue"))));

        Assert.False(c.IsExtra(Code("058931020101")));
        Assert.Equal((2, 4), (c.Count, c.Expected));
        Assert.DoesNotContain(c.Rows(), r => r.Extra);
        Assert.Equal(["1", "3", "2"], c.Rows().Select(r => r.Position.Label));
        Assert.False(c.IsComplete);

        c.Check(Code("058931030101"), T0);
        c.Check(Code("058931020102"), T0);
        Assert.True(c.IsComplete);
    }

    [Fact]
    public void Without_a_list_it_shows_the_pieces_checked_and_is_never_complete()
    {
        var c = new PackingChecklist(58830);
        var r = c.Check(Code("058830020101"), T0);
        c.Check(Code("058830010102"), T0);

        Assert.False(r.Extra);
        Assert.Null(r.Expected);
        Assert.False(c.IsComplete);
        Assert.Equal(2, c.CheckedOut);
        Assert.Equal(["1", "2"], c.Rows().Select(x => x.Position.Label));
        Assert.Equal([2], c.Rows()[0].Chips.Select(x => x.Piece));

        c.SetList(PackingList.FromScans(58830, [CheckOut("058830020101", T0)]));
        Assert.Equal(["1", "2"], c.Rows().Select(x => x.Position.Label));
        Assert.False(c.IsComplete);
    }

    [Fact]
    public void A_position_with_antal_unknown_shows_the_pieces_seen_and_blocks_complete()
    {
        var c = new PackingChecklist(58830, PackingList.FromDocument(58830, PackingDocs.Document(58830, PackingDocs.Position(1, 1), PackingDocs.Position(2, null))));
        c.Check(Code("058830010101"), T0);
        var r = c.Check(Code("058830020103"), T0);

        Assert.False(r.Extra);
        Assert.False(c.IsComplete);
        Assert.Equal([3], c.Rows()[1].Chips.Select(x => x.Piece));
        Assert.False(c.Rows()[1].Done);
        Assert.True(c.Rows()[0].Done);
    }

    [SamplesFact]
    public void A_sample_order_is_complete_when_every_piece_is_checked()
    {
        var file = Directory.GetFiles(OrderDocSamples.Folder!, "*.pdf").First();
        var doc = OrderDocumentParser.Parse(file);
        var c = new PackingChecklist(doc.Header.OrderNumber!.Value, PackingList.FromDocument(doc.Header.OrderNumber!.Value, doc));

        foreach (var b in c.List!.ExpectedPieces()) c.Check(b, T0);

        Assert.True(c.IsComplete);
        Assert.Equal(c.Expected, c.Count);
    }
}
