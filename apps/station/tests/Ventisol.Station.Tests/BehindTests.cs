using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Tests;

// The portal's "Bagud" answer as the widget reads it, and the widget's texts.
public class BehindTests
{
    const string Full = """
        {
          "generatedAt": "2026-12-17T10:30:00.000Z", "reliableFrom": "2026-12-03T00:00:00.000Z", "capacityEstimated": true,
          "lastWeek": { "year": 2026, "week": 50, "weekStart": "2026-12-07", "weekEnd": "2026-12-13", "reliable": true,
                        "capacityElements": 88.4, "finishedElements": 158, "plannedElements": 216, "plannedOrders": 39,
                        "missedOrders": 10, "behind": true },
          "thisWeek": { "year": 2026, "week": 51, "weekStart": "2026-12-14", "weekEnd": "2026-12-20", "reliable": true,
                        "capacityElements": 88.4, "remainingCapacityElements": 35.4, "loadElements": 158, "finishedElements": 128,
                        "overCapacity": true, "late": 6, "atRisk": 1, "carriedOver": 3 },
          "orders": [
            { "orderNo": "24310", "customer": "Hansen Byg", "state": "late", "deliveryYear": 2026, "deliveryWeek": 49,
              "dueAt": "2026-12-06T23:00:00.000Z", "daysLate": 11, "forecastReadyAt": null, "elements": 5, "remaining": 2,
              "percent": 60, "station": "Station 30", "carriedOver": true },
            { "orderNo": 24581, "customer": "Jensen", "state": "at_risk", "deliveryWeek": 51, "elements": 12, "remaining": 9,
              "percent": 25, "station": null, "carriedOver": false },
            { "orderNo": "", "state": "late" },
            { "orderNo": "1", "state": "whatever" }
          ],
          "ordersTotal": 9, "leftOutUnreliable": 83, "extra": { "ignored": true }
        }
        """;

    [Fact]
    public void Parses_the_full_answer()
    {
        var b = Behind.Parse(Full)!;
        Assert.True(b.CapacityEstimated);
        Assert.Equal((50, new DateOnly(2026, 12, 7), 216, 158, 39, 10, true), (b.LastWeek.Week, b.LastWeek.WeekStart, b.LastWeek.Planned, b.LastWeek.Finished, b.LastWeek.PlannedOrders, b.LastWeek.MissedOrders, b.LastWeek.Behind));
        Assert.Equal(88.4, b.LastWeek.Capacity);
        Assert.Equal((51, 158, 35.4, true, 6, 1, 3), (b.ThisWeek.Week, b.ThisWeek.Load, b.ThisWeek.RemainingCapacity!.Value, b.ThisWeek.OverCapacity, b.ThisWeek.Late, b.ThisWeek.AtRisk, b.ThisWeek.CarriedOver));
        Assert.Equal(["24310", "24581"], b.Orders.Select(o => o.OrderNo));
        Assert.Equal(new BehindOrder("24310", "Hansen Byg", BehindState.Late, 49, 11, 5, 2, 60, "Station 30", true), b.Orders[0]);
        Assert.Equal(BehindState.AtRisk, b.Orders[1].State);
        Assert.Null(b.Orders[1].Station);
        Assert.Equal(9, b.OrdersTotal);
        Assert.False(b.IsCalm);
        Assert.Equal("83 ældre ordrer ikke med", b.NoteText());
    }

    [Fact]
    public void Works_out_what_a_bare_answer_leaves_out()
    {
        var b = Behind.Parse("""
            { "lastWeek": { "weekStart": "2026-12-07", "plannedElements": 10, "finishedElements": 12 },
              "thisWeek": { "year": 2026, "week": 51, "loadElements": "20", "remainingCapacityElements": 15.5 } }
            """)!;
        Assert.Equal((2026, 50, new DateOnly(2026, 12, 13)), (b.LastWeek.Year, b.LastWeek.Week, b.LastWeek.WeekEnd));
        Assert.False(b.LastWeek.Behind);
        Assert.Null(b.LastWeek.Capacity);
        Assert.Equal(new DateOnly(2026, 12, 14), b.ThisWeek.WeekStart);
        Assert.True(b.ThisWeek.OverCapacity);
        Assert.Empty(b.Orders);
        Assert.Equal((0, 0, 0), (b.ThisWeek.Late, b.ThisWeek.AtRisk, b.ThisWeek.CarriedOver));
        Assert.Equal("", b.NoteText());
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("not json")]
    [InlineData("[]")]
    [InlineData("""{ "thisWeek": { "year": 2026, "week": 51 } }""")]
    [InlineData("""{ "lastWeek": {}, "thisWeek": { "year": 2026, "week": 51 } }""")]
    public void Refuses_what_is_not_such_an_answer(string? json) => Assert.Null(Behind.Parse(json));

    [Fact]
    public void Is_calm_with_nothing_behind()
    {
        var b = Behind.Parse("""
            { "lastWeek": { "year": 2026, "week": 50 },
              "thisWeek": { "year": 2026, "week": 51, "loadElements": 10, "remainingCapacityElements": 40, "late": 0, "atRisk": 0, "carriedOver": 0 },
              "orders": [], "ordersTotal": 0 }
            """)!;
        Assert.True(b.IsCalm);
    }

    [Fact]
    public void Writes_the_texts()
    {
        Assert.Equal("SIDSTE UGE (UGE 50)", Behind.LastTitle(50));
        Assert.Equal("DENNE UGE (UGE 51, INDTIL NU)", Behind.ThisTitle(51));
        Assert.Equal("≈ 88", Behind.CapacityText(88.4, true));
        Assert.Equal("1.235", Behind.CapacityText(1234.6, false));
        Assert.Equal("–", Behind.CapacityText(null, true));
        var b = Behind.Parse(Full)!;
        Assert.Equal("158 af 216 elem. færdige", Behind.FinishedText(b.LastWeek));
        Assert.Equal("af 39 ordrer ikke nået", Behind.MissedText(b.LastWeek));
        Assert.Equal("158 elem. tilbage", Behind.LoadText(b.ThisWeek));
        Assert.Equal("kapacitet ≈ 35 resten af ugen", Behind.RemainingCapacityText(b.ThisWeek, true));
        Assert.Equal(new BehindLine("24310", "Hansen Byg", "uge 49", "11 dage", "60 % · 2 tilbage", "Station 30", BehindState.Late), Behind.Line(b.Orders[0]));
        Assert.Equal("Risiko", Behind.Lateness(b.Orders[1]));
        Assert.Equal("1 dag", Behind.Lateness(b.Orders[0] with { DaysLate = 1 }));
        Assert.Equal("Overført", Behind.Lateness(b.Orders[0] with { State = BehindState.CarriedOver }));
        Assert.Equal("+ 7 mere", Behind.MoreText(7));
    }

    [Fact]
    public void Gives_a_sample_with_something_of_each()
    {
        var now = new DateTimeOffset(2026, 12, 17, 10, 30, 0, TimeSpan.FromHours(1));
        var s = Behind.Sample(now);
        Assert.Equal((50, 51), (s.LastWeek.Week, s.ThisWeek.Week));
        Assert.Contains(s.Orders, o => o.State == BehindState.Late);
        Assert.Contains(s.Orders, o => o.State == BehindState.AtRisk);
        Assert.False(s.IsCalm);
        Assert.Equal(s, Behind.Sample(now) with { Orders = s.Orders });
    }
}
