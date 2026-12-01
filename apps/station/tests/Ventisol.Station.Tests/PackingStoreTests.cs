using Ventisol.Station.Core;
using Ventisol.Station.Core.Packing;
using static Ventisol.Station.Tests.TestScans;

namespace Ventisol.Station.Tests;

public class PackingStoreTests
{
    static readonly DateTimeOffset T0 = new(2026, 11, 25, 10, 0, 0, TimeSpan.FromHours(1));
    static readonly StationConfig Pack = StationConfig.Defaults[6] with { WorkMode = StationWorkMode.Pakning };

    [Fact]
    public void Open_orders_their_ticks_and_the_active_order_come_back()
    {
        var p = new PackingStation();
        p.SetList(PackingDocs.List58830());
        p.Scan(Pack, Code("058830010101"), T0);
        p.Scan(Pack, Code("058830020101"), T0.AddMinutes(1));
        p.Apply([In("058830020101", 3, T0.AddMinutes(5))]);
        p.Scan(Pack, Code("058831010101"), T0.AddMinutes(10));
        var id = p.Find(58830)!.Tick(Code("058830010101"))!.ScanId;

        var json = PackingStore.Serialize([(7, p)]);
        var back = new PackingStation();
        Assert.True(PackingStore.Load(json, new Dictionary<int, PackingStation> { [7] = back }));

        Assert.Equal(58831, back.ActiveOrder);
        var c = back.Find(58830)!;
        Assert.Null(c.List);
        Assert.Equal((T0, id), (c.Tick(Code("058830010101"))!.At, c.Tick(Code("058830010101"))!.ScanId));
        Assert.Equal("Station 30", c.Tick(Code("058830020101"))!.ReturnedTo);
        Assert.Equal([58830], back.OpenOrders(T0.AddMinutes(11)).Select(x => x.Order));
        Assert.Equal(58831, back.NeedList().First());
    }

    [Fact]
    public void A_complete_order_that_is_not_active_is_dropped()
    {
        var p = new PackingStation();
        p.SetList(PackingDocs.List58830());
        foreach (var b in PackingDocs.List58830().ExpectedPieces()) p.Scan(Pack, b, T0);
        p.Scan(Pack, Code("058831010101"), T0.AddMinutes(1));

        var back = new PackingStation();
        PackingStore.Load(PackingStore.Serialize([(7, p)]), new Dictionary<int, PackingStation> { [7] = back });

        Assert.Null(back.Find(58830));
        Assert.Equal(58831, back.ActiveOrder);
    }

    [Theory]
    [InlineData("{ not json")]
    [InlineData("[1, 2]")]
    [InlineData("{ \"version\": 1 }")]
    public void A_broken_file_starts_empty_and_is_logged(string text)
    {
        var p = new PackingStation();
        var log = new List<string>();

        Assert.False(PackingStore.Load(text, new Dictionary<int, PackingStation> { [7] = p }, log.Add));

        Assert.Null(p.ActiveOrder);
        Assert.Empty(p.Checklists);
        Assert.Single(log);
    }

    [Fact]
    public void No_file_is_no_store_and_no_log()
    {
        var log = new List<string>();
        Assert.False(PackingStore.Load(null, new Dictionary<int, PackingStation>(), log.Add));
        Assert.False(PackingStore.Load("  ", new Dictionary<int, PackingStation>(), log.Add));
        Assert.Empty(log);
    }

    [Fact]
    public void A_tick_that_cannot_be_read_is_skipped_and_a_station_not_set_up_is_ignored()
    {
        const string json = """
            { "version": 1, "stations": [
              { "number": 7, "active": 58830, "orders": [ { "order": 58830, "ticks": [
                { "barcode": "058830010101", "at": "2026-11-25T10:00:00+01:00" },
                { "barcode": "abc", "at": "2026-11-25T10:01:00+01:00" },
                { "barcode": "058831010101", "at": "2026-11-25T10:02:00+01:00" } ] } ] },
              { "number": 3, "active": 1, "orders": [] } ] }
            """;
        var p = new PackingStation();

        Assert.True(PackingStore.Load(json, new Dictionary<int, PackingStation> { [7] = p }));

        Assert.Equal(1, p.Active!.CheckedOut);
    }

    // "Luk ordre": the order is set aside, none is active, and that survives a restart; a scan clears it.
    [Fact]
    public void An_order_closed_by_hand_stays_closed_and_open_until_a_scan()
    {
        var p = new PackingStation();
        p.SetList(PackingDocs.List58830());
        p.Scan(Pack, Code("058830010101"), T0);

        Assert.Equal(58830, p.Close());
        Assert.True(p.Closed);
        Assert.Null(p.ActiveOrder);
        Assert.Equal([58830], p.OpenOrders(T0.AddMinutes(1)).Select(c => c.Order));

        var back = new PackingStation();
        PackingStore.Load(PackingStore.Serialize([(7, p)]), new Dictionary<int, PackingStation> { [7] = back });
        Assert.True(back.Closed);
        Assert.Null(back.ActiveOrder);
        Assert.NotNull(back.Find(58830));

        back.Scan(Pack, Code("058830020101"), T0.AddMinutes(2));
        Assert.False(back.Closed);
        Assert.Equal(58830, back.ActiveOrder);
    }

    // "Tjek resten ud": the expected pieces not checked out; checking them all out completes the order.
    [Fact]
    public void Remaining_is_what_completes_the_order()
    {
        var p = new PackingStation();
        p.SetList(PackingDocs.List58830());
        p.Scan(Pack, Code("058830010101"), T0);
        var c = p.Find(58830)!;
        var rest = c.Remaining();

        Assert.Equal(c.Missing, rest.Count);
        Assert.DoesNotContain(rest, b => b.Raw == "058830010101");
        foreach (var b in rest) p.Scan(Pack, b, T0.AddMinutes(1));
        Assert.True(c.IsComplete);
        Assert.Empty(c.Remaining());
    }
}
