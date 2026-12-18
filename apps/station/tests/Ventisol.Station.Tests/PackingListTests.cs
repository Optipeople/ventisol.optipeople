using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;
using Ventisol.Station.Core.Documents;
using Ventisol.Station.Core.Packing;
using static Ventisol.Station.Tests.TestScans;

namespace Ventisol.Station.Tests;

// Hand-made production lists for the packing tests.
static class PackingDocs
{
    public static OrderPosition Position(int number, int? quantity, int? sub = null, string? system = "Drej Kip", string? opening = "DK") =>
        new(sub is { } s ? $"{number}.{s}" : $"{number}", number, sub, system, null, null, null, quantity, null, [],
            [new Core.Documents.OrderField("1", opening, null, [], [], [])], null, null, new ElementSize(1485m, 1380m, "1485,0 * 1380,0"), [], [], [], [], 0, 1, null);

    public static OrderDocument Document(int order, params OrderPosition[] positions) =>
        new(null, 1, OrderDocumentHeader.Empty with { OrderNumber = order, Customer = ["Jensen Byg ApS"], DeliveryWeek = 48 }, positions, []);

    // Order 58830: Pos. 1 x3, Pos. 2 x4, Pos. 3 x1. Eight pieces.
    public static PackingList List58830() =>
        PackingList.FromDocument(58830, Document(58830, Position(1, 3), Position(2, 4, system: "Fast karm"), Position(3, 1, system: "Terrassedør")));
}

public class PackingListTests
{
    [Fact]
    public void A_document_expects_pieces_one_to_antal_of_every_position()
    {
        var list = PackingDocs.List58830();

        Assert.Equal(PackingListSource.Document, list.Source);
        Assert.True(list.Known);
        Assert.Equal(8, list.Expected);
        Assert.Equal("Jensen Byg ApS", list.Customer);
        Assert.Equal(48, list.DeliveryWeek);
        Assert.Equal(["058830010101", "058830010102", "058830010103", "058830020101"], list.ExpectedPieces().Take(4).Select(b => b.Raw));
        Assert.True(list.Expects(Code("058830020104")));
        Assert.False(list.Expects(Code("058830020105")));
        Assert.False(list.Expects(Code("058830070101")));
        Assert.False(list.Expects(Code("058831010101")));

        var p = list.Positions[0];
        Assert.Equal(("1", "Drej Kip", "DK", "1485,0 * 1380,0", 3), (p.Label, p.Text, p.Opening, p.Size, p.Quantity));
    }

    [Theory]
    [InlineData(null, 1)]
    [InlineData(1, 1)]
    [InlineData(2, 2)]
    [InlineData(3, 3)]
    [InlineData(0, 1)]
    public void The_printed_sub_number_is_the_sub_position_on_the_label(int? printed, int subPosition) =>
        Assert.Equal(subPosition, Barcode.SubPositionOfListed(printed));

    [Fact]
    public void A_coupled_pair_printed_1_1_and_1_2_is_sub_positions_01_and_02()
    {
        // Order 59057: one coupled element, printed "1.1" and "1.2". Its labels are 01.01 and 01.02.
        var list = PackingList.FromDocument(59057, PackingDocs.Document(59057, PackingDocs.Position(1, 1, sub: 1), PackingDocs.Position(1, 1, sub: 2)));

        Assert.Equal(["1.1", "1.2"], list.Positions.Select(p => p.Label));
        Assert.Equal([1, 2], list.Positions.Select(p => p.SubPosition));
        Assert.Equal(["059057010101", "059057010201"], list.ExpectedPieces().Select(b => b.Raw));
        Assert.Equal(2, list.Expected);
        Assert.False(list.Expects(Code("059057010301")));
        Assert.Equal("1.1", list.PositionFor(Code("059057010101"))!.Label);
        Assert.Equal("1.2", list.PositionFor(Code("059057010201"))!.Label);
        Assert.Null(list.PositionFor(Code("059057010301")));
    }

    [Fact]
    public void A_gap_in_the_printed_sub_numbers_stays_a_gap()
    {
        var list = PackingList.FromDocument(59057, PackingDocs.Document(59057, PackingDocs.Position(1, 1, sub: 1), PackingDocs.Position(1, 1, sub: 3), PackingDocs.Position(2, 1, sub: 2)));

        Assert.Equal(["059057010101", "059057010301", "059057020201"], list.ExpectedPieces().Select(b => b.Raw));
        Assert.False(list.Expects(Code("059057010201")));
        Assert.False(list.Expects(Code("059057020101")));
    }

    [Fact]
    public void A_plain_position_is_sub_position_01()
    {
        var list = PackingList.FromDocument(59057, PackingDocs.Document(59057, PackingDocs.Position(3, 1)));

        Assert.Equal(["059057030101"], list.ExpectedPieces().Select(b => b.Raw));
        Assert.False(list.Expects(Code("059057030201")));
    }

    [Fact]
    public void Antal_counts_up_the_piece_never_the_sub_position()
    {
        var list = PackingList.FromDocument(59057, PackingDocs.Document(59057,
            PackingDocs.Position(2, 2), PackingDocs.Position(5, 4, sub: 1), PackingDocs.Position(5, 2, sub: 2)));

        Assert.Equal(
            ["059057020101", "059057020102",
             "059057050101", "059057050102", "059057050103", "059057050104",
             "059057050201", "059057050202"],
            list.ExpectedPieces().Select(b => b.Raw));
        Assert.Equal(8, list.Expected);
        Assert.False(list.Expects(Code("059057020201")));
        Assert.False(list.Expects(Code("059057050105")));
        Assert.False(list.Expects(Code("059057050203")));
        Assert.False(list.Expects(Code("059057050301")));
    }

    [Fact]
    public void A_position_printed_both_plain_and_with_sub_number_1_is_one_position_with_the_antal_summed()
    {
        // "5" and "5.1" are both sub-position 01. No real list prints both; should one, it is taken as
        // a position listed twice.
        var list = PackingList.FromDocument(58830, PackingDocs.Document(58830, PackingDocs.Position(5, 2), PackingDocs.Position(5, 1, sub: 1)));

        Assert.Equal(["5"], list.Positions.Select(p => p.Label));
        Assert.Equal(["058830050101", "058830050102", "058830050103"], list.ExpectedPieces().Select(b => b.Raw));
        Assert.False(list.Expects(Code("058830050201")));
        Assert.Equal(3, list.Expected);
    }

    [Theory]
    [InlineData("058830030101", "3", "Pos. 3")]
    [InlineData("058830010201", "1.2", "Pos. 1.2")]
    [InlineData("058830010301", "1.3", "Pos. 1.3")]
    public void A_barcode_without_a_list_is_labelled_by_its_sub_position(string raw, string label, string positionLabel)
    {
        var b = Code(raw);
        Assert.Equal(label, PackingList.Label(b.Position, b.SubPosition));
        Assert.Equal(positionLabel, b.PositionLabel);
    }

    [Fact]
    public void A_position_listed_twice_is_one_position_with_the_antal_summed()
    {
        var list = PackingList.FromDocument(58830, PackingDocs.Document(58830,
            PackingDocs.Position(1, 2), PackingDocs.Position(2, 1, system: "Fast karm"), PackingDocs.Position(1, 3, system: "Andet")));

        Assert.Equal(["1", "2"], list.Positions.Select(p => p.Label));
        Assert.Equal(("Drej Kip", 5), (list.Positions[0].Text, list.Positions[0].Quantity));
        Assert.Equal(6, list.Expected);
        Assert.True(list.Expects(Code("058830010103")));
        Assert.True(list.Expects(Code("058830010105")));
        Assert.False(list.Expects(Code("058830010106")));
        Assert.Equal(6, list.ExpectedPieces().Count());

        var c = new PackingChecklist(58830, list);
        foreach (var b in list.ExpectedPieces()) Assert.False(c.Check(b, new DateTimeOffset(2026, 11, 25, 8, 0, 0, TimeSpan.Zero)).Extra);
        Assert.True(c.IsComplete);
        Assert.Equal([5, 1], c.Rows().Select(r => r.Chips.Count));
        Assert.DoesNotContain(c.Rows(), r => r.Extra);
    }

    [Fact]
    public void A_position_listed_twice_with_one_antal_unreadable_is_unknown()
    {
        var list = PackingList.FromDocument(58830, PackingDocs.Document(58830, PackingDocs.Position(1, 2), PackingDocs.Position(1, null)));

        Assert.Single(list.Positions);
        Assert.False(list.Known);
        Assert.False(list.Expects(Code("058830010101")));
    }

    [Fact]
    public void An_unreadable_antal_makes_the_count_unknown()
    {
        var list = PackingList.FromDocument(58830, PackingDocs.Document(58830, PackingDocs.Position(1, 3), PackingDocs.Position(2, null)));

        Assert.False(list.Known);
        Assert.Null(list.Expected);
        Assert.True(list.Expects(Code("058830010103")));
        Assert.False(list.Expects(Code("058830020101")));
    }

    [Fact]
    public void From_the_scans_the_positions_seen_with_antal_unknown()
    {
        var t = new DateTimeOffset(2026, 11, 25, 8, 0, 0, TimeSpan.Zero);
        var list = PackingList.FromScans(58830, [In("058830030101", 1, t), In("058830010102", 1, t), In("058830010101", 7, t), In("058830050201", 1, t), In("058831010101", 1, t)]);

        Assert.Equal(PackingListSource.Scans, list.Source);
        Assert.Equal(["1", "3", "5.2"], list.Positions.Select(p => p.Label));
        Assert.All(list.Positions, p => Assert.Null(p.Quantity));
        Assert.False(list.Known);
        Assert.Null(list.Expected);
        Assert.False(list.Expects(Code("058830010101")));
        Assert.Empty(list.ExpectedPieces());
    }

    [Fact]
    public void The_BS_list_adds_the_positions_the_list_lacks_with_their_antal()
    {
        // Order 58931: the list has 1 and 3, the BS list (bue/skrå) 2 and 3.2, and 1 again.
        var list = PackingDocs.Document(58931, PackingDocs.Position(1, 3), PackingDocs.Position(3, 1));
        var bs = PackingDocs.Document(58931, PackingDocs.Position(2, 2, system: "Bue"), PackingDocs.Position(1, 9), PackingDocs.Position(3, 1, sub: 2));

        var merged = PackingList.FromDocuments(58931, list, bs);

        Assert.Equal(["1", "3", "2", "3.2"], merged.Positions.Select(p => p.Label));
        // The list wins for a position in both.
        Assert.Equal([3, 1, 2, 1], merged.Positions.Select(p => p.Quantity!.Value));
        Assert.Equal("Bue", merged.Positions[2].Text);
        Assert.True(merged.Known);
        Assert.Equal(7, merged.Expected);
        Assert.True(merged.Expects(Code("058931020102")));
        Assert.False(merged.Expects(Code("058931020103")));
        Assert.True(merged.Expects(Code("058931030201")));
        Assert.False(merged.Expects(Code("058931030301")));
        Assert.False(merged.Expects(Code("058931010104")));

        Assert.Equal(["1", "3"], PackingList.FromDocuments(58931, list, null).Positions.Select(p => p.Label));
    }

    [Fact]
    public void The_header_is_the_lists_else_the_BS_lists()
    {
        var bare = new OrderDocument(null, 1, OrderDocumentHeader.Empty with { OrderNumber = 58931 }, [PackingDocs.Position(1, 1)], []);
        var bs = PackingDocs.Document(58931, PackingDocs.Position(2, 1));

        var merged = PackingList.FromDocuments(58931, bare, bs);

        Assert.Equal(("Jensen Byg ApS", 48), (merged.Customer, merged.DeliveryWeek));
        Assert.Equal(2, merged.Expected);
    }

    [Fact]
    public void A_piece_code_is_the_label_digits()
    {
        Assert.Equal("002634010301", PackingList.Code(2634, 1, 3, 1).Raw);
        Assert.Equal(Code("058830020104"), PackingList.Code(58830, 2, 1, 4));
    }

    [SamplesFact]
    public void Every_sample_gives_a_known_list_of_its_antal()
    {
        foreach (var file in Directory.GetFiles(OrderDocSamples.Folder!, "*.pdf"))
        {
            var doc = OrderDocumentParser.Parse(file);
            var list = PackingList.FromDocument(doc.Header.OrderNumber!.Value, doc);
            Assert.True(list.Known, Path.GetFileName(file));
            Assert.Equal(doc.Positions.Sum(p => p.Quantity!.Value), list.Expected);
            Assert.All(list.ExpectedPieces(), b => Assert.True(list.Expects(b)));
        }
    }

    [Fact]
    public void A_document_finds_the_position_printed_with_the_barcodes_sub_position()
    {
        var doc = PackingDocs.Document(59057, PackingDocs.Position(1, 1, sub: 1), PackingDocs.Position(1, 1, sub: 2), PackingDocs.Position(3, 2));

        Assert.Equal("1.1", doc.PositionFor(Code("059057010101"))!.Label);
        Assert.Equal("1.2", doc.PositionFor(Code("059057010201"))!.Label);
        // A position printed with sub-numbers names its parts itself: 01.03 is on none of them.
        Assert.Null(doc.PositionFor(Code("059057010301")));
        // A position printed without one lends its sheet to any sub-position.
        Assert.Equal("3", doc.PositionFor(Code("059057030102"))!.Label);
        Assert.Equal("3", doc.PositionFor(Code("059057030201"))!.Label);
        Assert.Null(doc.PositionFor(Code("059057040101")));
    }
}
