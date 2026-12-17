using Ventisol.Station.Core;

namespace Ventisol.Station.Tests;

// The portal's "Fastlåste ordrer" list as the widget reads it (provisional contract).
public class StuckOrdersTests
{
    static readonly DateTimeOffset Now = new(2026, 12, 17, 10, 0, 0, TimeSpan.Zero);

    [Fact]
    public void Parses_and_sorts_longest_first()
    {
        var list = StuckOrders.Parse("""
            [
              { "orderNo": 5855, "customer": null, "caseName": null, "stationNo": 3, "stationName": "Pres", "kind": "machine",
                "state": "machine", "since": "2026-12-16T08:00:00Z", "arrivedAt": "2026-12-16T07:30:00Z", "hoursStuck": 26, "elements": null },
              { "orderNo": 5856, "customer": "Hansen", "caseName": "Skole", "stationNo": 7, "stationName": "Lager", "kind": "buffer",
                "state": "waiting", "since": "2026-12-14T06:00:00Z", "arrivedAt": "2026-12-14T06:00:00Z", "hoursStuck": 76, "elements": 3 },
              { "orderNo": "", "stationNo": 1, "since": "2026-12-14T06:00:00Z" },
              { "orderNo": 5857, "stationNo": null, "stationName": "", "kind": "packing", "hoursStuck": 30 }
            ]
            """, Now);

        Assert.Equal(["5856", "5857", "5855"], list.Select(o => o.OrderNo));
        Assert.Equal(StuckPlace.Buffer, list[0].Kind);
        Assert.True(list[0].AtMachine);
        Assert.Equal(("Hansen", "Skole", "waiting", 3), (list[0].Customer, list[0].CaseName, list[0].State, list[0].Elements));
        Assert.Equal(StuckPlace.Packing, list[1].Kind);
        Assert.False(list[1].AtMachine);
        Assert.Equal("Ukendt station", list[1].StationName);
        Assert.Null(list[1].Since);
        Assert.Null(list[2].Elements);
        Assert.Equal("", StuckOrders.ElementsText(list[2].Elements));
        Assert.Equal("3 elem.", StuckOrders.ElementsText(list[0].Elements));
    }

    [Fact]
    public void Age_counts_from_since_between_polls()
    {
        var o = new StuckOrder("1", null, null, 1, "A", StuckPlace.Assembly, "in_progress", Now.AddHours(-25), null, 24, null);
        Assert.Equal(TimeSpan.FromHours(25), o.Age(Now));
        Assert.Equal(TimeSpan.FromHours(30), (o with { Since = null, HoursStuck = 30 }).Age(Now));
    }

    [Theory]
    [InlineData(26.5, "26 t")]
    [InlineData(47.9, "47 t")]
    [InlineData(48, "2 d")]
    [InlineData(76, "3 d 4 t")]
    public void Duration_reads_as_hours_then_days(double hours, string text) =>
        Assert.Equal(text, StuckOrders.Duration(TimeSpan.FromHours(hours)));

    [Fact]
    public void A_hold_is_tagged_and_marked_forgotten_after_a_week()
    {
        var list = StuckOrders.Parse("""
            [
              { "orderNo": 58935, "stationNo": 7, "stationName": "Station 70", "kind": "packing", "state": "hold",
                "since": "2026-12-02T10:00:00Z", "hoursStuck": 360, "elements": 1 },
              { "orderNo": 59034, "stationNo": 7, "stationName": "Station 70", "kind": "packing", "state": "HOLD",
                "since": "2026-12-14T08:00:00Z", "hoursStuck": 74, "elements": 1 },
              { "orderNo": 58702, "stationNo": 4, "stationName": "Montage 2", "kind": "assembly", "state": "paused",
                "since": "2026-12-01T08:00:00Z", "hoursStuck": 386, "elements": 6 }
            ]
            """, Now);
        var (held, fresh, paused) = (list.Single(o => o.OrderNo == "58935"), list.Single(o => o.OrderNo == "59034"), list.Single(o => o.OrderNo == "58702"));

        Assert.True(held.OnHold);
        Assert.True(held.Forgotten(Now));
        Assert.Equal("På hold · glemt?", StuckOrders.HoldText(held, Now));
        Assert.True(fresh.OnHold);
        Assert.False(fresh.Forgotten(Now));
        Assert.Equal("På hold", StuckOrders.HoldText(fresh, Now));
        // A pause is not a hold, however old.
        Assert.False(paused.OnHold);
        Assert.False(paused.Forgotten(Now));
        Assert.Equal("", StuckOrders.HoldText(paused, Now));
    }

    [Fact]
    public void A_hold_turns_forgotten_at_seven_days()
    {
        var o = new StuckOrder("1", null, null, 7, "Station 70", StuckPlace.Packing, "hold", Now.AddDays(-7).AddMinutes(1), null, 0, 1);
        Assert.False(o.Forgotten(Now));
        Assert.True(o.Forgotten(Now.AddMinutes(1)));
    }
}
