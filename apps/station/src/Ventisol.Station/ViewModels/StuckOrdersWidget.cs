using CommunityToolkit.Mvvm.ComponentModel;
using Ventisol.Station.Core;

namespace Ventisol.Station.ViewModels;

// Kind: the machine marker, "Maskine" / "Buffer", or empty for a station. Elements: "3 elem." or empty.
// Hours: how long, in whole hours, for the summary row's span when the row is folded.
public sealed record StuckOrderRow(string Order, string Customer, string Station, string Kind, string Elements, string Duration, string Since, int Hours);

// "Fastlåste ordrer": orders that have sat at one station or machine over a day, for the production
// manager's screen. The window polls the portal and hands the list in (Show); Update keeps the ages
// counting between polls. Every row is critical (red); no rows is calm.
public sealed partial class StuckOrdersWidget(WidgetSpec spec) : WidgetViewModel(spec)
{
    IReadOnlyList<StuckOrder>? _orders;
    string? _why;

    [ObservableProperty] public partial IReadOnlyList<StuckOrderRow> Rows { get; private set; } = [];
    [ObservableProperty] public partial int Count { get; private set; }
    // Null when the list is good; else what to say in its place (not loaded yet, or the portal failed).
    [ObservableProperty] public partial string? Status { get; private set; } = "Henter ordrer …";

    public bool HasOrders => Count > 0;
    public bool IsCalm => Status is null && Count == 0;

    // A fresh list from the portal, or null when the fetch failed (why: what to say). A failure keeps the
    // last good list on screen (an office screen should not flash empty on one missed poll); with none,
    // it says why.
    public void Show(IReadOnlyList<StuckOrder>? orders, DateTimeOffset now, string? why = null)
    {
        if (orders is null) _why = why ?? "Kan ikke hente ordrer fra portalen";
        else (_orders, _why) = (orders, null);
        Update(now, null!, []);
    }

    public override void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders)
    {
        Status = _orders is null ? _why ?? "Henter ordrer …" : null;
        var rows = _orders is null ? [] : StuckOrders.Sort(_orders, now).Select(o => new StuckOrderRow(
            o.OrderNo,
            o.Customer ?? "",
            o.StationName,
            StuckOrders.KindText(o.Kind),
            StuckOrders.ElementsText(o.Elements),
            StuckOrders.Duration(o.Age(now)),
            StuckOrders.SinceText(o.Since),
            (int)o.Age(now).TotalHours)).ToList();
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
