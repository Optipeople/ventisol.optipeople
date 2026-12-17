using CommunityToolkit.Mvvm.ComponentModel;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.ViewModels;

// "Bagud", for the weekly production meeting's screen (read from across the room): last full week and
// this week so far side by side (planned against finished, load against capacity, orders late, at risk
// and carried over), then the most critical orders. The window polls the portal (Behind.FetchAsync) and
// hands the answer in (Show); Update only keeps the stale hint current between polls. Red is for late,
// amber for at risk; nothing behind is calm.
public sealed partial class BehindWidget(WidgetSpec spec) : WidgetViewModel(spec)
{
    // How old the last good answer may be before the block says what time it is from.
    public static readonly TimeSpan StaleAfter = TimeSpan.FromMinutes(10);

    Behind? _data;
    DateTimeOffset? _receivedAt;
    string? _why;

    [ObservableProperty] public partial string LastTitle { get; private set; } = Behind.LastTitle(WeekProgress.IsoWeek(DateTime.Today.AddDays(-7)).Week);
    [ObservableProperty] public partial string ThisTitle { get; private set; } = Behind.ThisTitle(WeekProgress.IsoWeek(DateTime.Today).Week);

    // Last week: the planned orders not packed by its Sunday, big; then planned against finished, and capacity.
    [ObservableProperty] public partial string LastMissed { get; private set; } = "–";
    [ObservableProperty] public partial bool LastMissedAlarm { get; private set; }
    [ObservableProperty] public partial string LastMissedText { get; private set; } = "";
    [ObservableProperty] public partial string LastFinishedText { get; private set; } = "";
    [ObservableProperty] public partial string LastCapacityText { get; private set; } = "";

    // This week: late, at risk and carried over, big; then the load against the capacity left.
    [ObservableProperty] public partial string Late { get; private set; } = "–";
    [ObservableProperty] public partial string AtRisk { get; private set; } = "–";
    [ObservableProperty] public partial string Carried { get; private set; } = "–";
    [ObservableProperty] public partial bool HasLate { get; private set; }
    [ObservableProperty] public partial bool HasRisk { get; private set; }
    [ObservableProperty] public partial string LoadText { get; private set; } = "";
    [ObservableProperty] public partial string CapacityText { get; private set; } = "";
    [ObservableProperty] public partial bool OverCapacity { get; private set; }

    [ObservableProperty] public partial IReadOnlyList<BehindLine> Lines { get; private set; } = [];
    // Orders there are in all; Lines may be fewer (the portal sends the most critical).
    [ObservableProperty] public partial int OrdersTotal { get; private set; }
    // Null when the data is good; else what to say in its place (not loaded yet, or the portal failed).
    [ObservableProperty] public partial string? Status { get; private set; } = "Henter data …";
    [ObservableProperty] public partial bool IsCalm { get; private set; }
    // "Data fra 10:42" once the last good answer is older than StaleAfter; else empty.
    [ObservableProperty] public partial string StaleText { get; private set; } = "";
    // Data from before the portal trusts it, or older orders left out; else empty.
    [ObservableProperty] public partial string Note { get; private set; } = "";

    public bool HasData => _data is not null;

    // A fresh answer, or null when the fetch failed (why: what to say). A failure keeps the last good data on
    // screen (an office screen should not flash empty on one missed poll); with none, it says why, calmly.
    public void Show(Behind? data, DateTimeOffset now, string? why = null)
    {
        if (data is null) _why = why ?? "Kan ikke hente data fra portalen";
        else (_data, _receivedAt, _why) = (data, now, null);
        Refresh(now);
    }

    public override void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders) => ShowStale(now);

    void Refresh(DateTimeOffset now)
    {
        ShowStale(now);
        var d = _data;
        Status = d is null ? _why ?? "Henter data …" : null;
        if (d is null) return;

        var (l, t) = (d.LastWeek, d.ThisWeek);
        LastTitle = Behind.LastTitle(l.Week);
        ThisTitle = Behind.ThisTitle(t.Week);

        LastMissed = Behind.Count(l.MissedOrders);
        LastMissedAlarm = l.MissedOrders > 0;
        LastMissedText = Behind.MissedText(l);
        LastFinishedText = Behind.FinishedText(l);
        LastCapacityText = $"Kapacitet {Behind.CapacityText(l.Capacity, d.CapacityEstimated)} elem.";

        Late = Behind.Count(t.Late);
        AtRisk = Behind.Count(t.AtRisk);
        Carried = Behind.Count(t.CarriedOver);
        HasLate = t.Late > 0;
        HasRisk = t.AtRisk > 0;
        LoadText = Behind.LoadText(t);
        CapacityText = Behind.RemainingCapacityText(t, d.CapacityEstimated);
        OverCapacity = t.OverCapacity;

        var lines = d.Orders.Select(Behind.Line).ToList();
        if (!lines.SequenceEqual(Lines)) Lines = lines;
        OrdersTotal = d.OrdersTotal;
        IsCalm = d.IsCalm;
        Note = d.NoteText();
    }

    void ShowStale(DateTimeOffset now) =>
        StaleText = _receivedAt is { } at && now - at > StaleAfter ? $"Data fra {Behind.Clock(at)}" : "";

    // A believable meeting for --showcase.
    public static Behind Sample(DateTimeOffset now) => Behind.Sample(now);
}
