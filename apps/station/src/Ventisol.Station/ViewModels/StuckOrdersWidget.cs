using CommunityToolkit.Mvvm.ComponentModel;
using Ventisol.Station.Core;

namespace Ventisol.Station.ViewModels;

// Kind: the machine marker, "Maskine" / "Buffer", or empty for a station. Elements: "3 elem." or empty.
public sealed record StuckOrderRow(string Order, string Customer, string Station, string Kind, string Elements, string Duration, string Since);

// "Fastlåste ordrer": orders that have sat at one station or machine over a day, for the production
// manager's screen. The window polls the portal and hands the list in (Show); Update keeps the ages
// counting between polls. Every row is critical (red); no rows is calm.
public sealed partial class StuckOrdersWidget(WidgetSpec spec) : WidgetViewModel(spec)
{
    IReadOnlyList<StuckOrder>? _orders;
    bool _failed;

    [ObservableProperty] public partial IReadOnlyList<StuckOrderRow> Rows { get; private set; } = [];
    [ObservableProperty] public partial int Count { get; private set; }
    // Null when the list is good; else what to say in its place (not loaded yet, or the portal failed).
    [ObservableProperty] public partial string? Status { get; private set; } = "Henter ordrer …";

    public bool HasOrders => Count > 0;
    public bool IsCalm => Status is null && Count == 0;

    // A fresh list from the portal, or null when the fetch failed. A failure keeps the last good list
    // on screen (an office screen should not flash empty on one missed poll); with none, it says so.
    public void Show(IReadOnlyList<StuckOrder>? orders, DateTimeOffset now)
    {
        if (orders is null) _failed = true;
        else (_orders, _failed) = (orders, false);
        Update(now, null!, []);
    }

    public override void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders)
    {
        Status = _orders is null ? (_failed ? "Kan ikke hente ordrer fra portalen" : "Henter ordrer …") : null;
        var rows = _orders is null ? [] : StuckOrders.Sort(_orders, now).Select(o => new StuckOrderRow(
            o.OrderNo,
            o.Customer ?? "",
            o.StationName,
            StuckOrders.KindText(o.Kind),
            StuckOrders.ElementsText(o.Elements),
            StuckOrders.Duration(o.Age(now)),
            StuckOrders.SinceText(o.Since))).ToList();
        // Only swap the list when something changed, so the rows don't rebuild every second for nothing.
        if (!rows.SequenceEqual(Rows)) Rows = rows;
        if (Count != rows.Count)
        {
            Count = rows.Count;
            OnPropertyChanged(nameof(HasOrders));
        }
        OnPropertyChanged(nameof(IsCalm));
    }
}
