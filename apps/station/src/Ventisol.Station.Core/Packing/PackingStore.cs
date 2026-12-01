using System.Text.Json;

namespace Ventisol.Station.Core.Packing;

// packing.json in the data folder (docs/plan-packing-checklist.md §5, Local store): per Pakning
// station its open orders' ticks (barcode, time, ScanId, where it went back to), the active order and
// whether the widget's "Luk ordre" set it aside (Closed).
// It brings the widget back at once after a restart, before any network; OptiCloud's rows then win by
// ScanId (PackingStation.Apply). The lists are not kept: they are read again from the PDFs.
// The app writes the text with AtomicFile; here only the shape and its reading, tolerant of a missing
// or broken file (empty, and one log line).
public static class PackingStore
{
    public const string FileName = "packing.json";
    const int Version = 1;

    sealed record FileTick(string Barcode, DateTimeOffset At, Guid? ScanId = null, string? ReturnedTo = null);
    sealed record FileOrder(int Order, List<FileTick>? Ticks);
    sealed record FileStation(int Number, int? Active, List<FileOrder>? Orders, bool Closed = false);
    sealed record FileStore(int Version, List<FileStation>? Stations);

    static readonly JsonSerializerOptions Options = new() { WriteIndented = true, PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    // What is kept of a station: the active order, and every order that is open (or active). A
    // complete order that is not active is done and dropped.
    public static string Serialize(IEnumerable<(int Number, PackingStation Station)> stations) => JsonSerializer.Serialize(
        new FileStore(Version, [.. stations.Select(s => new FileStation(
            s.Number,
            s.Station.ActiveOrder,
            [.. s.Station.Checklists.Where(c => c.Order == s.Station.ActiveOrder || PackingStation.IsOpen(c)).OrderBy(c => c.Order)
                .Select(c => new FileOrder(c.Order, [.. c.Ticks.OrderBy(t => t.At).Select(t => new FileTick(t.Barcode.Raw, t.At, t.ScanId, t.ReturnedTo))]))],
            s.Station.Closed))]),
        Options);

    // The stations of the text into the ones given, by number; a station not in the text is left as
    // it is. False (and logged) when the text is not a store; null or blank is no store, no log.
    // A tick whose barcode can't be read is skipped.
    public static bool Load(string? json, IReadOnlyDictionary<int, PackingStation> into, Action<string>? log = null)
    {
        if (string.IsNullOrWhiteSpace(json)) return false;
        FileStore? store;
        try { store = JsonSerializer.Deserialize<FileStore>(json, Options); }
        catch (JsonException e)
        {
            log?.Invoke($"{FileName} could not be read, starting empty: {e.Message}");
            return false;
        }
        if (store?.Stations is null)
        {
            log?.Invoke($"{FileName} holds no stations, starting empty");
            return false;
        }
        foreach (var s in store.Stations.Where(s => s is not null))
        {
            if (!into.TryGetValue(s.Number, out var station)) continue;
            station.Restore(
                (s.Orders ?? []).Where(o => o is not null).Select(o => (o.Order, (o.Ticks ?? []).Where(t => t is not null)
                    .Select(t => Barcode.TryParse(t.Barcode, out var b) && b.Order == o.Order ? new PackingTick(b, t.At, t.ScanId, t.ReturnedTo) : null)
                    .OfType<PackingTick>())),
                s.Active,
                s.Closed);
        }
        return true;
    }
}
