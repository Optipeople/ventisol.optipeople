namespace Ventisol.Station.Core.Packing;

// The short sound a Pakning station plays after a scan ("Lyd ved pakning"): Ok, a piece checked out;
// Done, the order complete; Warn, anything amber or refused. The scanner's own beep says "read";
// this says "accepted" (docs/plan-packing-checklist.md §2.4, §6).
public enum PackingCue { None, Ok, Done, Warn }

// The Danish words of a Pakning station (docs/plan-packing-checklist.md §2.4), in Core so they are
// tested. The tile's flash (OutcomeTexts.Flash) and the Pakkeliste widget both use them.
public static class PackingTexts
{
    public const string Idle = "Scan et element for at åbne pakkelisten";
    public const string Loading = "Henter produktionslisten …";
    public const string NoPallet = "Ingen palle åben · næste vindue starter en ny";
    public const string PalletsNotReady = "Palle-scanning ved pakning er ikke klar endnu";
    public const string ListUnknown = "listen kendes ikke";
    public const string WithoutList = "Uden produktionsliste";
    public const string QuantityUnknown = "Antal ukendt";
    public const string Extra = "ekstra";
    public const string Ready = "Klar til transport";

    // "Pos. 2 stk. 1"
    public static string Piece(Barcode b) => $"{b.PositionLabel} stk. {b.Piece}";

    // "12 af 18"; without a known count "5 tjekket ud · listen kendes ikke"; while the list loads "5 tjekket ud".
    public static string Counter(int count, int? expected, bool loading = false) =>
        expected is { } e ? $"{count} af {e}" : loading ? $"{count} tjekket ud" : $"{count} tjekket ud · {ListUnknown}";

    public static string Counter(PackingChecklist c) =>
        Counter(c.List is { Known: true } ? c.Count : c.CheckedOut, c.Expected, c.List is null);

    // "1485,0 * 1380,0" as printed: "1485 x 1380". Null or blank: "".
    public static string Size(string? printed) =>
        string.IsNullOrWhiteSpace(printed) ? "" : System.Text.RegularExpressions.Regex.Replace(printed.Trim(), @",0+(?!\d)", "").Replace(" * ", " x ").Replace("*", " x ");

    // "Jensen Byg ApS · Lev. uge 48"; without a list "Uden produktionsliste"; while it loads, Loading.
    public static string Header(PackingChecklist c) => c.List switch
    {
        null => Loading,
        { Source: PackingListSource.Scans } => WithoutList,
        var l => string.Join(" · ", new[] { l.Customer, l.DeliveryWeek is { } w ? $"Lev. uge {w}" : null }.Where(x => !string.IsNullOrWhiteSpace(x))),
    };

    // A row's count: "3 af 3" with Antal known, "ekstra" for extras, else how many are checked out
    // ("2 tjekket ud", or Antal ukendt with none).
    public static string RowCount(PackingRow r) =>
        r.Extra ? Extra
        : r.Position.Quantity is { } q ? $"{r.Checked} af {q}"
        : r.Checked > 0 ? $"{r.Checked} tjekket ud" : QuantityUnknown;

    // A row's figure, big at the row's end: "4/4", "1/3", "0/1"; with Antal unknown or an extra, the
    // pieces checked out ("2").
    public static string RowFigure(PackingRow r) =>
        !r.Extra && r.Position.Quantity is { } q ? $"{r.Checked}/{q}" : $"{r.Checked}";

    // A row's state in words, under its figure: "Tjekket ud" when every piece is, "mangler 2" when
    // some are, "ikke startet" with none, "ekstra" for extras. A piece back in production says so.
    public static string RowStatus(PackingRow r) => r.State switch
    {
        PackingRowState.Extra => Extra,
        PackingRowState.Complete => Done,
        _ when r.Chips.Any(c => c.State == PieceState.Returned) => BackInProduction,
        PackingRowState.Partial => r.Position.Quantity is { } q ? $"mangler {q - r.Checked}" : QuantityUnknown,
        _ => r.Position.Quantity is null ? QuantityUnknown : NotStarted,
    };

    public const string Done = "Tjekket ud";
    public const string NotStarted = "ikke startet";
    public const string BackInProduction = "tilbage i produktion";

    // The full-width banner of a complete order: "Ordre komplet — alle 8 tjekket ud".
    public static string CompleteBanner(PackingChecklist c) => $"Ordre komplet — alle {c.Expected} tjekket ud";

    // The positions by state, for the small block: "1 færdig", "1 i gang", "1 ikke startet",
    // "1 ekstra" (zeros left out, extras only when there are any).
    public static PositionTally Tally(IEnumerable<PackingRow> rows)
    {
        var s = rows.Select(r => r.State).ToList();
        return new(s.Count(x => x == PackingRowState.Complete), s.Count(x => x == PackingRowState.Partial),
            s.Count(x => x == PackingRowState.Untouched), s.Count(x => x == PackingRowState.Extra));
    }

    // A chip's tooltip: when it was checked out, or where it went back to.
    public static string? ChipTip(PackingChip c) => c.State switch
    {
        PieceState.Checked => $"Stk. {c.Piece} tjekket ud kl. {c.At:HH':'mm}",
        PieceState.Returned => Returned(c.ReturnedTo ?? ""),
        _ => null,
    };

    // "Åbne ordrer: 58831  3 af 9   ·   58790  7 af 8"; null with none.
    public static string? OpenStrip(IReadOnlyList<PackingChecklist> open) =>
        open.Count == 0 ? null : "Åbne ordrer: " + string.Join("   ·   ", open.Select(Strip));

    // "Tilbage i produktion (Station 30)"
    public static string Returned(string station) => $"Tilbage i produktion ({station})";

    // The open-orders strip: "58831  3 af 9".
    public static string Strip(PackingChecklist c) => $"{c.Order}  {Counter(c.List is { Known: true } ? c.Count : c.CheckedOut, c.Expected, c.List is null)}";

    // The station tile's short form: "Ordre 58830 · 12 af 18".
    public static string Short(PackingChecklist c) => $"Ordre {c.Order} · {Counter(c)}";

    // "58830 mangler 6", or "58830 er ikke færdig" when the count is not known.
    static string Left(int order, int? missing) => missing is { } m ? $"Ordre {order} mangler {m}" : $"Ordre {order} er ikke færdig";

    // The flash for a scan at a Pakning station. Warn (amber): an order switched with the old one half
    // done, an extra, no list, already checked out; else green.
    public static OutcomeFlash Flash(PackingNote n, bool alreadyChecked)
    {
        var piece = Piece(n.Piece);
        var counter = n.Loading ? Loading : Counter(n.Count, n.Expected);
        if (alreadyChecked)
            return new(true, $"{piece} er allerede tjekket ud", n.At is { } at ? $"tjekket ud kl. {at:HH':'mm}" : "");
        if (n.Completed)
            return new(false, $"Ordre {n.Order} er færdig", $"{n.Count} af {n.Expected} tjekket ud · {Ready}");
        if (n.SwitchedFrom is { } from)
            return new(true, $"Skiftet til ordre {n.Order}", $"{Left(from, n.Missing)} · {piece} tjekket ud");
        if (n.Extra)
            return new(true, $"{piece} er ikke på produktionslisten", "tjekket ud alligevel");
        if (n.Opened && n.NoList)
            return new(true, $"Ingen produktionsliste for ordre {n.Order}", $"{piece} tjekket ud · viser kun de scannede");
        if (n.Opened)
            return new(false, $"Ordre {n.Order} åbnet", $"{piece} tjekket ud · {counter}");
        if (n.Again)
            return new(false, $"{piece} tjekket ud igen", counter);
        return new(false, $"{piece} tjekket ud", counter);
    }

    // The sound for an outcome at a Pakning station: as its flash is green or amber, Done for complete.
    public static PackingCue Cue(StationOutcome o, StationConfig station) =>
        o.Packing is { Completed: true } && o.Kind == OutcomeKind.CheckedOut ? PackingCue.Done
        : OutcomeTexts.Flash(o, station, multi: false).Warn ? PackingCue.Warn
        : o.Kind == OutcomeKind.CheckedOut ? PackingCue.Ok : PackingCue.None;

    // The flash at the packing station when the piece was still in progress at another station, which
    // got its Out at the check-out time.
    public static OutcomeFlash StoppedElsewhere(Barcode piece, string station) =>
        new(true, $"{Piece(piece)} var stadig i gang på {station}", "stoppet dér · tjekket ud her");
}

// How many positions of an order are complete, partly checked out, untouched, and extra rows; the
// texts are the small block's summary ("Pos.: 1 færdig · 1 i gang · 1 ikke startet").
public sealed record PositionTally(int Complete, int Partial, int Untouched, int Extra)
{
    public string CompleteText => Complete > 0 ? $"{Complete} færdig" : "";
    public string PartialText => Partial > 0 ? $"{Partial} i gang" : "";
    public string UntouchedText => Untouched > 0 ? $"{Untouched} ikke startet" : "";
    public string ExtraText => Extra > 0 ? $"{Extra} ekstra" : "";
}
