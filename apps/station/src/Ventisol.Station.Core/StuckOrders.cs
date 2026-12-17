using System.Globalization;
using System.Text.Json;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Core;

// Where a stuck order sits (the portal's kind). An unknown kind reads as Assembly, the common case.
public enum StuckPlace { Assembly, Packing, Machine, Buffer }

// An order that has sat at one station or machine too long ("Fastlåste ordrer"), as the portal sends it
// (GET {PortalBaseUrl}/api/station/stuck-orders?hours=48, longest stuck first):
// [{ orderNo, customer?, caseName?, stationNo?, stationName, kind ("assembly" | "packing" | "machine" |
// "buffer"), state ("in_progress" | "paused" | "hold" | "no_scan_out" | "waiting" | "machine"), since, arrivedAt
// (ISO), hoursStuck, elements? }]. The reader takes names in any case and numbers as strings or numbers,
// and skips a row it cannot make sense of rather than failing the list. State is kept as sent.
public sealed record StuckOrder(
    string OrderNo, string? Customer, string? CaseName, int? StationNo, string StationName, StuckPlace Kind, string? State,
    DateTimeOffset? Since, DateTimeOffset? ArrivedAt, double HoursStuck, int? Elements)
{
    // How long it has sat, now: from Since when the portal sent one, so it keeps counting between
    // polls; else the portal's own count.
    public TimeSpan Age(DateTimeOffset now) =>
        Since is { } s && now > s ? now - s : TimeSpan.FromHours(Math.Max(0, HoursStuck));

    // A machine or a buffer, not a person's station.
    public bool AtMachine => Kind is StuckPlace.Machine or StuckPlace.Buffer;

    // Put on hold at the station (the portal's "hold"; a pause is not).
    public bool OnHold => string.Equals(State, "hold", StringComparison.OrdinalIgnoreCase);

    // A hold left this long is likely forgotten.
    public static readonly TimeSpan ForgottenAfter = TimeSpan.FromDays(7);

    public bool Forgotten(DateTimeOffset now) => OnHold && Age(now) >= ForgottenAfter;
}

public static class StuckOrders
{
    // The portal's list, longest stuck first. Throws JsonException on text that is not JSON at all,
    // OptiCloudException (Unexpected) on JSON that holds no list.
    public static IReadOnlyList<StuckOrder> Parse(string json, DateTimeOffset now)
    {
        using var doc = JsonDocument.Parse(json);
        var rows = new List<StuckOrder>();
        foreach (var e in JsonRead.List(doc.RootElement))
            if (Read(e) is { } row) rows.Add(row);
        return Sort(rows, now);
    }

    // As Parse, null for an answer that is not such a list (PortalClient's parse).
    public static IReadOnlyList<StuckOrder>? TryParse(string json, DateTimeOffset now)
    {
        try { return Parse(json, now); }
        catch (Exception x) when (x is JsonException or OptiCloudException) { return null; }
    }

    public static IReadOnlyList<StuckOrder> Sort(IEnumerable<StuckOrder> orders, DateTimeOffset now) =>
        [.. orders.OrderByDescending(o => o.Age(now)).ThenBy(o => o.OrderNo, StringComparer.Ordinal)];

    static StuckOrder? Read(JsonElement e)
    {
        var order = e.Str("orderNo")?.Trim();
        if (string.IsNullOrEmpty(order)) return null;
        var station = e.Int("stationNo");
        var name = e.Str("stationName")?.Trim();
        var since = Time(e, "since");
        var hours = double.TryParse(e.Str("hoursStuck"), NumberStyles.Float, CultureInfo.InvariantCulture, out var h) ? h : 0;
        if (since is null && hours <= 0) return null;
        var kind = e.Str("kind")?.Trim().ToLowerInvariant() switch
        {
            "packing" => StuckPlace.Packing,
            "machine" => StuckPlace.Machine,
            "buffer" => StuckPlace.Buffer,
            _ => StuckPlace.Assembly,
        };
        return new StuckOrder(order, Text(e, "customer"), Text(e, "caseName"), station,
            string.IsNullOrEmpty(name) ? (station > 0 ? $"Station {station}" : "Ukendt station") : name,
            kind, Text(e, "state"), since, Time(e, "arrivedAt"), hours, e.Int("elements"));
    }

    static string? Text(JsonElement e, string name) => e.Str(name)?.Trim() is { Length: > 0 } t ? t : null;

    static DateTimeOffset? Time(JsonElement e, string name) =>
        DateTimeOffset.TryParse(e.Str(name), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;

    // "26 t" under two days, "3 d 4 t" from there ("3 d" on the whole day).
    public static string Duration(TimeSpan age)
    {
        var hours = Math.Max(0, (int)age.TotalHours);
        if (hours < 48) return $"{hours} t";
        var (d, t) = (hours / 24, hours % 24);
        return t == 0 ? $"{d} d" : $"{d} d {t} t";
    }

    // The span of the folded rows' ages, in Duration's words: "26–40 t", "26 t – 3 d 4 t", or one when
    // they read the same.
    public static string Range(TimeSpan least, TimeSpan most)
    {
        if (least > most) (least, most) = (most, least);
        string a = Duration(least), b = Duration(most);
        if (a == b) return a;
        return a.EndsWith(" t") && b.EndsWith(" t") && !a.Contains(" d") && !b.Contains(" d")
            ? $"{a[..^2]}–{b}" : $"{a} – {b}";
    }

    // The summary row in place of the folded rows: "+ 6 mere (26–40 t)".
    public static string FoldedText(int count, TimeSpan least, TimeSpan most) => $"+ {count} mere ({Range(least, most)})";

    // The tag beside the station's name: "På hold", "På hold · glemt?" once held a week or more; none else.
    public static string HoldText(StuckOrder order, DateTimeOffset now) =>
        !order.OnHold ? "" : order.Forgotten(now) ? "På hold · glemt?" : "På hold";

    // "3 elem.", or nothing when the portal doesn't know.
    public static string ElementsText(int? elements) => elements is { } n ? $"{n} elem." : "";

    // When it came to the station, local time: "14.12 kl. 06:12".
    public static string SinceText(DateTimeOffset? since) =>
        since is { } s ? s.ToLocalTime().ToString("dd.MM 'kl.' HH:mm", CultureInfo.InvariantCulture) : "";
}
