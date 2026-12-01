using CommunityToolkit.Mvvm.ComponentModel;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Packing;

namespace Ventisol.Station.ViewModels;

// One chip: a piece of a position. Text is its number. A tap on one not checked out checks it out by
// hand (the window asks first), on a scan PC.
public sealed record PackingChipView(string Text, PieceState State, string? Tip, Barcode Barcode)
{
    public bool CanCheck => State != PieceState.Checked;
    public bool Checked => State == PieceState.Checked;
    public bool Returned => State == PieceState.Returned;
}

// One row of the checklist as the widget draws it (docs/plan-packing-checklist.md §2.2). State picks
// the look: Complete lit green with a check mark and "Tjekket ud", Partial its figure and progress,
// Untouched neutral, Extra amber. Figure "1/3", Status "mangler 2"; Share: the part checked out (0..1)
// for the bar. Last: the row of the piece scanned last, flashed and scrolled into view.
public sealed record PackingRowView(string Key, string Label, string Text, string Size, IReadOnlyList<PackingChipView> Chips, string Figure,
    string Status, PackingRowState State, double Share, bool Returned, bool Last)
{
    public bool Done => State == PackingRowState.Complete;
    public bool Partial => State == PackingRowState.Partial;
    public bool Untouched => State == PackingRowState.Untouched;
    public bool Extra => State == PackingRowState.Extra;
    public System.Windows.GridLength ShareDone => new(Share, System.Windows.GridUnitType.Star);
    public System.Windows.GridLength ShareLeft => new(1 - Share, System.Windows.GridUnitType.Star);
}

// What the Pakkeliste widget binds to: the checklist of a Pakning station's active order, the
// message line, and the open orders. Refreshed once a second (and after a scan) from the station's
// PackingStation; the rows are only rebuilt when the checklist changed. The pallet panel waits for
// pallets at packing (plan step 11) and is not shown yet.
public sealed partial class PackingViewModel(StationViewModel station) : ObservableObject
{
    string? _shape;

    public StationViewModel Station => station;
    public string StationName => station.Name;
    public string IdleText => PackingTexts.Idle;

    [ObservableProperty] public partial bool HasOrder { get; private set; }
    [ObservableProperty] public partial string OrderText { get; private set; } = "";
    [ObservableProperty] public partial string HeaderText { get; private set; } = "";
    [ObservableProperty] public partial string CounterText { get; private set; } = "";
    [ObservableProperty] public partial bool IsComplete { get; private set; }
    // A piece of the order went back to production: the order is open again.
    [ObservableProperty] public partial bool HasReturned { get; private set; }
    [ObservableProperty] public partial IReadOnlyList<PackingRowView> Rows { get; private set; } = [];
    // "Ordre komplet — alle 8 tjekket ud" while the order is complete; else empty.
    [ObservableProperty] public partial string BannerText { get; private set; } = "";
    // The positions by state, for the small block.
    [ObservableProperty] public partial PositionTally Tally { get; private set; } = new(0, 0, 0, 0);

    // The answer to the last scan at the station, and when; Warn colours it amber.
    [ObservableProperty] public partial string MessageText { get; private set; } = "";
    [ObservableProperty] public partial string MessageTime { get; private set; } = "";
    [ObservableProperty] public partial bool IsMessageWarn { get; private set; }

    // "Åbne ordrer: 58831  3 af 9 · ..."; empty with none.
    [ObservableProperty] public partial string StripText { get; private set; } = "";

    // The buttons for doing by hand what the scanner does ("Tjek resten ud", "Luk ordre", a tap on a
    // chip): only on a scan PC (the window sets it), never on a viewer.
    public static bool HandsOn { get; set; }
    public bool ShowsHands => HandsOn;

    // The expected pieces not checked out yet; "Tjek resten ud (3)" while there are any.
    [ObservableProperty] public partial int RemainingCount { get; private set; }
    [ObservableProperty] public partial string RestText { get; private set; } = "";

    // Pallets at packing are not built yet (plan step 11): the panel stays hidden.
    public bool ShowsPallet => false;

    public void Refresh(DateTimeOffset now)
    {
        var packing = station.Packing;
        var c = packing?.Shown(now);

        if (station.LastAnswer is { } answer)
        {
            MessageText = string.IsNullOrEmpty(answer.Flash.Detail) ? answer.Flash.Title : $"{answer.Flash.Title} · {answer.Flash.Detail}";
            MessageTime = answer.At.ToString("HH':'mm");
            IsMessageWarn = answer.Flash.Warn;
        }
        StripText = packing is null ? "" : PackingTexts.OpenStrip(packing.OpenOrders(now)) ?? "";

        HasOrder = c is not null;
        if (c is null)
        {
            if (_shape is null) return;
            _shape = null;
            Rows = [];
            OrderText = HeaderText = CounterText = BannerText = "";
            Tally = new(0, 0, 0, 0);
            IsComplete = HasReturned = false;
            RemainingCount = 0;
            RestText = "";
            return;
        }

        OrderText = $"Ordre {c.Order}";
        HeaderText = PackingTexts.Header(c);
        CounterText = PackingTexts.Counter(c);
        IsComplete = c.IsComplete;
        HasReturned = c.HasReturned;
        BannerText = c.IsComplete ? PackingTexts.CompleteBanner(c) : "";
        RemainingCount = c.Remaining().Count;
        RestText = RemainingCount > 0 ? $"Tjek resten ud ({RemainingCount})" : "";

        // Rows only when something in them changed: the order, a tick, the list, the piece scanned last.
        var last = station.LastPiece is { } p && p.Order == c.Order ? p : null;
        var shape = $"{c.Order}|{c.List?.GetHashCode()}|{string.Join(",", c.Ticks.Select(t => $"{t.Barcode.Raw}{t.ReturnedTo}"))}|{last?.Raw}";
        if (shape == _shape) return;
        _shape = shape;
        var rows = c.Rows();
        Tally = PackingTexts.Tally(rows);
        Rows = [.. rows.Select(r => new PackingRowView(
            $"{r.Position.Number}.{r.Position.SubPosition}{(r.Extra ? "+" : "")}",
            $"Pos. {r.Position.Label}",
            r.Extra && r.Position.Text is null ? "Ikke på listen" : r.Position.Text ?? "",
            PackingTexts.Size(r.Position.Size),
            [.. r.Chips.Select(x => new PackingChipView($"{x.Piece}", x.State, PackingTexts.ChipTip(x), x.Barcode))],
            PackingTexts.RowFigure(r),
            PackingTexts.RowStatus(r),
            r.State,
            r.Chips.Count == 0 ? 0 : (double)r.Checked / r.Chips.Count,
            r.Chips.Any(x => x.State == PieceState.Returned),
            last is not null && r.Position.Holds(last) && r.Extra == c.IsExtra(last)))];
    }
}

// Visible when the bound text is not empty (the small block's tally chips).
public sealed class TextShown : System.Windows.Data.IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, System.Globalization.CultureInfo culture) =>
        string.IsNullOrEmpty(value as string) ? System.Windows.Visibility.Collapsed : System.Windows.Visibility.Visible;

    public object ConvertBack(object? value, Type targetType, object? parameter, System.Globalization.CultureInfo culture) =>
        throw new NotSupportedException();
}
