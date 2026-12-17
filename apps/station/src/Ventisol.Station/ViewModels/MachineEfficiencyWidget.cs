using System.Windows;
using CommunityToolkit.Mvvm.ComponentModel;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.ViewModels;

// A piece of the state band as three star columns: the gap before it, itself, the rest after it.
public sealed record BandPieceView(GridLength Before, GridLength Width, GridLength After, MachineState State);

// An hour's bar as two star rows: the empty part above, the filled part below.
public sealed record HourBarView(string Label, string Produced, GridLength Empty, GridLength Filled, bool Current, bool Future);

public sealed record StopRow(string Reason, string Duration, string Times);

public sealed record DayCell(string Label, string Percent, EfficiencyLevel Level, string Produced, bool Today);

// "Maskineffektivitet": one machine's day (Schirmer 901, KMW Svejser 902) for the production manager's
// screen: running or stopped, availability and output today, the state band over the shift, the hourly
// output, and on a large block the top stops and the last five days. The window polls the portal
// (MachineEfficiency.FetchAsync) and hands the answer in (Show). Update only moves the now marker and
// the stale hint along between polls.
public sealed partial class MachineEfficiencyWidget(WidgetSpec spec) : WidgetViewModel(spec)
{
    // How old the last good answer may be before the block says what time it is from.
    public static readonly TimeSpan StaleAfter = TimeSpan.FromMinutes(5);

    MachineEfficiency? _data;
    DateTimeOffset? _receivedAt;
    bool _failed;
    DateTimeOffset _shownAt = DateTimeOffset.MinValue;

    public int Station => Spec.Station ?? 0;

    [ObservableProperty] public partial string Title { get; private set; } = MachineEfficiency.Title(MachineEfficiency.FallbackName(spec.Station ?? 0));
    [ObservableProperty] public partial MachineState State { get; private set; }
    [ObservableProperty] public partial string StateText { get; private set; } = "Ukendt";
    [ObservableProperty] public partial string SinceText { get; private set; } = "";
    [ObservableProperty] public partial string AvailabilityText { get; private set; } = "–";
    [ObservableProperty] public partial EfficiencyLevel Level { get; private set; }
    [ObservableProperty] public partial string ProducedText { get; private set; } = "–";
    [ObservableProperty] public partial string CounterLabel { get; private set; } = "Produceret";
    [ObservableProperty] public partial string RejectedText { get; private set; } = "";
    [ObservableProperty] public partial IReadOnlyList<BandPieceView> Band { get; private set; } = [];
    [ObservableProperty] public partial bool HasNow { get; private set; }
    [ObservableProperty] public partial GridLength NowBefore { get; private set; } = new(0, GridUnitType.Star);
    [ObservableProperty] public partial GridLength NowAfter { get; private set; } = new(1, GridUnitType.Star);
    [ObservableProperty] public partial string BandStart { get; private set; } = "";
    [ObservableProperty] public partial string BandEnd { get; private set; } = "";
    [ObservableProperty] public partial IReadOnlyList<HourBarView> Hours { get; private set; } = [];
    [ObservableProperty] public partial IReadOnlyList<StopRow> Stops { get; private set; } = [];
    [ObservableProperty] public partial IReadOnlyList<DayCell> Days { get; private set; } = [];
    // In place of the band and bars: loading, a failed first read, or a quiet day. Null: the band and bars.
    [ObservableProperty] public partial string? Message { get; private set; } = "Henter data …";
    // "Data fra 10:42" once the last good answer is older than StaleAfter; else empty.
    [ObservableProperty] public partial string StaleText { get; private set; } = "";

    public bool HasData => _data is not null;
    public bool HasStops => Stops.Count > 0;
    public bool HasDays => Days.Count > 0;

    // A fresh answer from the portal, or null when the fetch failed. A failure keeps the last good day on
    // screen (an office screen should not flash empty on one missed poll); with none, it says so, calmly.
    public void Show(MachineEfficiency? data, DateTimeOffset now)
    {
        if (data is null) _failed = true;
        else (_data, _receivedAt, _failed) = (data, now, false);
        Refresh(now);
    }

    public override void Update(DateTimeOffset now, Kpis kpis, IReadOnlyList<OrderLine> orders)
    {
        // The band and the bars move by the minute; nothing else changes between polls.
        if (now.Minute != _shownAt.Minute || now - _shownAt >= TimeSpan.FromMinutes(1) || now < _shownAt) Refresh(now);
        else ShowStale(now);
    }

    void Refresh(DateTimeOffset now)
    {
        _shownAt = now;
        ShowStale(now);
        var d = _data;
        if (d is null)
        {
            Message = _failed ? "Kan ikke hente data fra portalen" : "Henter data …";
            return;
        }

        Title = MachineEfficiency.Title(d.Name);
        State = d.State;
        StateText = MachineEfficiency.StateText(d.State);
        SinceText = MachineEfficiency.SinceText(d.StateSince);
        AvailabilityText = MachineEfficiency.PercentText(d.Availability);
        Level = MachineEfficiency.Level(d.Availability);
        ProducedText = MachineEfficiency.Count(d.Produced);
        CounterLabel = d.CounterLabel;
        RejectedText = MachineEfficiency.RejectedText(d.Rejected);
        Message = d.HasActivity ? null : "Ingen data endnu i dag";

        var band = d.Band(now).Select(p => new BandPieceView(
            Star(p.Start), Star(p.Width), Star(Math.Max(0, 1 - p.Start - p.Width)), p.State)).ToList();
        if (!band.SequenceEqual(Band)) Band = band;
        if (d.NowShare(now) is { } at) (HasNow, NowBefore, NowAfter) = (true, Star(at), Star(1 - at));
        else HasNow = false;
        (BandStart, BandEnd) = d.Range(now) is { } r ? (MachineEfficiency.Clock(r.Start), MachineEfficiency.Clock(r.End)) : ("", "");

        var hours = d.HourBars(now).Select(h => new HourBarView(
            h.Label, h.Future ? "" : h.Produced.ToString(), Star(1 - h.Share), Star(h.Share), h.Current, h.Future)).ToList();
        if (!hours.SequenceEqual(Hours)) Hours = hours;

        var stops = d.TopStops.Select(s => new StopRow(s.Reason, MachineEfficiency.Minutes(s.Seconds), MachineEfficiency.TimesText(s.Count))).ToList();
        if (!stops.SequenceEqual(Stops)) { Stops = stops; OnPropertyChanged(nameof(HasStops)); }

        var today = d.Day ?? DateOnly.FromDateTime(now.LocalDateTime);
        var days = d.Days.Select(x => new DayCell(MachineEfficiency.DayLabel(x.Day), MachineEfficiency.PercentText(x.Availability),
            MachineEfficiency.Level(x.Availability), MachineEfficiency.Count(x.Produced), x.Day == today)).ToList();
        if (!days.SequenceEqual(Days)) { Days = days; OnPropertyChanged(nameof(HasDays)); }
    }

    void ShowStale(DateTimeOffset now) =>
        StaleText = _receivedAt is { } at && now - at > StaleAfter ? $"Data fra {MachineEfficiency.Clock(at)}" : "";

    static GridLength Star(double share) => new(Math.Max(0, share), GridUnitType.Star);

    // A believable day for --showcase.
    public static MachineEfficiency Sample(int station, DateTimeOffset now) => MachineEfficiency.Sample(station, now);
}
