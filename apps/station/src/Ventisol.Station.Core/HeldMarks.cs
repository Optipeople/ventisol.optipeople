using System.Text.Json;

namespace Ventisol.Station.Core;

// held.json in the data folder (docs/plan-scan-commands.md §13): the Pause Outs this PC wrote for an
// element put on hold by its row button, by ScanId, and when. The row in OptiCloud is the same Pause
// Out a station's PAUSE writes, so after a restart this mark is what tells a hold from a pause
// (ScanReplay.Replay, held). A mark older than KeepFor goes: the replay no longer reads its row.
// The app writes the text with AtomicFile; here only the shape and its reading, tolerant of a missing
// or broken file (empty, and one log line).
public sealed class HeldMarks
{
    public const string FileName = "held.json";
    // The replay's window (CloudSync.Window, 36 hours) and a day to spare.
    public static readonly TimeSpan KeepFor = TimeSpan.FromHours(60);

    sealed record FileMark(Guid ScanId, DateTimeOffset At);
    sealed record FileStore(int Version, List<FileMark>? Marks);

    static readonly JsonSerializerOptions Options = new() { WriteIndented = true, PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    readonly Dictionary<Guid, DateTimeOffset> _marks = [];

    public IReadOnlySet<Guid> Ids => _marks.Keys.ToHashSet();

    public int Count => _marks.Count;

    // A hold's Pause Out. False when it was marked already.
    public bool Add(Guid scanId, DateTimeOffset at) => _marks.TryAdd(scanId, at);

    // Marks older than KeepFor go. True when one went.
    public bool Prune(DateTimeOffset now)
    {
        var old = _marks.Where(m => now - m.Value > KeepFor).Select(m => m.Key).ToList();
        foreach (var id in old) _marks.Remove(id);
        return old.Count > 0;
    }

    public string ToJson() => JsonSerializer.Serialize(
        new FileStore(1, [.. _marks.OrderBy(m => m.Value).Select(m => new FileMark(m.Key, m.Value))]), Options);

    // Null or blank: none, no log. Not a store: none, one log line.
    public static HeldMarks FromJson(string? json, Action<string>? log = null)
    {
        var marks = new HeldMarks();
        if (string.IsNullOrWhiteSpace(json)) return marks;
        try
        {
            foreach (var m in JsonSerializer.Deserialize<FileStore>(json, Options)?.Marks ?? [])
                if (m is not null && m.ScanId != Guid.Empty) marks.Add(m.ScanId, m.At);
        }
        catch (JsonException e) { log?.Invoke($"{FileName} could not be read, starting empty: {e.Message}"); }
        return marks;
    }
}
