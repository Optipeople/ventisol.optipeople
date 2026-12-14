using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Core;

// A station's name comes from its machine in OptiPeople, so every screen calls it the same.
// The name kept on this PC is what is shown until OptiPeople has been read, and whenever it can't be.
public static class StationNames
{
    // The stations whose name should be something else, by number, with that name: their machine's
    // name in OptiPeople, else (scanned, for a station another PC scans) the name that PC gives it.
    // A station with neither keeps its own.
    public static IReadOnlyDictionary<int, string> Renamed(IEnumerable<StationSetup> stations, IEnumerable<(Guid Id, string Name)> machines,
        IReadOnlyDictionary<int, string>? scanned = null)
    {
        var names = new Dictionary<Guid, string>();
        foreach (var (id, name) in machines)
            if (!string.IsNullOrWhiteSpace(name)) names[id] = name.Trim();

        var renamed = new Dictionary<int, string>();
        foreach (var s in stations)
        {
            var name = s.MachineId is { } id && names.TryGetValue(id, out var machine) ? machine
                : scanned is not null && scanned.TryGetValue(s.Number, out var other) ? other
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

    // What the PC that scans each station calls it, by station number: the name on its newest scan.
    public static Dictionary<int, string> ScanNames(IEnumerable<ScanEvent> scans)
    {
        var names = new Dictionary<int, string>();
        foreach (var e in Scanned(scans).Where(e => !string.IsNullOrWhiteSpace(e.Station))) names[e.StationNo] = e.Station.Trim();
        return names;
    }

    // Only scans in, oldest first: those come from the PC whose scanner the station has. A stop, pause
    // or check-out by hand can be made on another scan PC, with that PC's machine and name for the
    // station, and would otherwise flip the name between the two.
    static IEnumerable<ScanEvent> Scanned(IEnumerable<ScanEvent> scans) =>
        scans.Where(e => e.Direction == ScanDirection.In && e.Event == ScanEventKind.Scan).OrderBy(e => e.At);

    // Whether this PC's own setup says what a station is: it scans the station here (ShiftSchedules.ScansHere).
    // Every other station, all of a viewer's, follows the PC whose scanner it has: that PC's machine and name.
    public static bool SetUpHere(StationSettings settings, int station) => ShiftSchedules.ScansHere(settings, station);

    // The stations with the machine they are named after. A station set up here keeps its own machine,
    // and takes the one from its scans only when it has none. Any other station takes the machine its
    // scans go to (none, when they go to none), so a viewer set up with an old or wrong machine still
    // shows the scan PC's name; its own machine counts only while no scan says.
    public static IEnumerable<StationSetup> Linked(IEnumerable<StationSetup> stations, IReadOnlyDictionary<int, Guid?> links, Func<int, bool> setUpHere) =>
        stations.Select(s => links.TryGetValue(s.Number, out var m) && (s.MachineId is null || !setUpHere(s.Number)) ? s with { MachineId = m } : s);

    // The settings with those names, everything else as it was.
    public static StationSettings Apply(StationSettings settings, IReadOnlyDictionary<int, string> renamed) =>
        renamed.Count == 0 ? settings : settings with
        {
            Stations = [.. settings.Stations.Select(s => renamed.TryGetValue(s.Number, out var name) ? s with { Name = name } : s)],
        };
}
