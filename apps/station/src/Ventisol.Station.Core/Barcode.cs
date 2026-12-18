using System.Diagnostics.CodeAnalysis;

namespace Ventisol.Station.Core;

// What the station knows about order numbers, to settle a 14-digit label that both layouts can read.
// Exists: whether an order is known to exist (an order PDF in the 3E folder); false when unknown.
// Recent: an order number from the work going on now, such as the last element scanned.
// Newest: the highest order number known to exist (the newest order PDF); null when unknown.
public sealed record OrderHints(Func<int, bool>? Exists = null, int? Recent = null, int? Newest = null);

// The 12-digit label barcode on every element, e.g. 058556050103:
// a leading 0, the 5-digit order number, position, sub-position and piece number.
// An order of 4 digits or fewer (the short series, e.g. 2634) is padded with 0s to 5 digits:
// 002634010301 is order 2634, Pos. 1, sub-position 03, piece 01.
// Profile labels from the saw (Schirmer) carry 14 digits in one of two layouts, both read as their element:
//   05883003010114  order first:    0 + order + position + sub-position + piece + profile number
//   03058830010105  position first: position + 0 + order + sub-position + piece + profile number
//   00263401030102  order first, short order 2634 (Schirmer SchirmU49_2634.xml)
// Both of these are order 58830, Pos. 3, piece 1. See Element for how the layout is chosen.
public sealed record Barcode(string Raw, int Order, int Position, int SubPosition, int Piece)
{
    // Orders in production in November 2026 were 587xx-588xx, and order numbers only grow. When a label
    // could be read both ways, a reading with an order below this was never the right one. A new scan
    // (TryParseScan) with an order below it is not an element at all, unless the order is known.
    public const int OldestOrder = 58000;

    // A new scan (TryParseScan) with an order more than this above the newest order the station knows
    // of is not an element either: a retail code with a 0 put in front reads as an order far above the
    // ones in production (7310865004703 as order 73108). About a year of orders at the pace of 2026.
    // The limit follows the orders as they grow, and there is none at all while the station knows no
    // order, so it can never shut real labels out.
    public const int NewestOrderMargin = 1000;

    // Orders below this are the short series (4 digits or fewer, 2603 to 2635 in November 2026), numbered
    // apart from the 5-digit orders. A new scan with such an order is an element, whatever the hints, as
    // long as position, sub-position and piece are not 00 (which a label never has).
    public const int ShortOrderLimit = 10000;

    public static bool IsShortOrder(int order) => order is > 0 and < ShortOrderLimit;

    // A barcode that is already stored: an outbox file, a journal line, a row in OptiCloud. Anything
    // with the digits of an element is read, whatever its order: it was a scan once, and a rule made
    // later must not drop it.
    public static bool TryParse(string? text, [NotNullWhen(true)] out Barcode? barcode, OrderHints? hints = null) =>
        TryParse(text, out barcode, hints, incoming: false);

    // A scan coming in from a scanner. What else gets scanned on a factory floor is the retail code
    // on a box (EAN-13 and UPC-A are 13 and 12 digits too), so here 12 digits must begin with the 0,
    // and the order must be OldestOrder or later and at most NewestOrderMargin above the newest order
    // known (hints.Recent, hints.Newest), or one the documents folder knows (hints.Exists): a remake of
    // an older order is still an element.
    public static bool TryParseScan(string? text, [NotNullWhen(true)] out Barcode? barcode, OrderHints? hints = null) =>
        TryParse(text, out barcode, hints, incoming: true);

    // A scan coming in at a station that has an element in progress: when the scan is that very
    // element, it is its Out, whatever its order. It was taken once (by an older version, or under
    // other hints) and must be able to end. False for any other scan: those go by TryParseScan.
    public static bool TryParseInProgress(string? text, Barcode? inProgress, [NotNullWhen(true)] out Barcode? barcode, OrderHints? hints = null) =>
        TryParseInProgress(text, inProgress is null ? [] : [inProgress], out barcode, hints);

    // The same at a station with several elements in progress: the scan is one of them.
    public static bool TryParseInProgress(string? text, IEnumerable<Barcode> inProgress, [NotNullWhen(true)] out Barcode? barcode, OrderHints? hints = null)
    {
        barcode = null;
        if (!TryParse(text, out var read, hints, incoming: false) || !inProgress.Any(b => b.Raw == read.Raw)) return false;
        barcode = read;
        return true;
    }

    static bool TryParse(string? text, [NotNullWhen(true)] out Barcode? barcode, OrderHints? hints, bool incoming)
    {
        barcode = null;
        var raw = text?.Trim();
        if (raw is null || !raw.All(char.IsAsciiDigit)) return false;

        // Some scans arrive without the leading 0. Put it back, but only when the 11 digits start with
        // the order number (never 0): 11 digits starting with 0 lost a digit elsewhere and would read as
        // the wrong order, position or piece. The same for 13 digits of a 14-digit label.
        if (raw.Length is 11 or 13 && raw[0] != '0') raw = "0" + raw;
        if (raw.Length == 14)
        {
            if (Element(raw, hints) is not { } element) return false;
            raw = element;
        }
        if (raw.Length != 12) return false;
        var order = int.Parse(raw.AsSpan(1, 5));
        if (incoming)
        {
            // The order has five digits, not six.
            if (raw[0] != '0') return false;
            // No order is 0.
            if (order == 0) return false;
            if (IsShortOrder(order))
            {
                if (raw.AsSpan(6, 2) is "00" || raw.AsSpan(8, 2) is "00" || raw.AsSpan(10, 2) is "00") return false;
            }
            else if (hints?.Exists?.Invoke(order) != true)
            {
                if (order < OldestOrder) return false;
                if (NewestKnown(hints) is { } newest && order > newest + NewestOrderMargin) return false;
            }
        }

        barcode = new Barcode(
            raw,
            Order: order,
            Position: int.Parse(raw.AsSpan(6, 2)),
            SubPosition: int.Parse(raw.AsSpan(8, 2)),
            Piece: int.Parse(raw.AsSpan(10, 2)));
        return true;
    }

    // The newest order the hints know of, never below OldestOrder; null when they know none.
    // A short order says nothing about the 5-digit ones: after a scan of order 2634 the station still
    // knows no newest order, and must not shut out the orders above OldestOrder + NewestOrderMargin.
    static int? NewestKnown(OrderHints? hints) =>
        (FiveDigit(hints?.Recent), FiveDigit(hints?.Newest)) is (null, null) ? null
            : Math.Max(OldestOrder, Math.Max(FiveDigit(hints?.Recent) ?? 0, FiveDigit(hints?.Newest) ?? 0));

    // The order when it is one of the 5-digit series, null for none or for a short order.
    static int? FiveDigit(int? order) => order is { } o && !IsShortOrder(o) ? o : null;

    // The 12-digit element of a 14-digit profile label, or null if neither layout fits.
    // Order first fits when it starts with 0 and then the order (never 0). Position first fits when the
    // third digit is the 0 before the order and the position is not 00. Many labels fit only one way.
    // A short order is padded with 0s, so order first may start 00 (00263401030102, order 2634): then
    // position first can't fit (its position would be 00), and the order's position must not be 00.
    // Position first with a short order (a 0 fourth digit) is not read: no such label has been seen,
    // and it would fit order first too (01002634... as order 10026), with no rule yet to tell them apart.
    // Both fit when the position is below 10 in the position-first layout (03058830010105 also reads as
    // order 30588), or when the order's second digit is 0 in the order-first layout (60xxx, 70xxx ...).
    // Then, in turn: a reading whose order is older than OldestOrder loses; an order that exists beats
    // one that doesn't; the order nearer to the work going on now wins (unless that work is a short
    // order, which is near neither); else the lower order wins, since the wrong reading is mostly far
    // above the orders in production.
    static string? Element(string raw, OrderHints? hints)
    {
        var orderFirst = raw[0] == '0' && (raw[1] != '0' || (raw[1..6] != "00000" && raw[6..8] != "00")) ? raw[..12] : null;
        var positionFirst = raw[2] == '0' && raw[3] != '0' && raw[..2] != "00" ? "0" + raw[3..8] + raw[..2] + raw[8..12] : null;
        if (orderFirst is null || positionFirst is null) return orderFirst ?? positionFirst;

        int a = int.Parse(raw.AsSpan(1, 5)), b = int.Parse(raw.AsSpan(3, 5));
        if ((a >= OldestOrder) != (b >= OldestOrder)) return a >= OldestOrder ? orderFirst : positionFirst;
        if (hints?.Exists is { } exists && exists(a) != exists(b)) return exists(a) ? orderFirst : positionFirst;
        if (FiveDigit(hints?.Recent) is { } recent && Math.Abs(a - recent) != Math.Abs(b - recent))
            return Math.Abs(a - recent) < Math.Abs(b - recent) ? orderFirst : positionFirst;
        return a <= b ? orderFirst : positionFirst;
    }

    // The one rule between a production list position and the barcode (as the portal's
    // subPositionOfListed, apps/web lib/orderdoc/position.ts): the printed sub-number IS the barcode's
    // sub-position, and a position printed without one is sub-position 01. So "3" is 03.01, "1.1" is
    // 01.01, "1.2" is 01.02, and a gap in the printed sub-numbers stays a gap ("1.1" and "1.3" are
    // 01.01 and 01.03). Antal counts up the piece, never the sub-position: "5.1" with Antal 4 is
    // 05.01.01 to 05.01.04. Checked against the live data on 2026-12-18 (docs/order-documents.md).
    // An earlier version took "5.1" for sub-position 02, which made the checklist of a coupled order
    // expect a piece that does not exist.
    public static int SubPositionOfListed(int? subNumber) => subNumber is >= 1 ? subNumber.Value : 1;

    // The list position of a barcode when no list is at hand, the rule read backwards: "5" for
    // sub-position 01 (the list may print it "5" or "5.1"), "5.2" for sub-position 02.
    public static string ListLabel(int position, int subPosition) => subPosition <= 1 ? $"{position}" : $"{position}.{subPosition}";

    // "Pos. 5.2" for sub-position 02; sub-position 01 is "Pos. 5".
    public string PositionLabel => $"Pos. {ListLabel(Position, SubPosition)}";
}
