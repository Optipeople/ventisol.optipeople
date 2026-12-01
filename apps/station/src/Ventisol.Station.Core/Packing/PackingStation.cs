using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Core.Packing;

// What a scan at a Pakning station did to the checklists, for the tile's and the widget's words
// (PackingTexts). Piece: the piece scanned. Opened: the first check-out of the order (no tick before).
// Completed: this scan made the order complete. Extra: the list does not expect the piece. Again: it
// came back from rework and is checked out again. At: its check-out time (for AlreadyChecked the
// earlier one). Count / Expected: "12 af 18" after it (Expected null: not known). Loading: the list is
// not there yet. NoList: no production list was found (the list is the scans). SwitchedFrom: the order
// that was active before, left half done; Missing: how many it still misses (null: not known).
// Activated: the scan made its order the active one (it was not before), also when it checked nothing.
public sealed record PackingNote(int Order, Barcode Piece)
{
    public bool Opened { get; init; }
    public bool Activated { get; init; }
    public bool Completed { get; init; }
    public bool Extra { get; init; }
    public bool Again { get; init; }
    public DateTimeOffset? At { get; init; }
    public int Count { get; init; }
    public int? Expected { get; init; }
    public bool Loading { get; init; }
    public bool NoList { get; init; }
    public int? SwitchedFrom { get; init; }
    public int? Missing { get; init; }
}

// The checklists of one Pakning station (docs/plan-packing-checklist.md §2.1, §4): any number of
// orders open, one active (the order of the piece scanned last). Pure: no I/O, no clock of its own.
// Pallets (#3, plan step 11) are not here yet.
public sealed class PackingStation
{
    // An open order with no check-out for this long leaves the strip. It stays open.
    public static readonly TimeSpan StripDays = TimeSpan.FromDays(14);

    // A complete order stays on screen this long after its last check-out, then the idle text shows.
    public static readonly TimeSpan CompleteShown = TimeSpan.FromMinutes(2);

    readonly Dictionary<int, PackingChecklist> _orders = [];

    public int? ActiveOrder { get; private set; }

    // "Luk ordre" on the widget set the active order aside: none is active, and the rows don't make
    // one active again (the window's ApplyPacking) until a scan here does. Kept in packing.json.
    public bool Closed { get; private set; }

    public PackingChecklist? Active => ActiveOrder is { } o ? _orders.GetValueOrDefault(o) : null;

    public IReadOnlyCollection<PackingChecklist> Checklists => _orders.Values;

    public PackingChecklist? Find(int order) => _orders.GetValueOrDefault(order);

    // The checklist of order, made empty (list not loaded) when there is none yet.
    public PackingChecklist Checklist(int order)
    {
        if (!_orders.TryGetValue(order, out var c)) _orders[order] = c = new PackingChecklist(order);
        return c;
    }

    // The checklist to show at now: the active one, unless it is complete and was finished more than
    // CompleteShown ago (then null: "Scan et element for at åbne pakkelisten").
    public PackingChecklist? Shown(DateTimeOffset now) =>
        Active is { } a && !(a.IsComplete && a.LastCheck is { } last && now - last >= CompleteShown) ? a : null;

    // The orders open besides the active one: a check-out, not complete, the last within StripDays of
    // now. Newest first.
    public IReadOnlyList<PackingChecklist> OpenOrders(DateTimeOffset now) =>
        [.. _orders.Values.Where(c => c.Order != ActiveOrder && IsOpen(c) && c.LastCheck is { } last && now - last <= StripDays)
            .OrderByDescending(c => c.LastCheck)];

    // At least one check-out (standing, or one back in production) and not complete.
    public static bool IsOpen(PackingChecklist c) => !c.IsComplete && c.Ticks.Count > 0;

    // Complete orders done with: not active, the last check-out more than StripDays before now. They
    // leave memory (packing.json drops them already); a scan or the rows bring one back. An order
    // with no check-out is kept: the rows of the last 36 hours would make it again at every load. True
    // when one went.
    public bool Prune(DateTimeOffset now)
    {
        var gone = _orders.Values
            .Where(c => c.Order != ActiveOrder && c.IsComplete && c.LastCheck is { } last && now - last > StripDays)
            .Select(c => c.Order).ToList();
        foreach (var o in gone) _orders.Remove(o);
        return gone.Count > 0;
    }

    // Orders whose list is not loaded yet, the active one first.
    public IEnumerable<int> NeedList() =>
        _orders.Values.Where(c => c.List is null).OrderByDescending(c => c.Order == ActiveOrder).Select(c => c.Order);

    // The order's list arrived (from the PDF, or from the scans when there is none). The ticks stay.
    public void SetList(PackingList list) => Checklist(list.Order).SetList(list);

    // Whether a scan of the piece now checks it out (Scan): not while its check-out stands (then it
    // writes nothing). A piece back in production is checked out again. What decides, before the
    // scan, that it is stopped at another station first (docs/plan-packing-checklist.md §4).
    public bool WillCheck(Barcode piece) => Find(piece.Order)?.IsChecked(piece) != true;

    // A piece scanned at the Pakning station at now. running: the piece's In at this station, if it
    // is in progress here (scanned in before the station was set to Pakning): the check-out is its
    // Out, its time since that In. Already checked out: nothing is stored, the order becomes active.
    // Else one row, an Out with CheckedOut (its ScanId fixed here, so the tick and the row share it),
    // and its record for the day's history.
    public StationOutcome Scan(StationConfig station, Barcode piece, DateTimeOffset now, ActiveElement? running = null)
    {
        var previous = Active;
        var c = Checklist(piece.Order);
        var opened = c.Ticks.Count == 0;
        var id = Guid.NewGuid();
        var r = c.Check(piece, now, id);
        ActiveOrder = piece.Order;
        Closed = false;

        var note = new PackingNote(piece.Order, piece)
        {
            Opened = opened,
            Activated = previous?.Order != piece.Order,
            Completed = r.Completed,
            Extra = r.Extra,
            Again = r.Again,
            At = r.At,
            Count = c.List is { Known: true } ? r.Count : c.CheckedOut,
            Expected = r.Expected,
            Loading = c.List is null,
            NoList = c.List is { Source: PackingListSource.Scans },
        };
        if (r.Kind == PackingResultKind.AlreadyChecked)
            return StationOutcome.Unchanged(OutcomeReason.AlreadyChecked) with { Element = piece, Packing = note };

        if (previous is not null && previous.Order != piece.Order && IsOpen(previous))
            note = note with { SwitchedFrom = previous.Order, Missing = previous.Missing };

        IReadOnlyList<Pass> passes = running is null ? [new Pass(now, now)] : running.PassesTo(now);
        var row = new ScanResult(ScanKind.Out, station, piece, now, now - (running?.Since ?? now)) { Event = ScanEventKind.CheckedOut, ScanId = id };
        return new StationOutcome(OutcomeKind.CheckedOut, [row])
        {
            Element = piece,
            Duration = running?.Elapsed(now) ?? TimeSpan.Zero,
            Done = [WorkRecord.Chain(station, piece, passes, ScanEventKind.CheckedOut)],
            Packing = note,
        };
    }

    // The rows as OptiCloud, the journal and the outbox have them: every order with a check-out among
    // them (at station, when given: another Pakning station's orders are not in this one's strip), and
    // every order here, is rebuilt (PackingChecklist.Apply). The active order stays.
    public void Apply(IEnumerable<ScanEvent> events, int? station = null)
    {
        var rows = events as IReadOnlyCollection<ScanEvent> ?? [.. events];
        var orders = rows.Where(e => e is { Direction: ScanDirection.Out, Event: ScanEventKind.CheckedOut } && (station is null || e.StationNo == station))
            .Select(e => e.Barcode.Order).Concat(_orders.Keys).Distinct().ToList();
        foreach (var o in orders) Checklist(o).Apply(rows);
    }

    // The newest CheckedOut row at station among the rows: what a viewer, or a restart without a
    // store, makes active. Null with none.
    public static int? ActiveFromRows(IEnumerable<ScanEvent> events, int station) =>
        events.Where(e => e is { Direction: ScanDirection.Out, Event: ScanEventKind.CheckedOut } && e.StationNo == station)
            .MaxBy(e => e.At)?.Barcode.Order;

    // The active order as kept (PackingStore) or chosen by the rows; null clears it.
    public void Activate(int? order)
    {
        if (order is { } o) Checklist(o);
        ActiveOrder = order;
    }

    // "Luk ordre": the active order is set aside, by hand. It stays open (in the strip, and its ticks
    // stay), the widget shows the idle text and its machine in OptiPeople runs no order. The order
    // set aside, or null when none was active.
    public int? Close()
    {
        var order = ActiveOrder;
        ActiveOrder = null;
        Closed = true;
        return order;
    }

    // Back to what a store held: the ticks per order, the active order, and whether it was set aside.
    public void Restore(IEnumerable<(int Order, IEnumerable<PackingTick> Ticks)> orders, int? active, bool closed = false)
    {
        Closed = closed && active is null;
        _orders.Clear();
        foreach (var (order, ticks) in orders)
        {
            var c = Checklist(order);
            foreach (var t in ticks.OrderBy(t => t.At))
            {
                c.Check(t.Barcode, t.At, t.ScanId);
                if (t.ReturnedTo is { } station) c.Return(t.Barcode, station, t.At);
            }
        }
        ActiveOrder = active;
        if (active is { } a) Checklist(a);
    }
}
