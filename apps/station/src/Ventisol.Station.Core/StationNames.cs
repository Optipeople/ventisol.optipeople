using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Core;

// A station's name only ever comes from OptiPeople: the name of the machine the station is linked to,
// so every screen calls it the same. This PC keeps a copy of it (StationSetup.Name), shown after a
// restart and while OptiPeople can't be read. Nothing else names a station: not a name typed on a PC,
// not the name on a scan row, not a made-up "Station 3". A station with no name shows none, or only its
// number where a screen must tell it (StationConfig.Label).
public static class StationNames
{
    // The stations whose name should be something else, by number, with that name, from the machines
    // just read from OptiPeople: the name of the station's machine, "" when its machine has no name or is
    // gone. A station with no machine gets "" when decided says that is known (a scan said it goes to no
    // machine); while nothing is known it keeps the name it has, so a PC that has not read its scans yet
    // does not wipe its saved names.
    public static IReadOnlyDictionary<int, string> Renamed(IEnumerable<StationSetup> stations, IEnumerable<(Guid Id, string Name)> machines,
        Func<int, bool>? decided = null)
    {
        var names = new Dictionary<Guid, string>();
        foreach (var (id, name) in machines) names[id] = string.IsNullOrWhiteSpace(name) ? "" : name.Trim();

        var renamed = new Dictionary<int, string>();
        foreach (var s in stations)
        {
            var name = s.MachineId is { } id ? names.GetValueOrDefault(id, "")
                : decided?.Invoke(s.Number) == true ? ""
                : null;
            if (name is not null && name != s.Name) renamed[s.Number] = name;
        }
        return renamed;
    }

    // Which machine each station scans to, by station number, from the scans: the newest scan decides,
    // null when it went to no machine (the scan PC has none set up for it now). A viewer is often set
    // up without machines; the scan PC's scans say what they are.
    public static Dictionary<int, Guid?> Links(IEnumerable<ScanEvent> scans)
    {
        var links = new Dictionary<int, Guid?>();
        foreach (var e in Scanned(scans)) links[e.StationNo] = e.MachineId;
        return links;
    }

    // Only scans in, oldest first: those come from the PC whose scanner the station has. A stop, pause
    // or check-out by hand can be made on another scan PC, with that PC's machine for the station, and
    // would otherwise flip the machine (and so the name) between the two.
    static IEnumerable<ScanEvent> Scanned(IEnumerable<ScanEvent> scans) =>
        scans.Where(e => e.Direction == ScanDirection.In && e.Event == ScanEventKind.Scan).OrderBy(e => e.At);

    // Whether this PC's own setup says what a station is: it scans the station here (ShiftSchedules.ScansHere).
    // Every other station, all of a viewer's, follows the PC whose scanner it has: that PC's machine.
    public static bool SetUpHere(StationSettings settings, int station) => ShiftSchedules.ScansHere(settings, station);

    // The stations with the machine they are named after. A station set up here keeps its own machine,
    // and takes the one from its scans only when it has none. Any other station takes the machine its
    // scans go to (none, when they go to none), so a viewer set up with an old or wrong machine still
    // shows the name of the scan PC's machine; its own machine counts only while no scan says.
    public static IEnumerable<StationSetup> Linked(IEnumerable<StationSetup> stations, IReadOnlyDictionary<int, Guid?> links, Func<int, bool> setUpHere) =>
        stations.Select(s => links.TryGetValue(s.Number, out var m) && (s.MachineId is null || !setUpHere(s.Number)) ? s with { MachineId = m } : s);

    // The settings with those names, everything else as it was.
    public static StationSettings Apply(StationSettings settings, IReadOnlyDictionary<int, string> renamed) =>
        renamed.Count == 0 ? settings : settings with
        {
            Stations = [.. settings.Stations.Select(s => renamed.TryGetValue(s.Number, out var name) ? s with { Name = name } : s)],
        };
}
