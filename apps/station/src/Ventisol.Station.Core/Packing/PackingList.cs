using Ventisol.Station.Core.Cloud;
using Ventisol.Station.Core.Documents;

namespace Ventisol.Station.Core.Packing;

// Where an order's list of pieces comes from (docs/plan-packing-checklist.md §3). Document: the 3E
// production list. Scans: no list was found, so it is the pieces seen in the scans ("Uden
// produktionsliste"); such a list never makes the order complete on the station.
public enum PackingListSource { Document, Scans }

// One position of the list. Number and SubPosition as on the label (a "5" and a "5.1" in the PDF are
// both sub-position 01, a "5.2" is 02: Barcode.SubPositionOfListed). Label as printed ("5", "5.1"). Text: the element
// type (System), Opening: the first field's opening, Size: "Mål u/kobling" as printed. Quantity: Antal,
// null when the PDF's could not be read or the list comes from the scans.
public sealed record PackingPosition(int Number, int SubPosition, string Label, string? Text, string? Opening, string? Size, int? Quantity)
{
    // The barcode of piece n of this position in order.
    public Barcode Piece(int order, int n) => PackingList.Code(order, Number, SubPosition, n);

    public bool Holds(Barcode b) => b.Position == Number && b.SubPosition == SubPosition;
}

// The pieces an order is expected to have at packing: pieces 1 to Antal of every position.
public sealed record PackingList(int Order, string? Customer, int? DeliveryWeek, IReadOnlyList<PackingPosition> Positions, PackingListSource Source)
{
    // Every position's Antal is known: the order can be complete.
    public bool Known => Source == PackingListSource.Document && Positions.Count > 0 && Positions.All(p => p.Quantity is not null);

    // How many pieces the list expects; null when that is not known (Known false).
    public int? Expected => Known ? Positions.Sum(p => p.Quantity!.Value) : null;

    public PackingPosition? PositionFor(Barcode b) => Positions.FirstOrDefault(p => p.Holds(b));

    // A piece the list expects: its position is on the list (as printed, not from the scans) and its
    // piece number within Antal. A position whose Antal is unknown expects none of its pieces.
    public bool Expects(Barcode b) =>
        b.Order == Order && Source == PackingListSource.Document && PositionFor(b) is { Quantity: { } q } && b.Piece >= 1 && b.Piece <= q;

    // The pieces it expects, position by position as the PDF has them.
    public IEnumerable<Barcode> ExpectedPieces() =>
        Source == PackingListSource.Document
            ? Positions.Where(p => p.Quantity is not null).SelectMany(p => Enumerable.Range(1, p.Quantity!.Value).Select(n => p.Piece(Order, n)))
            : [];

    // From the order's production list. A position printed "5.1" is the barcode's sub-position 01,
    // "5.2" is 02 (Barcode.SubPositionOfListed).
    public static PackingList FromDocument(int order, OrderDocument document) => FromDocuments(order, document, null);

    // From the order's production list and its BS list (bue/skrå), as the portal counts an order's
    // positions (apps/web lib/orderdoc/order-lists.ts, mergeBsPositions): the list's positions, then
    // those of the BS list the list does not have. The same position is the same number and printed
    // sub-number ("5" is not "5.1"); one in both is the list's. The header is the list's, else the BS
    // list's. No BS list: the list alone.
    public static PackingList FromDocuments(int order, OrderDocument document, OrderDocument? bs)
    {
        var taken = document.Positions.Select(p => (p.Number, p.SubNumber)).ToHashSet();
        var positions = bs is null ? document.Positions : document.Positions.Concat(bs.Positions.Where(p => !taken.Contains((p.Number, p.SubNumber))));
        return new(
            order,
            document.Header.CustomerName ?? bs?.Header.CustomerName,
            document.Header.DeliveryWeek ?? bs?.Header.DeliveryWeek,
            PositionsOf(positions),
            PackingListSource.Document);
    }

    // The order's lists as read: null when there is no list (nor a BS list standing alone) with a position.
    public static PackingList? FromLoad(int order, OrderListsLoad load) =>
        load.List is { } list && FromDocuments(order, list, load.BsList) is { Positions.Count: > 0 } l ? l : null;

    // A position the list has twice (same number and sub-position on the label) is one position with
    // the Antal summed, its pieces 1 to the sum, the rest as its first row; an unreadable Antal on
    // either makes it unknown. As the portal's Pakkeliste panel and read model (apps/web
    // lib/orders-view/packing.ts, lib/derive/order.ts expectedGroups). A "5" and a "5.1" are the same
    // sub-position 01 and so one position too; no real list has printed both.
    static PackingPosition[] PositionsOf(IEnumerable<OrderPosition> positions) =>
        [.. positions
            .Select(p => new PackingPosition(
                p.Number,
                Barcode.SubPositionOfListed(p.SubNumber),
                p.Label,
                p.System,
                p.Fields.Select(f => f.Opening).FirstOrDefault(o => !string.IsNullOrWhiteSpace(o)),
                p.SizeWithoutCoupling?.Text,
                p.Quantity is > 0 ? p.Quantity : null))
            .GroupBy(p => (p.Number, p.SubPosition))
            .Select(g => g.First() with
            {
                Quantity = g.Aggregate((int?)0, (sum, p) => sum is null || p.Quantity is null ? null : sum + p.Quantity),
            })];

    // No list: the positions of the order seen in any scan, in position order, Antal unknown.
    public static PackingList FromScans(int order, IEnumerable<ScanEvent> events) => new(
        order, null, null,
        [.. events.Where(e => e.Barcode.Order == order)
            .Select(e => (e.Barcode.Position, e.Barcode.SubPosition)).Distinct()
            .OrderBy(p => p.Position).ThenBy(p => p.SubPosition)
            .Select(p => new PackingPosition(p.Position, p.SubPosition, Label(p.Position, p.SubPosition), null, null, null, null))],
        PackingListSource.Scans);

    // "5" for sub-position 01, "5.2" for sub-position 02 (Barcode.ListLabel).
    public static string Label(int position, int subPosition) => Barcode.ListLabel(position, subPosition);

    // The 12-digit label of a piece: 0, the order in 5 digits, position, sub-position, piece.
    public static Barcode Code(int order, int position, int subPosition, int piece) =>
        new($"0{order:D5}{position:D2}{subPosition:D2}{piece:D2}", order, position, subPosition, piece);
}
