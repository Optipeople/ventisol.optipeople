using System.Net;
using System.Text;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Tests;

public class WeekProgressTests
{
    const string Answer = """
        {
          "year": 2026, "week": 51, "weekStart": "2026-12-14", "weekEnd": "2026-12-18",
          "generatedAt": "2026-12-17T09:42:00Z",
          "totals": { "orders": 3, "elements": 46, "finished": 12, "packedOrders": 1, "carriedOver": 1 },
          "orders": [
            { "orderNo": "58714", "customer": "Jensen", "deliveryDate": "2026-12-07", "elements": 24, "finished": 19, "remaining": 5,
              "percent": 79, "status": "in_progress", "carriedOver": true, "currentStations": [4], "lastScanAt": "2026-12-17T09:30:00Z" },
            { "orderNo": "58721", "customer": null, "deliveryDate": "2026-12-14", "elements": 30, "finished": 0, "remaining": 30,
              "percent": 0, "status": "not_started", "carriedOver": false, "currentStations": [], "lastScanAt": null, "somethingNew": 1 },
            { "orderNo": "58710", "customer": "Lund", "deliveryDate": "2026-12-14", "elements": 10, "finished": 10, "remaining": 0,
              "percent": 100, "status": "packed", "carriedOver": false, "currentStations": [], "lastScanAt": "2026-12-16T13:00:00Z" },
            { "orderNo": "58722", "customer": "Kolding", "deliveryDate": "2026-12-14", "elements": 6, "finished": 2, "remaining": 4,
              "percent": 33, "status": "in_progress", "carriedOver": false, "currentStations": [5, 2], "lastScanAt": "2026-12-17T08:00:00Z" }
          ]
        }
        """;

    static WeekOrder Order(string no, WeekOrderStatus status, bool carried = false, string due = "2026-12-14") =>
        new(no, "", DateOnly.Parse(due), 10, status == WeekOrderStatus.Packed ? 10 : 0, 0, 0, status, carried, [], null);

    [Fact]
    public void Reads_the_portals_answer()
    {
        var w = WeekProgress.Parse(Answer)!;

        Assert.Equal((2026, 51), (w.Year, w.Week));
        Assert.Equal(new DateOnly(2026, 12, 14), w.WeekStart);
        Assert.Equal(new DateOnly(2026, 12, 18), w.WeekEnd);
        Assert.Equal(new WeekTotals(3, 46, 12, 1, 1), w.Totals);
        Assert.Equal(new DateTimeOffset(2026, 12, 17, 9, 42, 0, TimeSpan.Zero), w.GeneratedAt);
        var first = w.Orders[0];
        Assert.Equal("58714", first.OrderNo);
        Assert.Equal((24, 19, 5, 79), (first.Elements, first.Finished, first.Remaining, first.Percent));
        Assert.True(first.CarriedOver);
        Assert.Equal([4], first.CurrentStations);
        Assert.Equal("", w.Orders.Single(o => o.OrderNo == "58721").Customer);
        Assert.Null(w.Orders.Single(o => o.OrderNo == "58721").LastScanAt);
        Assert.Equal([2, 5], w.Orders.Single(o => o.OrderNo == "58722").CurrentStations);
    }

    [Fact]
    public void Sorts_carried_over_then_in_progress_then_not_started_then_packed()
    {
        var w = WeekProgress.Parse(Answer)!;

        Assert.Equal(["58714", "58722", "58721", "58710"], w.Orders.Select(o => o.OrderNo));
    }

    [Fact]
    public void Within_a_group_by_delivery_week_then_order_number_as_a_number()
    {
        var sorted = WeekProgress.Sorted(
        [
            Order("1000", WeekOrderStatus.NotStarted),
            Order("999", WeekOrderStatus.NotStarted),
            Order("5", WeekOrderStatus.NotStarted, due: "2026-12-07"),
            Order("1", WeekOrderStatus.Packed),
            Order("7", WeekOrderStatus.InProgress, carried: true),
            Order("6", WeekOrderStatus.NotStarted, carried: true, due: "2026-11-30"),
            Order("2", WeekOrderStatus.Packed, carried: true),
        ]);

        // A carried-over order that is packed is done: it sinks with the packed ones.
        Assert.Equal(["6", "7", "5", "999", "1000", "1", "2"], sorted.Select(o => o.OrderNo));
    }

    [Fact]
    public void Missing_fields_are_worked_out_and_odd_ones_tolerated()
    {
        var w = WeekProgress.Parse("""
            { "weekStart": "2026-12-14",
              "orders": [
                { "orderNo": 58800, "elements": "8", "finished": 3 },
                { "orderNo": "58801", "elements": 4, "finished": 9, "percent": 57.9, "status": "PACKED", "currentStations": ["3", null, "x"] },
                { "customer": "no number" },
                "not an order",
                { "orderNo": "  " }
              ] }
            """)!;

        Assert.Equal((2026, 51), (w.Year, w.Week));
        Assert.Equal(new DateOnly(2026, 12, 18), w.WeekEnd);
        Assert.Equal(2, w.Orders.Count);
        var a = w.Orders.Single(o => o.OrderNo == "58800");
        Assert.Equal((8, 3, 5, 37, WeekOrderStatus.InProgress), (a.Elements, a.Finished, a.Remaining, a.Percent, a.Status));
        Assert.Null(a.DeliveryDate);
        var b = w.Orders.Single(o => o.OrderNo == "58801");
        Assert.Equal((4, 57, WeekOrderStatus.Packed), (b.Finished, b.Percent, b.Status));
        Assert.Equal([3], b.CurrentStations);
        // No totals given: counted from the orders.
        Assert.Equal(new WeekTotals(2, 12, 7, 1), w.Totals);
    }

    [Theory]
    [InlineData("")]
    [InlineData("<html>login</html>")]
    [InlineData("[]")]
    [InlineData("{\"orders\": []}")]
    public void Not_a_week_is_null(string text) => Assert.Null(WeekProgress.Parse(text));

    [Fact]
    public void An_unknown_status_is_read_from_the_counts()
    {
        var w = WeekProgress.Parse("""{ "year": 2026, "week": 51, "orders": [ { "orderNo": "1", "status": "paused" }, { "orderNo": "2", "status": "paused", "currentStations": [3] } ] }""")!;

        Assert.Equal(WeekOrderStatus.NotStarted, w.Orders.Single(o => o.OrderNo == "1").Status);
        Assert.Equal(WeekOrderStatus.InProgress, w.Orders.Single(o => o.OrderNo == "2").Status);
        Assert.Equal(new DateOnly(2026, 12, 14), w.WeekStart);
    }

    [Fact]
    public void Rows_say_where_each_order_is()
    {
        var w = WeekProgress.Parse(Answer)!;
        var lines = w.Orders.Select(WeekBoard.Line).ToList();

        Assert.Equal(("Fra uge 50", "79 %", "19/24", "St. 4", WeekLineState.InProgress), (lines[0].Tag, lines[0].Percent, lines[0].Figure, lines[0].Status, lines[0].State));
        Assert.Equal(("St. 2, 5", (double)2 / 6), (lines[1].Status, lines[1].Share));
        Assert.Equal(("Ikke startet", 0.0, (string?)null), (lines[2].Status, lines[2].Share, lines[2].Tag));
        Assert.Equal(("Pakket", 1.0, "100 %", WeekLineState.Packed), (lines[3].Status, lines[3].Share, lines[3].Percent, lines[3].State));
    }

    [Fact]
    public void All_elements_done_but_not_packed_is_ready_for_packing()
    {
        var o = new WeekOrder("1", "", null, 5, 5, 0, 100, WeekOrderStatus.InProgress, true, [], null);

        var line = WeekBoard.Line(o);

        Assert.Equal((WeekLineState.Ready, "Klar til pakning", "Overført"), (line.State, line.Status, line.Tag));
    }

    [Fact]
    public void Header_texts()
    {
        Assert.Equal("UGENS PRODUKTION · UGE 51", WeekBoard.Title(51));
        Assert.Equal("14.–18. december", WeekBoard.Range(new(2026, 12, 14), new(2026, 12, 18)));
        Assert.Equal("28. december – 1. januar", WeekBoard.Range(new(2026, 12, 28), new(2027, 1, 1)));
        var t = new WeekTotals(23, 540, 312, 8);
        Assert.Equal(57, WeekBoard.Percent(t));
        Assert.Equal("312 af 540 elementer", WeekBoard.Elements(t));
        Assert.Equal("8 af 23 ordrer færdige", WeekBoard.Orders(t));
        Assert.Equal("0 af 1 ordre færdig", WeekBoard.Orders(new WeekTotals(1, 3, 0, 0)));
        Assert.Equal(99, WeekBoard.Percent(new WeekTotals(1, 1000, 999, 0)));
        Assert.Equal("St. 1, 2, 3 +2", WeekBoard.Stations([1, 2, 3, 4, 5]));
        Assert.Equal("+ 3 overført fra tidligere uger", WeekBoard.Carried(new WeekTotals(23, 540, 312, 8, 3)));
        Assert.Null(WeekBoard.Carried(t));
    }

    [Fact]
    public void Without_totals_the_carried_over_are_counted_apart()
    {
        var w = WeekProgress.Parse("""
            { "year": 2026, "week": 51, "orders": [
                { "orderNo": "1", "elements": 10, "finished": 5, "status": "in_progress", "carriedOver": true },
                { "orderNo": "2", "elements": 8, "finished": 8, "status": "packed", "carriedOver": true },
                { "orderNo": "3", "elements": 4, "finished": 1, "status": "in_progress", "carriedOver": false } ] }
            """)!;

        // Packed in the week counts as the week's own, even if it was due earlier.
        Assert.Equal(new WeekTotals(2, 12, 9, 1, 1), w.Totals);
        Assert.Equal(3, w.Orders.Count);
    }

    [Fact]
    public void Totals_without_carried_over_from_an_older_portal_read_as_none()
    {
        var w = WeekProgress.Parse(Answer.Replace(", \"carriedOver\": 1 }", " }"))!;

        Assert.Equal(new WeekTotals(3, 46, 12, 1, 0), w.Totals);
        Assert.Null(WeekBoard.Carried(w.Totals));
    }

    [Fact]
    public void Behind_the_even_pace_of_the_week()
    {
        var monday = new DateOnly(2026, 12, 14);
        var t = new WeekTotals(10, 100, 30, 0);

        Assert.Equal(0.5, WeekBoard.Elapsed(new DateTime(2026, 12, 16, 12, 0, 0), monday), 3);
        Assert.Equal(1, WeekBoard.Elapsed(new DateTime(2026, 12, 20), monday));
        Assert.Equal(0, WeekBoard.Elapsed(new DateTime(2026, 12, 13), monday));
        Assert.True(WeekBoard.Behind(t, new DateTime(2026, 12, 16, 12, 0, 0), monday));
        Assert.False(WeekBoard.Behind(t, new DateTime(2026, 12, 15, 12, 0, 0), monday));
    }

    // A sorted week: 2 carried over, 3 in progress, 6 not started, 8 packed.
    static IReadOnlyList<WeekOrder> Crowded(int carried = 2, int going = 3, int waiting = 6, int packed = 8)
    {
        var n = 100;
        IEnumerable<WeekOrder> Make(int count, WeekOrderStatus status, bool carry = false) =>
            Enumerable.Range(0, count).Select(_ => Order((n++).ToString(), status, carry, carry ? "2026-12-07" : "2026-12-14")).ToList();
        return WeekProgress.Sorted([.. Make(carried, WeekOrderStatus.InProgress, true), .. Make(going, WeekOrderStatus.InProgress),
            .. Make(waiting, WeekOrderStatus.NotStarted), .. Make(packed, WeekOrderStatus.Packed)]);
    }

    [Fact]
    public void Everything_fits_at_normal_size()
    {
        // 11 open rows and the packed line, 12 rows of 64 = 768.
        var fit = WeekBoard.Fit(Crowded(), space: 800, row: 64, minRow: 38);

        Assert.Equal(11, fit.Shown.Count);
        Assert.Null(fit.Rest);
        Assert.Equal("✓ 8 ordrer pakket", fit.Packed);
        Assert.Equal(1, fit.Scale);
        Assert.Equal(12, fit.Rows);
    }

    [Fact]
    public void Rows_shrink_to_fit_before_anything_is_cut()
    {
        var fit = WeekBoard.Fit(Crowded(), space: 600, row: 64, minRow: 38);

        Assert.Equal(11, fit.Shown.Count);
        Assert.Null(fit.Rest);
        Assert.Equal(50, fit.Scale * 64, 6);
        Assert.True(fit.Rows * 64 * fit.Scale <= 600);
    }

    [Fact]
    public void What_does_not_fit_at_the_least_size_is_cut_from_the_end_into_one_line()
    {
        // Room for 8 rows of 38: 6 orders, the cut line and the packed line.
        var fit = WeekBoard.Fit(Crowded(), space: 310, row: 64, minRow: 38);

        Assert.Equal(["100", "101", "102", "103", "104", "105"], fit.Shown.Select(o => o.OrderNo));
        Assert.Equal("+ 5 ikke startet", fit.Rest);
        Assert.Equal("✓ 8 ordrer pakket", fit.Packed);
        Assert.Equal(8, fit.Rows);
        Assert.Equal(310.0 / 8 / 64, fit.Scale, 6);
    }

    [Fact]
    public void The_cut_reaches_into_in_progress_and_says_so_the_carried_over_stay()
    {
        // Room for 5 rows: the 2 carried over, 1 in progress, the cut line and the packed line.
        var fit = WeekBoard.Fit(Crowded(), space: 5 * 38 + 10, row: 64, minRow: 38);

        Assert.Equal(["100", "101", "102"], fit.Shown.Select(o => o.OrderNo));
        Assert.All(fit.Shown.Take(2), o => Assert.True(o.CarriedOver));
        Assert.Equal("+ 2 i gang, 6 ikke startet", fit.Rest);
        Assert.Equal(5, fit.Rows);

        var tight = WeekBoard.Fit(Crowded(), space: 3 * 38, row: 64, minRow: 38);
        Assert.Equal(["100"], tight.Shown.Select(o => o.OrderNo));
        Assert.Equal("+ 1 overført, 3 i gang, 6 ikke startet", tight.Rest);
    }

    [Fact]
    public void No_packed_orders_no_packed_line()
    {
        var fit = WeekBoard.Fit(Crowded(packed: 0), space: 4 * 38, row: 64, minRow: 38);

        Assert.Null(fit.Packed);
        Assert.Equal(["100", "101", "102"], fit.Shown.Select(o => o.OrderNo));
        Assert.Equal("+ 2 i gang, 6 ikke startet", fit.Rest);
        Assert.Equal(4, fit.Rows);
    }

    [Fact]
    public void All_packed_is_one_line()
    {
        var fit = WeekBoard.Fit(Crowded(0, 0, 0, 30), space: 300, row: 64, minRow: 38);

        Assert.Empty(fit.Shown);
        Assert.Null(fit.Rest);
        Assert.Equal("✓ 30 ordrer pakket", fit.Packed);
        Assert.Equal((1, 1.0), (fit.Rows, fit.Scale));
        Assert.Equal("✓ 1 ordre pakket", WeekBoard.Fit(Crowded(0, 0, 0, 1), 300, 64, 38).Packed);
    }

    [Fact]
    public void Before_the_tile_is_measured_everything_shows()
    {
        var fit = WeekBoard.Fit(Crowded(), double.PositiveInfinity, 64, 38);

        Assert.Equal((11, (string?)null, 1.0), (fit.Shown.Count, fit.Rest, fit.Scale));
        Assert.Empty(WeekBoard.Fit([], 300, 64, 38).Shown);
        Assert.Null(WeekBoard.Fit([], 300, 64, 38).Packed);
    }

    [Fact]
    public void Iso_week_and_query()
    {
        Assert.Equal((2026, 53), WeekProgress.IsoWeek(new DateTime(2027, 1, 1)));
        Assert.Equal("2026-05", WeekProgress.Query(2026, 5));
    }

    // ----- PortalClient

    const string Portal = "https://portal.test";

    static FakeOptiCloud Api(Func<int, HttpResponseMessage> portal)
    {
        var calls = 0;
        return new FakeOptiCloud
        {
            Override = (_, path, _) => path.StartsWith("api/station/") ? portal(++calls) : null,
        };
    }

    static HttpResponseMessage Text(string text, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status) { Content = new StringContent(text, Encoding.UTF8, "application/json") };

    [Fact(Timeout = 10000)]
    public async Task Reads_the_week_from_the_portal_with_the_token()
    {
        var api = Api(_ => Text(Answer));
        using var client = api.Client();

        var r = await PortalClient.WeekProgressAsync(client, Portal + "/", 2026, 51);

        Assert.Null(r.Error);
        Assert.Equal(51, r.Data!.Week);
        var call = api.Snapshot().Last();
        Assert.Equal("api/station/week-progress?uge=2026-51", call.Path);
        Assert.Equal("Bearer token-1", call.Auth);
    }

    [Fact(Timeout = 10000)]
    public async Task A_401_renews_the_token_once_and_tries_again()
    {
        var api = Api(n => n == 1 ? new HttpResponseMessage(HttpStatusCode.Unauthorized) : Text(Answer));
        using var client = api.Client();

        var r = await PortalClient.WeekProgressAsync(client, Portal, 2026, 51);

        Assert.Null(r.Error);
        Assert.Equal(1, api.LoginCount("refresh_token"));
        Assert.Equal(2, api.Count("api/station/"));
    }

    [Theory(Timeout = 10000)]
    [InlineData(HttpStatusCode.Unauthorized, PortalError.Unauthorized)]
    [InlineData(HttpStatusCode.ServiceUnavailable, PortalError.Unavailable)]
    [InlineData(HttpStatusCode.BadRequest, PortalError.Rejected)]
    public async Task A_failure_is_named(HttpStatusCode status, PortalError error)
    {
        var api = Api(_ => Text("""{"error":"auth_unavailable"}""", status));
        using var client = api.Client();

        var r = await PortalClient.WeekProgressAsync(client, Portal, 2026, 51);

        Assert.Equal(error, r.Error);
        Assert.Null(r.Data);
    }

    [Fact(Timeout = 10000)]
    public async Task No_network_no_connection_no_portal()
    {
        var api = new FakeOptiCloud();
        using var client = api.Client();
        api.Down = true;

        Assert.Equal(PortalError.Unavailable, (await PortalClient.WeekProgressAsync(client, Portal, 2026, 51)).Error);
        Assert.Equal(PortalError.NotConnected, (await PortalClient.WeekProgressAsync(null, Portal, 2026, 51)).Error);
        Assert.Equal(PortalError.NoPortal, (await PortalClient.WeekProgressAsync(client, "", 2026, 51)).Error);
        Assert.Equal(PortalError.NoPortal, (await PortalClient.WeekProgressAsync(client, "http://portal.test", 2026, 51)).Error);
    }

    [Fact(Timeout = 10000)]
    public async Task An_answer_that_is_not_a_week_is_a_bad_answer()
    {
        var api = Api(_ => Text("<html>Log ind</html>"));
        using var client = api.Client();

        Assert.Equal(PortalError.BadAnswer, (await PortalClient.WeekProgressAsync(client, Portal, 2026, 51)).Error);
    }

    // ----- Settings

    [Fact]
    public void The_portal_address_is_kept_and_defaults_when_missing()
    {
        var s = StationSettings.Default with { PortalBaseUrl = " https://portal.example.dk/ " };

        var back = StationSettingsJson.Deserialize(StationSettingsJson.Serialize(StationSettingsJson.Normalize(s)))!;

        Assert.Equal("https://portal.example.dk", back.PortalBaseUrl);
        var old = StationSettingsJson.Deserialize("""{ "version": 1, "mode": "Scan", "stations": [] }""")!;
        Assert.Equal(StationSettings.DefaultPortalBaseUrl, old.PortalBaseUrl);
        Assert.Contains("Portal-adressen skal begynde med https://", SetupRules.Problems(StationSettings.Default with { PortalBaseUrl = "http://portal.test" }));
    }
}
