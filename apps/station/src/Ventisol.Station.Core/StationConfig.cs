namespace Ventisol.Station.Core;

public enum StationKind { Assembly, Packing }

// The station's "Arbejdsform": how its scans are read. Enkel is scan in / scan out, the toggle every
// station had before. Session works with the Start, Pause and Hold cards. Pakning is the packing
// checklist and pallets (not built yet: kept when a newer app's file has it, but not offered).
// Stored as text in settings.json (see StationSettingsJson), so a value this app doesn't know reads as Enkel.
public enum StationWorkMode { Enkel, Session, Pakning }

// One scanner belongs to one station. Number is the scanner number, 1 to 7.
// MaxActive is the station's "Max i gang": how many elements may be in progress there at once.
// 1 (the default) is one at a time: a different barcode while busy switches to it.
// WorkMode is its Arbejdsform, independent of Kind and MaxActive.
public sealed record StationConfig(int Number, string Name, StationKind Kind = StationKind.Assembly, int MaxActive = 1,
    StationWorkMode WorkMode = StationWorkMode.Enkel)
{
    // The most "Max i gang" can be set to. On the floor it is up to 4, at most 6.
    public const int MaxActiveLimit = 20;

    // What a screen shows to tell the station: its name, or only its number while it has no name.
    public string Label => string.IsNullOrWhiteSpace(Name) ? Number.ToString(System.Globalization.CultureInfo.InvariantCulture) : Name;

    // The stations in the proposal, without names: a station's name only ever comes from its machine
    // in OptiPeople (StationNames), so a PC that has not read OptiPeople yet shows none.
    public static IReadOnlyList<StationConfig> Defaults { get; } =
    [
        new(1, ""),
        new(2, ""),
        new(3, ""),
        new(4, ""),
        new(5, ""),
        new(6, ""),
        new(7, "", StationKind.Packing),
    ];
}
