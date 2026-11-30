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

    [Fact]
    public void A_position_printed_with_a_sub_number_is_the_next_sub_position_on_the_label()
    {
        var list = PackingList.FromDocument(58830, PackingDocs.Document(58830, PackingDocs.Position(5, 2), PackingDocs.Position(5, 1, sub: 1)));

        Assert.Equal([1, 2], list.Positions.Select(p => p.SubPosition));
        Assert.True(list.Expects(Code("058830050201")));
        Assert.False(list.Expects(Code("058830050202")));
        Assert.True(list.Expects(Code("058830050102")));
        Assert.Equal(3, list.Expected);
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
        Assert.Equal(["1", "3", "5.1"], list.Positions.Select(p => p.Label));
        Assert.All(list.Positions, p => Assert.Null(p.Quantity));
        Assert.False(list.Known);
        Assert.Null(list.Expected);
        Assert.False(list.Expects(Code("058830010101")));
        Assert.Empty(list.ExpectedPieces());
    }

    [Fact]
    public void The_BS_list_adds_the_positions_the_list_lacks_with_their_antal()
    {
        // Order 58931: the list has 1 and 3, the BS list (bue/skrå) 2 and 3.1, and 1 again.
        var list = PackingDocs.Document(58931, PackingDocs.Position(1, 3), PackingDocs.Position(3, 1));
        var bs = PackingDocs.Document(58931, PackingDocs.Position(2, 2, system: "Bue"), PackingDocs.Position(1, 9), PackingDocs.Position(3, 1, sub: 1));

        var merged = PackingList.FromDocuments(58931, list, bs);

        Assert.Equal(["1", "3", "2", "3.1"], merged.Positions.Select(p => p.Label));
        // The list wins for a position in both.
        Assert.Equal([3, 1, 2, 1], merged.Positions.Select(p => p.Quantity!.Value));
        Assert.Equal("Bue", merged.Positions[2].Text);
        Assert.True(merged.Known);
        Assert.Equal(7, merged.Expected);
        Assert.True(merged.Expects(Code("058931020102")));
        Assert.False(merged.Expects(Code("058931020103")));
        Assert.True(merged.Expects(Code("058931030201")));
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
}
