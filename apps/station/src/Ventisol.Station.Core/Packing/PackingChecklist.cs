using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Core.Packing;

// A piece on the checklist. Open: not checked out. Checked: checked out and still so. Returned: it
// was checked out, then scanned in at an assembly station (rework), so it is back in production
// (docs/plan-packing-checklist.md §4) and the order is open again.
public enum PieceState { Open, Checked, Returned }

// A piece checked out at packing: when (its first check-out, docs/plan-packing-checklist.md §2.3),
// the ScanId of its CheckedOut row when known, and the station it went back to after, if it did.
public sealed record PackingTick(Barcode Barcode, DateTimeOffset At, Guid? ScanId = null, string? ReturnedTo = null)
{
    public bool Standing => ReturnedTo is null;
}

public enum PackingResultKind { Checked, AlreadyChecked, Undone, NotChecked }

// What one check or uncheck did. At: the check-out time (for AlreadyChecked the earlier one).
// Extra: the list does not expect the piece. Again: it was checked before and came back from
// rework. Count: the expected pieces checked out now; Expected: how many the list expects (null:
// not known); Completed: this check made the order complete.
public sealed record PackingResult(PackingResultKind Kind, Barcode Barcode)
{
    public DateTimeOffset? At { get; init; }
    public bool Extra { get; init; }
    public bool Again { get; init; }
    public int Count { get; init; }
    public int? Expected { get; init; }
    public bool Completed { get; init; }
}

// One chip: a piece of a position. At: its check-out time; ReturnedTo: the station it went back to.
public sealed record PackingChip(Barcode Barcode, PieceState State, DateTimeOffset? At = null, string? ReturnedTo = null)
{
    public int Piece => Barcode.Piece;
}

// One row of the checklist: a position and its pieces. Extra: pieces the list does not expect (the
// position is not on it, or the piece is above Antal), shown amber, never counted.
public sealed record PackingRow(PackingPosition Position, IReadOnlyList<PackingChip> Chips, bool Extra = false)
{
    public int Checked => Chips.Count(c => c.State == PieceState.Checked);

    // Every piece of a position with a known Antal is checked out.
    public bool Done => !Extra && Position.Quantity is not null && Chips.All(c => c.State == PieceState.Checked);

    // How the widget draws the row (docs/plan-packing-checklist.md §2.2): Complete (lit green),
    // Partial (some pieces checked out, or one back in production), Untouched (neutral), Extra (amber).
    public PackingRowState State =>
        Extra ? PackingRowState.Extra
        : Done ? PackingRowState.Complete
        : Chips.Any(c => c.State != PieceState.Open) ? PackingRowState.Partial
        : PackingRowState.Untouched;
}

public enum PackingRowState { Untouched, Partial, Complete, Extra }

// One order's checklist at a Pakning station (docs/plan-packing-checklist.md §4). Ticks are kept by
// barcode; the list (List) can come later or change, and the ticks stay. List null: not loaded yet.
public sealed class PackingChecklist(int order, PackingList? list = null)
{
    readonly Dictionary<string, PackingTick> _ticks = [];

    public int Order { get; } = order;

    public PackingList? List { get; private set; } = list;

    public IReadOnlyCollection<PackingTick> Ticks => _ticks.Values;

    // The latest check-out (standing or not); null with none.
    public DateTimeOffset? LastCheck => _ticks.Count > 0 ? _ticks.Values.Max(t => t.At) : null;

    // The pieces checked out now, expected or not.
    public int CheckedOut => _ticks.Values.Count(t => t.Standing);

    // The expected pieces checked out now ("12 af 18").
    public int Count => _ticks.Values.Count(t => t.Standing && List?.Expects(t.Barcode) == true);

    public int? Expected => List?.Expected;

    public int? Missing => Expected is { } e ? e - Count : null;

    // Every expected piece is checked out and none went back. Extras don't count. Without a known
    // list, never.
    public bool IsComplete => List is { Known: true } l && l.ExpectedPieces().All(IsChecked);

    // A piece came back to production after its check-out.
    public bool HasReturned => _ticks.Values.Any(t => !t.Standing);

    // The expected pieces not checked out now (open, or back in production), in the list's order: what
    // "Tjek resten ud" checks out by hand. None without a known list.
    public IReadOnlyList<Barcode> Remaining() => List is { Known: true } l ? [.. l.ExpectedPieces().Where(b => !IsChecked(b))] : [];

    public bool IsChecked(Barcode b) => _ticks.TryGetValue(b.Raw, out var t) && t.Standing;

    public PackingTick? Tick(Barcode b) => _ticks.GetValueOrDefault(b.Raw);

    // Not expected by a list read from the PDF: its position is not there, or the piece is above Antal.
    // A position with Antal unknown has no extras; nor has a list from the scans.
    public bool IsExtra(Barcode b) =>
        List is { Source: PackingListSource.Document } l && (l.PositionFor(b) is not { } p || p.Quantity is { } q && (b.Piece < 1 || b.Piece > q));

    // A new list, or a newer print of it. The ticks stay; a piece that dropped off becomes an extra.
    public void SetList(PackingList list) => List = list;

    // A scan at packing. Already checked out and standing: nothing changes (AlreadyChecked, with its
    // time). Else it is checked out now, also when it came back from rework (Again).
    public PackingResult Check(Barcode b, DateTimeOffset at, Guid? scanId = null)
    {
        if (_ticks.TryGetValue(b.Raw, out var tick) && tick.Standing)
            return Result(PackingResultKind.AlreadyChecked, b) with { At = tick.At, Extra = IsExtra(b) };
        var was = IsComplete;
        _ticks[b.Raw] = new PackingTick(b, at, scanId);
        return Result(PackingResultKind.Checked, b) with { At = at, Extra = IsExtra(b), Again = tick is not null, Completed = !was && IsComplete };
    }

    // Undo: the piece is not checked out any more (standing or back in production). NotChecked if it was not.
    public PackingResult Uncheck(Barcode b)
    {
        if (!_ticks.Remove(b.Raw, out var tick)) return Result(PackingResultKind.NotChecked, b);
        return Result(PackingResultKind.Undone, b) with { At = tick.At, Extra = IsExtra(b) };
    }

    // The piece was scanned in at another station after its check-out: back in production.
    public bool Return(Barcode b, string station, DateTimeOffset at)
    {
        if (!_ticks.TryGetValue(b.Raw, out var tick) || !tick.Standing || at < tick.At) return false;
        _ticks[b.Raw] = tick with { ReturnedTo = station };
        return true;
    }

    // The ticks as the rows say, for a restart or the order history read from OptiCloud. Oldest
    // first: a CheckedOut Out at a packing station checks the piece out (the first one stands while it
    // does); a Mark with Undo there unchecks it; an In at an assembly station after a check-out sends it
    // back. A tick this checklist holds whose ScanId is not among the rows (recorded here and not read
    // back yet, or older than the rows: the window of the last 36 hours) is kept, in its place in
    // time, as it was: one back in production stays so, as the rows can't say otherwise (the rework
    // In is older than they are too). The caller passes all it knows: OptiCloud, journal and outbox.
    public void Apply(IEnumerable<ScanEvent> events)
    {
        var rows = events.Where(e => e.Barcode.Order == Order).DistinctBy(e => e.ScanId).ToList();
        var ids = rows.Select(e => e.ScanId).ToHashSet();
        var steps = rows.Select(e => (e.At, (int)e.Direction, Row: (ScanEvent?)e, Kept: (PackingTick?)null))
            .Concat(_ticks.Values.Where(t => t.ScanId is not { } id || !ids.Contains(id))
                .Select(t => (t.At, (int)ScanDirection.Out, Row: (ScanEvent?)null, Kept: (PackingTick?)t)))
            .OrderBy(s => s.At).ThenBy(s => s.Item2).ToList();

        _ticks.Clear();
        foreach (var (_, _, row, kept) in steps)
        {
            if (kept is not null)
            {
                if (!IsChecked(kept.Barcode)) _ticks[kept.Barcode.Raw] = kept;
                continue;
            }
            var e = row!;
            if (e is { Direction: ScanDirection.Out, Event: ScanEventKind.CheckedOut })
            {
                if (!IsChecked(e.Barcode)) _ticks[e.Barcode.Raw] = new PackingTick(e.Barcode, e.At, e.ScanId);
            }
            else if (e is { Direction: ScanDirection.Mark, Event: ScanEventKind.Undo })
                _ticks.Remove(e.Barcode.Raw);
            else if (e is { Direction: ScanDirection.In, StationKind: StationKind.Assembly })
                Return(e.Barcode, e.Station, e.At);
        }
    }

    // The rows to show, in the list's order: per position its pieces (1 to Antal; with Antal unknown,
    // the pieces checked out), then the extras, by position. Without a list, the positions of the
    // pieces checked out.
    public IReadOnlyList<PackingRow> Rows()
    {
        var list = List ?? new PackingList(Order, null, null, [], PackingListSource.Scans);
        var rows = new List<PackingRow>();
        var ticks = _ticks.Values.ToList();
        PackingChip Chip(Barcode b) => _ticks.TryGetValue(b.Raw, out var t)
            ? new PackingChip(b, t.Standing ? PieceState.Checked : PieceState.Returned, t.At, t.ReturnedTo)
            : new PackingChip(b, PieceState.Open);

        var positions = list.Source == PackingListSource.Document
            ? list.Positions
            : [.. list.Positions.Concat(ticks.Where(t => list.PositionFor(t.Barcode) is null)
                    .Select(t => (t.Barcode.Position, t.Barcode.SubPosition)).Distinct()
                    .Select(p => new PackingPosition(p.Position, p.SubPosition, PackingList.Label(p.Position, p.SubPosition), null, null, null, null)))
                .OrderBy(p => p.Number).ThenBy(p => p.SubPosition)];

        foreach (var p in positions)
        {
            var pieces = p.Quantity is { } q
                ? Enumerable.Range(1, q).Select(n => p.Piece(Order, n))
                : ticks.Where(t => p.Holds(t.Barcode)).Select(t => t.Barcode).OrderBy(b => b.Piece);
            rows.Add(new PackingRow(p, [.. pieces.Select(Chip)]));
        }

        foreach (var g in ticks.Where(t => IsExtra(t.Barcode)).GroupBy(t => (t.Barcode.Position, t.Barcode.SubPosition)).OrderBy(g => g.Key.Position).ThenBy(g => g.Key.SubPosition))
        {
            var p = list.PositionFor(g.First().Barcode)
                ?? new PackingPosition(g.Key.Position, g.Key.SubPosition, PackingList.Label(g.Key.Position, g.Key.SubPosition), null, null, null, null);
            rows.Add(new PackingRow(p, [.. g.Select(t => t.Barcode).OrderBy(b => b.Piece).Select(Chip)], Extra: true));
        }
        return rows;
    }

    PackingResult Result(PackingResultKind kind, Barcode b) => new(kind, b) { Count = Count, Expected = Expected };
}
