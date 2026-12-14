using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Tests;

public class StationNamesTests
{
    static readonly Guid Ten = Guid.Parse("201f8152-cbd1-4a3b-c9ac-08df3f1a322f");
    static readonly Guid Packing = Guid.Parse("a7531d35-24be-4336-f511-08df3f1a4723");
    static readonly Guid Gone = Guid.Parse("6956a285-3c97-4daa-c9ad-08df3f1a322f");

    static readonly StationSetup[] Stations =
    [
        new(1, "Station 10", StationKind.Assembly, Ten),
        new(2, "Station 20", StationKind.Assembly),
        new(3, "Pakning", StationKind.Packing, Packing),
        new(4, "Station 40", StationKind.Assembly, Gone),
    ];

    [Fact]
    public void A_station_takes_its_machines_name()
    {
        var renamed = StationNames.Renamed(Stations, [(Ten, " Montage 10 "), (Packing, "Pakning")]);

        Assert.Equal(new Dictionary<int, string> { [1] = "Montage 10" }, renamed);
    }

    [Fact]
    public void Without_a_machine_or_a_name_in_OptiPeople_the_local_name_stays()
    {
        // Station 2 has no machine, station 4's machine is not on the account, station 3's has no name.
        Assert.Empty(StationNames.Renamed(Stations, [(Packing, "  "), (Guid.NewGuid(), "Station 20")]));
    }

    [Fact]
    public void Apply_changes_only_the_names()
    {
        var settings = StationSettings.Default with { Stations = Stations, MarkAfterHours = 6 };

        var applied = StationNames.Apply(settings, new Dictionary<int, string> { [3] = "Pak 1" });

        Assert.Equal("Pak 1", applied.Stations[2].Name);
        Assert.Equal(Stations[2] with { Name = "Pak 1" }, applied.Stations[2]);
        Assert.Equal(Stations.Where(s => s.Number != 3), applied.Stations.Where(s => s.Number != 3));
        Assert.Equal(6, applied.MarkAfterHours);
        Assert.Same(settings, StationNames.Apply(settings, new Dictionary<int, string>()));
    }

    [Fact]
    public void A_station_without_a_machine_learns_it_from_its_newest_scan()
    {
        var now = DateTimeOffset.Now;
        var links = StationNames.Links(
        [
            TestScans.In("058556050103", 2, now.AddMinutes(-10)) with { MachineId = Gone },
            TestScans.In("058556050104", 2, now.AddMinutes(-1)) with { MachineId = Ten },
            TestScans.In("058556050105", 4, now),
        ]);
        // Station 4's newest scan went to no machine: that is what it says.
        Assert.Equal(new Dictionary<int, Guid?> { [2] = Ten, [4] = null }, links);

        // Station 1 is scanned here and has its own machine, so a link for it changes nothing.
        var linked = StationNames.Linked(Stations, new Dictionary<int, Guid?> { [1] = Packing, [2] = Ten }, _ => true).ToList();
        Assert.Equal(Ten, linked[0].MachineId);
        Assert.Equal(Ten, linked[1].MachineId);
        Assert.Equal(new Dictionary<int, string> { [2] = "Montage 10" }, StationNames.Renamed(linked.Skip(1), [(Ten, "Montage 10")]));
    }

    [Fact]
    public void A_station_another_pc_scans_takes_the_machine_its_scans_go_to_over_its_own()
    {
        // A viewer set up with an old machine for station 4 and the packing machine for station 1:
        // the scan PC sends station 1's scans to Ten, so that is the machine it is named after.
        var links = new Dictionary<int, Guid?> { [1] = Ten };

        var linked = StationNames.Linked(Stations, links, _ => false).ToList();

        Assert.Equal(Ten, linked[0].MachineId);
        Assert.Equal(Gone, linked[3].MachineId);
        Assert.Equal(new Dictionary<int, string> { [3] = "Pakning 1" }, StationNames.Renamed(linked, [(Ten, "Station 10"), (Packing, "Pakning 1")]));
    }

    [Fact]
    public void A_station_without_a_machine_name_takes_the_name_the_scanning_pc_gives_it()
    {
        var scanned = new Dictionary<int, string> { [1] = "Gammelt navn", [2] = "Montagebord A", [4] = "Station 40" };

        var renamed = StationNames.Renamed(Stations, [(Ten, "Montage 10")], scanned);

        // Station 1's machine name wins over its scans; station 4's machine is gone, and its scans say what it has.
        Assert.Equal(new Dictionary<int, string> { [1] = "Montage 10", [2] = "Montagebord A" }, renamed);
    }

    [Fact]
    public void The_newest_scan_with_a_name_says_what_a_station_is_called()
    {
        var now = DateTimeOffset.Now;
        var names = StationNames.ScanNames(
        [
            TestScans.In("058556050103", 2, now.AddMinutes(-1)) with { Station = " Montagebord A " },
            TestScans.In("058556050104", 2, now.AddMinutes(-10)) with { Station = "Station 20" },
            TestScans.In("058556050105", 3, now) with { Station = "  " },
        ]);

        Assert.Equal(new Dictionary<int, string> { [2] = "Montagebord A" }, names);
    }

    [Fact]
    public void Only_scans_in_say_a_stations_machine_and_name()
    {
        var now = DateTimeOffset.Now;
        // The scan PC scans station 2 in to Ten as Montagebord A; later another scan PC stops it by hand
        // and pauses it, with its own machine and name for the station.
        List<ScanEvent> scans =
        [
            TestScans.In("058556050103", 2, now.AddMinutes(-10)) with { MachineId = Ten, Station = "Montagebord A" },
            TestScans.Out("058556050103", 2, now.AddMinutes(-5)) with { MachineId = Packing, Station = "Bord 2" },
            TestScans.In("058556050104", 2, now.AddMinutes(-1)) with { MachineId = Packing, Station = "Bord 2", Event = ScanEventKind.Pause },
        ];

        Assert.Equal(new Dictionary<int, Guid?> { [2] = Ten }, StationNames.Links(scans));
        Assert.Equal(new Dictionary<int, string> { [2] = "Montagebord A" }, StationNames.ScanNames(scans));
    }

    [Fact]
    public void A_scan_to_no_machine_takes_the_name_the_scanning_pc_gives_it_over_a_viewers_own_machine()
    {
        var linked = StationNames.Linked(Stations, new Dictionary<int, Guid?> { [1] = null }, _ => false).ToList();

        Assert.Null(linked[0].MachineId);
        Assert.Equal(new Dictionary<int, string> { [1] = "Bord 1" },
            StationNames.Renamed(linked.Take(1), [(Ten, "Montage 10")], new Dictionary<int, string> { [1] = "Bord 1" }));
    }

    [Fact]
    public void Only_a_station_scanned_here_is_set_up_here()
    {
        var scan = StationSettings.Default with { Stations = [.. Stations.Select((s, i) => i == 1 ? s with { ScannerSerial = "usb:1" } : s)] };

        Assert.True(StationNames.SetUpHere(scan, 2));
        Assert.False(StationNames.SetUpHere(scan, 1));
        Assert.False(StationNames.SetUpHere(scan with { Mode = StationMode.Viewer }, 2));
    }

    [Fact]
    public void A_renamed_station_keeps_what_is_in_progress()
    {
        var state = new StationState(new StationConfig(1, "Station 10"));
        Assert.True(Barcode.TryParse("058556050103", out var code));
        state.Scan(code, DateTimeOffset.Now);

        state.Rename("Montage 10");

        Assert.Equal("Montage 10", state.Station.Name);
        Assert.Single(state.Active);
    }
}
