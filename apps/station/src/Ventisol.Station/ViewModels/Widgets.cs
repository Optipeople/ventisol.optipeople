using CommunityToolkit.Mvvm.ComponentModel;
using Ventisol.Station.Core;

namespace Ventisol.Station.ViewModels;

public enum WidgetKind { Clock, Kpi, RecentOrders, Document, Packing }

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
