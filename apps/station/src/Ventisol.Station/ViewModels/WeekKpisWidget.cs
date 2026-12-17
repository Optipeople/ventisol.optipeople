using CommunityToolkit.Mvvm.ComponentModel;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.ViewModels;

// One period's cell of a KPI row: the value, and the change with its arrow and how it reads.
public sealed record KpiCellView(string Value, string Arrow, string Change, KpiTrend Trend);

// One KPI row of the table: its label, last week, this week so far.
public sealed record KpiRowView(WeekKpi Kpi, string Label, KpiCellView Last, KpiCellView This);

// "Ugens nøgletal": factory-wide KPIs for the weekly production meeting, last week and this week so far
// side by side, each with an arrow against the week before (this week: counts against last week up to the
// same point, rates and times against all of last week). The window polls the portal (WeekKpis.FetchAsync)
// and hands the answer in (Show). Update only moves the stale hint along between polls.
public sealed partial class WeekKpisWidget(WidgetSpec spec) : WidgetViewModel(spec)
{
    // How old the last good answer may be before the block says what time it is from.
    public static readonly TimeSpan StaleAfter = TimeSpan.FromMinutes(15);

    WeekKpis? _data;
    DateTimeOffset? _receivedAt;
    bool _failed;

    [ObservableProperty] public partial string LastHeading { get; private set; } = WeekKpis.LastWeekHeading;
    [ObservableProperty] public partial string LastWeekText { get; private set; } = "";
    [ObservableProperty] public partial string LastBasis { get; private set; } = "";
    [ObservableProperty] public partial string ThisHeading { get; private set; } = WeekKpis.ThisWeekHeading;
    [ObservableProperty] public partial string ThisWeekText { get; private set; } = "";
    [ObservableProperty] public partial string ThisBasis { get; private set; } = "";
    [ObservableProperty] public partial IReadOnlyList<KpiRowView> Rows { get; private set; } = [];
    // Under the table: which clock the times are on.
    [ObservableProperty] public partial string ClockText { get; private set; } = "";
    // In place of the table: loading or a failed first read. Null: the table.
    [ObservableProperty] public partial string? Message { get; private set; } = "Henter data …";
    // "Data fra 10:42" once the last good answer is older than StaleAfter; else empty.
    [ObservableProperty] public partial string StaleText { get; private set; } = "";

    public string Title => WeekKpis.Title;
    public bool HasData => _data is not null;

    // A fresh answer from the portal, or null when the fetch failed. A failure keeps the last good weeks on
    // screen; with none, it says so, calmly.
    public void Show(WeekKpis? data, DateTimeOffset now)
    {
        if (data is null) _failed = true;
        else (_data, _receivedAt, _failed) = (data, now, false);
        Refresh(now);
    }

    public override void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders) => ShowStale(now);

    void Refresh(DateTimeOffset now)
    {
        ShowStale(now);
        var d = _data;
        if (d is null)
        {
            Message = _failed ? "Kan ikke hente data fra portalen" : "Henter data …";
            return;
        }
        Message = null;
        LastWeekText = WeekKpis.WeekText(d.LastWeek);
        LastBasis = WeekKpis.BasisText(d.LastWeek);
        ThisWeekText = WeekKpis.WeekText(d.ThisWeek);
        ThisBasis = WeekKpis.BasisText(d.ThisWeek);
        ClockText = d.WorkingClock ? "Tider i arbejdstid" : "Tider i kalendertid";
        var rows = WeekKpis.All.Select(k => new KpiRowView(k, WeekKpis.Label(k), Cell(k, d.LastWeek), Cell(k, d.ThisWeek))).ToList();
        if (!rows.SequenceEqual(Rows)) Rows = rows;
    }

    static KpiCellView Cell(WeekKpi kpi, WeekKpiPeriod p)
    {
        var change = p.Change(kpi);
        var trend = WeekKpis.Trend(kpi, change);
        return new KpiCellView(WeekKpis.ValueText(kpi, p.Values), WeekKpis.Arrow(change, trend), WeekKpis.ChangeText(kpi, change), trend);
    }

    void ShowStale(DateTimeOffset now) =>
        StaleText = _receivedAt is { } at && now - at > StaleAfter ? $"Data fra {WeekKpis.Clock(at)}" : "";

    // A believable pair of weeks for --showcase.
    public static WeekKpis Sample(DateTimeOffset now) => WeekKpis.Sample(now);
}
