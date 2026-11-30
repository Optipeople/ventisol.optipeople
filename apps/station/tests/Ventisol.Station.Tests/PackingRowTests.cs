using Ventisol.Station.Core.Packing;

namespace Ventisol.Station.Tests;

// How the Pakkeliste widget tells a row's state (docs/plan-packing-checklist.md §2.2): a complete
// position lit with "Tjekket ud", a partly done one with its figure and what is missing, an untouched
// one neutral, an extra amber; the small block's tally and the complete order's banner.
public class PackingRowTests
{
    static readonly DateTimeOffset T0 = new(2026, 11, 25, 8, 0, 0, TimeSpan.Zero);

    // 58830: Pos. 1 with 3 pieces, Pos. 2 with 4, Pos. 3 with 1.
    static PackingChecklist Checklist() => new(58830, PackingDocs.List58830());

    static void Check(PackingChecklist c, int position, params int[] pieces)
    {
        foreach (var n in pieces) c.Check(PackingList.Code(58830, position, 1, n), T0.AddMinutes(n));
    }

    [Fact]
    public void A_position_with_every_piece_checked_is_complete_and_says_tjekket_ud()
    {
        var c = Checklist();
        Check(c, 1, 1, 2, 3);

        var row = c.Rows()[0];
        Assert.Equal(PackingRowState.Complete, row.State);
        Assert.Equal("3/3", PackingTexts.RowFigure(row));
        Assert.Equal("Tjekket ud", PackingTexts.RowStatus(row));
    }

    [Fact]
    public void A_position_partly_checked_shows_its_progress_and_what_is_missing()
    {
        var c = Checklist();
        Check(c, 2, 1, 3);

        var row = c.Rows()[1];
        Assert.Equal(PackingRowState.Partial, row.State);
        Assert.Equal("2/4", PackingTexts.RowFigure(row));
        Assert.Equal("mangler 2", PackingTexts.RowStatus(row));
        Assert.Equal([1, 3], row.Chips.Where(x => x.State == PieceState.Checked).Select(x => x.Piece));
    }

    [Fact]
    public void A_position_with_nothing_checked_is_untouched()
    {
        var row = Checklist().Rows()[2];

        Assert.Equal(PackingRowState.Untouched, row.State);
        Assert.Equal("0/1", PackingTexts.RowFigure(row));
        Assert.Equal("ikke startet", PackingTexts.RowStatus(row));
    }

    [Fact]
    public void A_piece_not_on_the_list_is_an_extra_row_never_complete()
    {
        var c = Checklist();
        c.Check(PackingList.Code(58830, 99, 1, 1), T0);

        var row = c.Rows()[^1];
        Assert.Equal(PackingRowState.Extra, row.State);
        Assert.Equal("1", PackingTexts.RowFigure(row));
        Assert.Equal("ekstra", PackingTexts.RowStatus(row));
    }

    [Fact]
    public void A_complete_position_with_a_piece_back_in_production_is_partial_again_and_says_so()
    {
        var c = Checklist();
        Check(c, 3, 1);
        Assert.Equal(PackingRowState.Complete, c.Rows()[2].State);

        c.Return(PackingList.Code(58830, 3, 1, 1), "Station 30", T0.AddHours(1));

        var row = c.Rows()[2];
        Assert.Equal(PackingRowState.Partial, row.State);
        Assert.Equal("0/1", PackingTexts.RowFigure(row));
        Assert.Equal("tilbage i produktion", PackingTexts.RowStatus(row));
    }

    [Fact]
    public void Without_a_list_the_rows_have_no_antal_and_are_never_complete()
    {
        var c = new PackingChecklist(58830, PackingList.FromScans(58830, []));
        Check(c, 1, 1, 2);

        var row = c.Rows().Single();
        Assert.Equal(PackingRowState.Partial, row.State);
        Assert.Equal("2", PackingTexts.RowFigure(row));
        Assert.Equal(PackingTexts.QuantityUnknown, PackingTexts.RowStatus(row));
    }

    [Fact]
    public void The_tally_counts_positions_by_state_and_leaves_out_zeros()
    {
        var c = Checklist();
        Check(c, 1, 1, 2, 3);
        Check(c, 2, 1);

        var t = PackingTexts.Tally(c.Rows());
        Assert.Equal((1, 1, 1, 0), (t.Complete, t.Partial, t.Untouched, t.Extra));
        Assert.Equal(("1 færdig", "1 i gang", "1 ikke startet", ""), (t.CompleteText, t.PartialText, t.UntouchedText, t.ExtraText));
    }

    [Fact]
    public void A_complete_order_gets_the_banner_with_its_count()
    {
        var c = Checklist();
        Check(c, 1, 1, 2, 3);
        Check(c, 2, 1, 2, 3, 4);
        Check(c, 3, 1);

        Assert.True(c.IsComplete);
        Assert.All(c.Rows(), r => Assert.Equal(PackingRowState.Complete, r.State));
        Assert.Equal("Ordre komplet — alle 8 tjekket ud", PackingTexts.CompleteBanner(c));
    }
}
