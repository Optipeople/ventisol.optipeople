using System.Windows;
using CommunityToolkit.Mvvm.ComponentModel;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.ViewModels;

// Saved with the layout as numbers: a new kind goes at the end, or saved layouts load as another.
public enum WidgetKind { Clock, Kpi, RecentOrders, Document, Packing, WeekProgress, StuckOrders, MachineEfficiency, WeekKpis, Behind }

// OrdersPacked keeps its name so layouts saved with it still load; it counts orders scanned out at packing.
public enum KpiMetric { Elements, AverageTime, StationsBusy, OrdersPacked }

// What a widget is, as saved with the layout. Station: whose element a Document widget shows, or
// whose checklist a Packing widget shows.
public sealed record WidgetSpec(string Id, WidgetKind Kind, KpiMetric? Metric = null, int? Station = null);

// A block that is not a station. Updated once a second from the same numbers as the report page.
public abstract class WidgetViewModel(WidgetSpec spec) : ObservableObject
{
    public WidgetSpec Spec => spec;
    public string Id => spec.Id;

    public abstract void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders);

    // The widgets one can add, in the order the picker lists them.
    public static IReadOnlyList<(string Label, WidgetKind Kind, KpiMetric? Metric, int Columns, int Rows)> Catalog { get; } =
    [
        ("Ur", WidgetKind.Clock, null, 3, 2),
        ("Seneste ordrer", WidgetKind.RecentOrders, null, 4, 4),
        ("Ugens produktion", WidgetKind.WeekProgress, null, 6, 6),
        ("Fastlåste ordrer", WidgetKind.StuckOrders, null, 6, 4),
        ("Ugens nøgletal", WidgetKind.WeekKpis, null, 6, 4),
        ("Bagud", WidgetKind.Behind, null, 6, 4),
        ("Tal: elementer i dag", WidgetKind.Kpi, KpiMetric.Elements, 3, 2),
        ("Tal: gns. tid pr. station", WidgetKind.Kpi, KpiMetric.AverageTime, 3, 2),
        ("Tal: stationer i gang", WidgetKind.Kpi, KpiMetric.StationsBusy, 3, 2),
        ("Tal: ordrer ved pakning i dag", WidgetKind.Kpi, KpiMetric.OrdersPacked, 3, 2),
    ];

    // A Document widget needs its own document view model, which the window makes (it has the folder).
    // A Packing widget needs its station's checklists (packing: by station number; null for a station
    // that is not set to Pakning, which then shows an empty list).
    public static WidgetViewModel Create(WidgetSpec spec, Func<OrderDocumentViewModel> document, Func<int, StationViewModel?>? station = null) => spec.Kind switch
    {
        WidgetKind.Document => new DocumentWidget(spec, document()),
        WidgetKind.Packing => new PackingWidget(spec, station?.Invoke(spec.Station ?? 0) is { } s ? new PackingViewModel(s) : null),
        WidgetKind.Clock => new ClockWidget(spec),
        WidgetKind.RecentOrders => new RecentOrdersWidget(spec),
        WidgetKind.WeekProgress => new WeekProgressWidget(spec),
        WidgetKind.StuckOrders => new StuckOrdersWidget(spec),
        WidgetKind.MachineEfficiency => new MachineEfficiencyWidget(spec),
        WidgetKind.WeekKpis => new WeekKpisWidget(spec),
        WidgetKind.Behind => new BehindWidget(spec),
        _ => new KpiWidget(spec),
    };
}

// The clock face keeps its own time; there is nothing to feed it.
public sealed class ClockWidget(WidgetSpec spec) : WidgetViewModel(spec)
{
    public override void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders) { }
}

// One number, large, with what it is above it and how it is counted below.
public sealed partial class KpiWidget(WidgetSpec spec) : WidgetViewModel(spec)
{
    [ObservableProperty] public partial string Label { get; private set; } = "";
    [ObservableProperty] public partial string Value { get; private set; } = "";
    [ObservableProperty] public partial string Note { get; private set; } = "";

    public override void Update(DateTimeOffset now, Kpis k, IReadOnlyList<OrderLine> orders)
    {
        (Label, Value, Note) = Spec.Metric switch
        {
            KpiMetric.AverageTime => ("Gns. tid pr. station", k.AverageTime is { } a ? Format.Duration(a) : "-", "Fra scan ind til scan ud"),
            KpiMetric.StationsBusy => ("Stationer i gang", $"{k.StationsBusy}/{k.Stations}", "Lige nu"),
            KpiMetric.OrdersPacked => ("Ordrer ved pakning", k.OrdersAtPacking.ToString(), "Scannet ud i dag"),
            _ => ("Elementer", k.Elements.ToString(), "Scannet i dag"),
        };
    }
}

// A station's element document, small enough to sit among the tiles: it follows the station as a scan
// moves it to a new element, the same as the full document does. A tap opens the full one (MainWindow).
public sealed class DocumentWidget(WidgetSpec spec, OrderDocumentViewModel document) : WidgetViewModel(spec)
{
    public int Station => Spec.Station ?? 0;
    public OrderDocumentViewModel Document => document;

    // Fed by the window, which knows each station's element (TargetFor), not from the day's numbers.
    public override void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders) { }
}

// A Pakning station's checklist (docs/plan-packing-checklist.md §2.2): the active order with a row per
// position and a chip per piece, the message line and the open orders. Packing null: the station is
// not set to Pakning (or is gone), and the block says so.
public sealed class PackingWidget(WidgetSpec spec, PackingViewModel? packing) : WidgetViewModel(spec)
{
    public int Station => Spec.Station ?? 0;
    public PackingViewModel? Packing => packing;
    public bool IsOff => packing is null;

    public override void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders) => packing?.Refresh(now);
}

public sealed record RecentOrderRow(string Order, string Where, string Total, bool Active);

public sealed partial class RecentOrdersWidget(WidgetSpec spec) : WidgetViewModel(spec)
{
    const int Count = 10;

    [ObservableProperty] public partial IReadOnlyList<RecentOrderRow> Rows { get; private set; } = [];

    public override void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders)
    {
        var rows = orders.Take(Count).Select(o => new RecentOrderRow(
            o.Order.ToString(),
            DayReport.Where(o),
            Format.Long(o.Total),
            o.ActiveAt.Count > 0)).ToList();
        // Only swap the list when something changed, so the rows don't rebuild every second for nothing.
        if (!rows.SequenceEqual(Rows)) Rows = rows;
    }
}

// A row of "Ugens produktion": an order's texts (WeekBoard.Line) and the bar as two star columns, or a
// line in place of several orders (Summary: "+ 6 ikke startet", or "✓ 8 ordrer pakket" when IsPacked).
public sealed record WeekRowView(WeekLine? Line, string? Summary = null, bool IsPacked = false)
{
    public bool IsSummary => Line is null;
    public string Order => Line?.Order ?? "";
    public string Customer => Line?.Customer ?? "";
    public string? Tag => Line?.Tag;
    public bool Carried => Line?.Tag is not null;
    public string Percent => Line?.Percent ?? "";
    public string Figure => Line?.Figure ?? "";
    public string Status => Line?.Status ?? "";
    public WeekLineState State => Line?.State ?? WeekLineState.NotStarted;
    public GridLength ShareDone => new(Line?.Share ?? 0, GridUnitType.Star);
    public GridLength ShareLeft => new(1 - (Line?.Share ?? 0), GridUnitType.Star);
}

// "Ugens produktion", for the production manager's screen: the orders planned for this ISO week (and
// those carried over from earlier weeks), each with how far it is, read from the portal by the window
// (MainWindow.ReadWeek) and handed over with Apply. Keeps the last week it had when a read fails, and
// says so. Nothing pages: the view says how much room the rows have (Room), and WeekBoard.Fit folds,
// shrinks (RowScale) and cuts the list to fit it.
public sealed partial class WeekProgressWidget(WidgetSpec spec) : WidgetViewModel(spec)
{
    WeekProgress? _data;
    PortalError? _error;
    DateTimeOffset? _updatedAt;
    bool _loaded;
    (double Space, double Row, double MinRow) _room = (double.PositiveInfinity, 1, 1);
    DateTimeOffset _now = DateTimeOffset.Now;

    [ObservableProperty] public partial string Title { get; private set; } = WeekBoard.Title(WeekProgress.IsoWeek(DateTime.Today).Week);
    [ObservableProperty] public partial string Short { get; private set; } = $"UGE {WeekProgress.IsoWeek(DateTime.Today).Week}";
    [ObservableProperty] public partial string Range { get; private set; } = "";
    [ObservableProperty] public partial string Percent { get; private set; } = "";
    [ObservableProperty] public partial string ElementsText { get; private set; } = "";
    [ObservableProperty] public partial string OrdersText { get; private set; } = "";
    // "+ 3 overført fra tidligere uger"; null when none are.
    [ObservableProperty] public partial string? CarriedText { get; private set; }
    // "Opdateret 10:42", or why the data is old.
    [ObservableProperty] public partial string Note { get; private set; } = "";
    [ObservableProperty] public partial bool NoteWarn { get; private set; }
    // Behind the even pace of the week (WeekBoard.Behind).
    [ObservableProperty] public partial bool IsBehind { get; private set; }
    [ObservableProperty] public partial bool HasTotals { get; private set; }
    // In place of the rows: loading, an empty week, or why there is nothing. Null: the rows.
    [ObservableProperty] public partial string? Message { get; private set; } = "Henter ugeplan…";
    [ObservableProperty] public partial IReadOnlyList<WeekRowView> Rows { get; private set; } = [];
    // The rows' height and text against normal (WeekFit.Scale): 1, or shrunk to fit the tile.
    [ObservableProperty] public partial double RowScale { get; private set; } = 1;
    [ObservableProperty] public partial GridLength ShareDone { get; private set; } = new(0, GridUnitType.Star);
    [ObservableProperty] public partial GridLength ShareLeft { get; private set; } = new(1, GridUnitType.Star);
    // The even pace: where the week's bar would be by now.
    [ObservableProperty] public partial GridLength PaceDone { get; private set; } = new(0, GridUnitType.Star);
    [ObservableProperty] public partial GridLength PaceLeft { get; private set; } = new(1, GridUnitType.Star);

    // The room for the rows, from the view: the height they have, a row's normal height and the least it
    // may shrink to, all in pixels on the screen.
    public void Room(double space, double row, double minRow)
    {
        if (_room == (space, row, minRow)) return;
        _room = (space, row, minRow);
        ShowRows();
    }

    public bool HasData => _data is not null;

    // A read's outcome. A failure keeps the week shown before, with the reason in Note.
    public void Apply(PortalResult<WeekProgress> result, DateTimeOffset at)
    {
        _loaded = true;
        _error = result.Error;
        if (result.Data is { } data)
        {
            _data = data;
            _updatedAt = at;
        }
        _now = at;
        ShowHeader();
        ShowRows();
    }

    public override void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders)
    {
        _now = now;
        ShowHeader();
    }

    void ShowHeader()
    {
        var data = _data;
        var week = data?.Week ?? WeekProgress.IsoWeek(_now.LocalDateTime).Week;
        Title = WeekBoard.Title(week);
        Short = $"UGE {week}";
        HasTotals = data is not null;
        if (data is not null)
        {
            var t = data.Totals;
            Range = WeekBoard.Range(data.WeekStart, data.WeekEnd);
            Percent = $"{WeekBoard.Percent(t)} %";
            ElementsText = WeekBoard.Elements(t);
            OrdersText = WeekBoard.Orders(t);
            CarriedText = WeekBoard.Carried(t);
            var share = WeekBoard.Share(t);
            ShareDone = new(share, GridUnitType.Star);
            ShareLeft = new(1 - share, GridUnitType.Star);
            var pace = WeekBoard.Elapsed(_now.LocalDateTime, data.WeekStart);
            PaceDone = new(pace, GridUnitType.Star);
            PaceLeft = new(1 - pace, GridUnitType.Star);
            IsBehind = WeekBoard.Behind(t, _now.LocalDateTime, data.WeekStart);
        }
        var updated = _updatedAt is { } u ? u.LocalDateTime.ToString("HH':'mm", System.Globalization.CultureInfo.InvariantCulture) : null;
        (Note, NoteWarn) = (_error, updated) switch
        {
            (null, { } at) => ($"Opdateret {at}", false),
            ({ } e, { } at) => ($"{Why(e)} · data fra {at}", true),
            ({ } e, null) => (Why(e), true),
            _ => ("", false),
        };
        Message = data is null ? (_loaded && _error is { } err ? Why(err) : "Henter ugeplan…")
            : data.Orders.Count == 0 ? $"Ingen ordrer i uge {data.Week}"
            : null;
    }

    public static string Why(PortalError e) => e switch
    {
        PortalError.NoPortal => "Portal-adressen er ikke sat op",
        PortalError.NotConnected => "Venter på forbindelse til OptiCloud",
        PortalError.Unauthorized => "Portalen afviser stationens login",
        PortalError.Rejected or PortalError.BadAnswer => "Uventet svar fra portalen",
        _ => "Ingen forbindelse til portalen",
    };

    void ShowRows()
    {
        var orders = _data?.Orders ?? [];
        var fit = WeekBoard.Fit(orders, _room.Space, _room.Row, _room.MinRow);
        var rows = fit.Shown.Select(o => new WeekRowView(WeekBoard.Line(o))).ToList();
        if (fit.Rest is { } rest) rows.Add(new WeekRowView(null, rest));
        if (fit.Packed is { } packed) rows.Add(new WeekRowView(null, packed, IsPacked: true));
        // Only swap the list when something changed, so the rows don't rebuild for nothing.
        if (!rows.SequenceEqual(Rows)) Rows = rows;
        RowScale = fit.Scale;
    }
}
