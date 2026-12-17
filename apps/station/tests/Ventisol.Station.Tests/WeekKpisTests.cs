using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Tests;

// The portal's "Ugens nøgletal" answer as the widget reads it, how a change reads, and the texts.
public class WeekKpisTests
{
    const string Full = """
        {
          "generatedAt": "2026-12-17T10:13:00.000Z", "clock": "working", "reliableFrom": "2026-12-03T00:00:00.000Z",
          "lastWeek": {
            "year": 2026, "week": 50, "from": "2026-12-06T23:00:00.000Z", "to": "2026-12-13T23:00:00.000Z", "complete": true,
            "values": { "elementsPacked": 116, "ordersPacked": 31, "onTimePercent": 96.8, "onTimeOrders": 30, "onTimeKnown": 31,
                        "leadSeconds": 151920, "waitSeconds": 92520, "reworkOrders": 7 },
            "changes": { "elementsPacked": null, "ordersPacked": null, "onTimePercent": null, "leadSeconds": null, "waitSeconds": null, "reworkOrders": null }
          },
          "thisWeek": {
            "year": 2026, "week": 51, "from": "2026-12-13T23:00:00.000Z", "to": "2026-12-17T10:13:00.000Z", "complete": false,
            "values": { "elementsPacked": 106, "ordersPacked": 25, "onTimePercent": 84, "leadSeconds": 167760, "waitSeconds": 135000, "reworkOrders": 5 },
            "changes": {
              "elementsPacked": { "basis": "same_point", "previous": 76, "delta": 30, "percent": 39 },
              "ordersPacked": { "basis": "same_point", "previous": 25, "delta": 0, "percent": 0 },
              "onTimePercent": { "basis": "full_week", "previous": 96.8, "delta": -12.8, "percent": -13 },
              "leadSeconds": { "basis": "full_week", "previous": 151920, "delta": 15840, "percent": 10 },
              "waitSeconds": { "basis": "full_week", "previous": 92520, "delta": 42480, "percent": 46 },
              "reworkOrders": { "basis": "same_point", "previous": 7, "delta": -2, "percent": -29 }
            }
          },
          "extra": true
        }
        """;

    [Fact]
    public void Parses_the_full_answer()
    {
        var k = WeekKpis.Parse(Full)!;
        Assert.True(k.WorkingClock);
        Assert.Equal((50, true), (k.LastWeek.Week, k.LastWeek.Complete));
        Assert.Equal((51, false), (k.ThisWeek.Week, k.ThisWeek.Complete));
        Assert.Equal(new WeekKpiValues(116, 31, 96.8, 151920, 92520, 7), k.LastWeek.Values);
        Assert.All(WeekKpis.All, kpi => Assert.Null(k.LastWeek.Change(kpi)));
        Assert.Equal(new KpiChange(ChangeBasis.SamePoint, 76, 30, 39), k.ThisWeek.Change(WeekKpi.Elements));
        Assert.Equal(ChangeBasis.FullWeek, k.ThisWeek.Change(WeekKpi.LeadTime)!.Basis);
    }

    [Fact]
    public void Refuses_what_is_no_such_answer_and_tolerates_missing_values()
    {
        Assert.Null(WeekKpis.Parse(null));
        Assert.Null(WeekKpis.Parse("nope"));
        Assert.Null(WeekKpis.Parse("[]"));
        Assert.Null(WeekKpis.Parse("""{ "lastWeek": { "week": 50 } }"""));
        var k = WeekKpis.Parse("""{ "clock": "wall", "lastWeek": { "week": 50, "values": null }, "thisWeek": { "week": "51", "values": { "ordersPacked": 3 } } }""")!;
        Assert.False(k.WorkingClock);
        Assert.Null(k.LastWeek.Values);
        Assert.Equal("–", WeekKpis.ValueText(WeekKpi.Elements, k.LastWeek.Values));
        Assert.Equal(new WeekKpiValues(0, 3, null, null, null, 0), k.ThisWeek.Values);
        Assert.Equal("–", WeekKpis.ValueText(WeekKpi.LeadTime, k.ThisWeek.Values));
        Assert.Null(k.ThisWeek.Change(WeekKpi.Orders));
    }

    [Theory]
    [InlineData(WeekKpi.Elements, 30, 39, KpiTrend.Better)]
    [InlineData(WeekKpi.Elements, -30, -39, KpiTrend.Worse)]
    [InlineData(WeekKpi.Elements, 2, 2, KpiTrend.Flat)]
    [InlineData(WeekKpi.Orders, 3, null, KpiTrend.Better)]
    [InlineData(WeekKpi.LeadTime, 15840, 10, KpiTrend.Worse)]
    [InlineData(WeekKpi.LeadTime, -15840, -10, KpiTrend.Better)]
    [InlineData(WeekKpi.WaitTime, -100, -1, KpiTrend.Flat)]
    [InlineData(WeekKpi.OnTime, -12.8, -13, KpiTrend.Worse)]
    [InlineData(WeekKpi.OnTime, 0.5, 1, KpiTrend.Flat)]
    [InlineData(WeekKpi.Rework, -2, -29, KpiTrend.Better)]
    [InlineData(WeekKpi.Rework, 1, null, KpiTrend.Worse)]
    [InlineData(WeekKpi.Rework, 0, 0, KpiTrend.Flat)]
    public void Judges_a_change_by_whether_it_is_good(WeekKpi kpi, double delta, int? percent, KpiTrend trend) =>
        Assert.Equal(trend, WeekKpis.Trend(kpi, new KpiChange(ChangeBasis.FullWeek, 100, delta, percent)));

    [Fact]
    public void No_change_no_trend_no_arrow()
    {
        Assert.Equal(KpiTrend.None, WeekKpis.Trend(WeekKpi.Elements, null));
        Assert.Equal("", WeekKpis.Arrow(null, KpiTrend.None));
        Assert.Equal("", WeekKpis.ChangeText(WeekKpi.Elements, null));
    }

    [Fact]
    public void Texts()
    {
        var k = WeekKpis.Parse(Full)!;
        var v = k.ThisWeek.Values;
        Assert.Equal(["106", "25", "84 %", "47 t", "5", "38 t"], WeekKpis.All.Select(x => WeekKpis.ValueText(x, v)));
        Assert.Equal("1.234", WeekKpis.Count(1234));
        Assert.Equal("4,5 t", WeekKpis.Hours(16200));
        Assert.Equal("35 min", WeekKpis.Hours(2100));
        string Change(WeekKpi x) => WeekKpis.ChangeText(x, k.ThisWeek.Change(x));
        Assert.Equal(["+39 %", "±0 %", "−13 pt", "+10 %", "−2", "+46 %"], WeekKpis.All.Select(Change));
        Assert.Equal("+3", WeekKpis.ChangeText(WeekKpi.Orders, new KpiChange(ChangeBasis.SamePoint, 0, 3, null)));
        Assert.Equal("▲", WeekKpis.Arrow(k.ThisWeek.Change(WeekKpi.LeadTime), KpiTrend.Worse));
        Assert.Equal("▼", WeekKpis.Arrow(k.ThisWeek.Change(WeekKpi.Rework), KpiTrend.Better));
        Assert.Equal("▶", WeekKpis.Arrow(k.ThisWeek.Change(WeekKpi.Orders), KpiTrend.Flat));
        Assert.Equal("uge 50", WeekKpis.WeekText(k.LastWeek));
        Assert.Equal("uge 51, indtil nu", WeekKpis.WeekText(k.ThisWeek));
        Assert.Equal("Ingen sammenligning", WeekKpis.BasisText(k.LastWeek));
        Assert.Equal("mod uge 50 · antal til samme tid", WeekKpis.BasisText(k.ThisWeek));
    }

    [Fact]
    public void Sample_is_a_whole_answer_and_steady()
    {
        var now = new DateTimeOffset(2026, 12, 17, 10, 42, 0, TimeSpan.FromHours(1));
        var s = WeekKpis.Sample(now);
        Assert.Equal((50, 51), (s.LastWeek.Week, s.ThisWeek.Week));
        Assert.NotNull(s.ThisWeek.Values);
        Assert.All(WeekKpis.All, kpi => Assert.NotNull(s.ThisWeek.Change(kpi)));
        Assert.Equal(s.ThisWeek.Values, WeekKpis.Sample(now).ThisWeek.Values);
    }
}
