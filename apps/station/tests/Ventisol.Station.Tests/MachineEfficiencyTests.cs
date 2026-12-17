using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station.Tests;

// The portal's "Maskineffektivitet" answer as the widget reads it, and the widget's texts.
public class MachineEfficiencyTests
{
    static readonly DateTimeOffset Now = new(2026, 12, 17, 10, 30, 0, TimeSpan.Zero);

    const string Full = """
        {
          "stationNo": 901, "name": "Schirmer", "now": "2026-12-17T10:30:00Z", "day": "2026-12-17",
          "state": "running", "stateSince": "2026-12-17T10:05:00Z",
          "shiftStart": "2026-12-17T06:00:00Z", "shiftEnd": "2026-12-17T14:00:00Z",
          "availability": 0.8125, "runningSeconds": 13000, "stoppedSeconds": 3000,
          "counterLabel": "Emner", "produced": 1234, "rejected": 7,
          "hours": [ { "hourStart": "2026-12-17T07:00:00Z", "produced": 40 }, { "hourStart": "2026-12-17T06:00:00Z", "produced": 20 } ],
          "states": [
            { "startAt": "2026-12-17T06:00:00Z", "endAt": "2026-12-17T08:00:00Z", "state": "running" },
            { "startAt": "2026-12-17T08:00:00Z", "endAt": "2026-12-17T10:00:00Z", "state": "stopped" },
            { "startAt": "2026-12-17T10:00:00Z", "endAt": null, "state": "running" }
          ],
          "topStops": [ { "reason": "B", "seconds": 60, "count": 1 }, { "reason": "A", "seconds": 600, "count": 3 },
                        { "reason": "", "seconds": 120, "count": 2 }, { "reason": "D", "seconds": 30, "count": 1 } ],
          "days": [ { "day": "2026-12-16", "availability": null, "produced": 900 }, { "day": "2026-12-17", "availability": 0.8125, "produced": 1234 } ],
          "extra": { "ignored": true }
        }
        """;

    [Fact]
    public void Parses_the_full_answer()
    {
        var d = MachineEfficiency.Parse(Full)!;
        Assert.Equal((901, "Schirmer", "Emner", 1234, 7), (d.StationNo, d.Name, d.CounterLabel, d.Produced, d.Rejected));
        Assert.Equal(MachineState.Running, d.State);
        Assert.Equal(new DateOnly(2026, 12, 17), d.Day);
        Assert.Equal(0.8125, d.Availability);
        Assert.Equal(new DateTimeOffset(2026, 12, 17, 6, 0, 0, TimeSpan.Zero), d.Hours[0].HourStart);
        Assert.Equal(3, d.States.Count);
        Assert.Null(d.States[2].EndAt);
        Assert.Equal(["A", "Ukendt årsag", "B"], d.TopStops.Select(s => s.Reason));
        Assert.Null(d.Days[0].Availability);
        Assert.True(d.HasActivity);
    }

    [Fact]
    public void Tolerates_a_bare_answer()
    {
        var d = MachineEfficiency.Parse("""{ "stationNo": "902", "state": "whatever" }""")!;
        Assert.Equal(902, d.StationNo);
        Assert.Equal("KMW Svejser", d.Name);
        Assert.Equal(MachineState.Unknown, d.State);
        Assert.Null(d.Availability);
        Assert.Null(d.ShiftStart);
        Assert.Empty(d.Hours);
        Assert.Empty(d.States);
        Assert.Empty(d.TopStops);
        Assert.Empty(d.Days);
        Assert.False(d.HasActivity);
        Assert.Empty(d.Band(Now));
        Assert.Null(d.NowShare(Now));
        Assert.Empty(d.DayBars(Now));
    }

    [Theory]
    [InlineData("")]
    [InlineData("not json")]
    [InlineData("[1,2]")]
    [InlineData("null")]
    public void Not_an_answer_is_null(string json) => Assert.Null(MachineEfficiency.Parse(json));

    [Fact]
    public void Availability_from_seconds_or_percent()
    {
        Assert.Equal(0.75, MachineEfficiency.Parse("""{ "runningSeconds": 300, "stoppedSeconds": 100 }""")!.Availability);
        Assert.Equal(0.87, MachineEfficiency.Parse("""{ "availability": 87 }""")!.Availability!.Value, 6);
        Assert.Equal(1, MachineEfficiency.Parse("""{ "availability": 1.2e3 }""")!.Availability);
    }

    [Theory]
    [InlineData(0.85, EfficiencyLevel.Ok, "85 %")]
    [InlineData(0.8499, EfficiencyLevel.Warn, "84 %")]
    [InlineData(0.65, EfficiencyLevel.Warn, "65 %")]
    [InlineData(0.649, EfficiencyLevel.Alarm, "64 %")]
    [InlineData(1.0, EfficiencyLevel.Ok, "100 %")]
    [InlineData(0.0, EfficiencyLevel.Alarm, "0 %")]
    public void Level_and_percent(double share, EfficiencyLevel level, string text)
    {
        Assert.Equal(level, MachineEfficiency.Level(share));
        Assert.Equal(text, MachineEfficiency.PercentText(share));
    }

    [Fact]
    public void Unknown_availability()
    {
        Assert.Equal(EfficiencyLevel.None, MachineEfficiency.Level(null));
        Assert.Equal("–", MachineEfficiency.PercentText(null));
    }

    [Fact]
    public void Texts()
    {
        Assert.Equal("SCHIRMER · EFFEKTIVITET", MachineEfficiency.Title("Schirmer"));
        Assert.Equal("Schirmer", MachineEfficiency.FallbackName(901));
        Assert.Equal("KMW Svejser", MachineEfficiency.FallbackName(902));
        Assert.Equal("Maskine 5", MachineEfficiency.FallbackName(5));
        Assert.Equal(("Kører", "Stoppet", "Ukendt"),
            (MachineEfficiency.StateText(MachineState.Running), MachineEfficiency.StateText(MachineState.Stopped), MachineEfficiency.StateText(MachineState.Unknown)));
        Assert.Equal("1.234", MachineEfficiency.Count(1234));
        Assert.Equal("", MachineEfficiency.RejectedText(0));
        Assert.Equal("7 kasseret", MachineEfficiency.RejectedText(7));
        Assert.Equal("under 1 min", MachineEfficiency.Minutes(30));
        Assert.Equal("42 min", MachineEfficiency.Minutes(42 * 60 + 10));
        Assert.Equal("1 t 05 min", MachineEfficiency.Minutes(65 * 60));
        Assert.Equal("3×", MachineEfficiency.TimesText(3));
        Assert.Equal("Tor 17/12", MachineEfficiency.DayLabel(new DateOnly(2026, 12, 17)));
        Assert.Equal("Man 14/12", MachineEfficiency.DayLabel(new DateOnly(2026, 12, 14)));
        Assert.Equal("Lør 2/1", MachineEfficiency.DayLabel(new DateOnly(2027, 1, 2)));
        Assert.Equal("", MachineEfficiency.SinceText(null));
        var since = new DateTimeOffset(2026, 12, 17, 6, 12, 0, TimeZoneInfo.Local.GetUtcOffset(new DateTime(2026, 12, 17)));
        Assert.Equal("siden 06:12", MachineEfficiency.SinceText(since));
    }

    [Fact]
    public void Band_over_the_shift_with_now()
    {
        var d = MachineEfficiency.Parse(Full)!;
        var band = d.Band(Now);
        // 8 hours: running 06-08, stopped 08-10, running 10-now (10:30).
        Assert.Equal(3, band.Count);
        Assert.Equal((0, 0.25, MachineState.Running), (band[0].Start, band[0].Width, band[0].State));
        Assert.Equal((0.25, 0.25, MachineState.Stopped), (band[1].Start, band[1].Width, band[1].State));
        Assert.Equal(0.5, band[2].Start);
        Assert.Equal(0.0625, band[2].Width, 6);
        Assert.Equal(4.5 / 8, d.NowShare(Now)!.Value, 6);
        Assert.Null(d.NowShare(Now.AddHours(5)));
    }

    [Fact]
    public void Band_without_shift_spans_the_states()
    {
        var d = MachineEfficiency.Parse("""
            { "states": [ { "startAt": "2026-12-17T08:00:00Z", "endAt": "2026-12-17T09:00:00Z", "state": "stopped" },
                          { "startAt": "2026-12-17T09:00:00Z", "state": "running" } ] }
            """)!;
        var band = d.Band(Now);
        Assert.Equal(2, band.Count);
        Assert.Equal(1 / 2.5, band[0].Width, 6);
        Assert.Equal(1.0, d.NowShare(Now)!.Value, 6);
    }

    [Fact]
    public void Day_bars_as_sent_today_last()
    {
        var d = MachineEfficiency.Parse("""
            { "day": "2026-12-17", "days": [
                { "day": "2026-12-17", "availability": 0.9, "produced": 50 },
                { "day": "2026-12-11", "availability": 0.5, "produced": 200 },
                { "day": "2026-12-14", "produced": 100 },
                { "day": "2026-12-15", "availability": 0.7, "produced": 0 },
                { "day": "2026-12-16", "availability": 0.86, "produced": 150 },
                { "day": "2026-12-10", "availability": 1, "produced": 999 } ] }
            """)!;
        var bars = d.DayBars(Now);
        // The last five, oldest first: the 10th falls out.
        Assert.Equal(["Fre 11/12", "Man 14/12", "Tir 15/12", "Ons 16/12", "Tor 17/12"], bars.Select(b => b.Label));
        Assert.Equal([1.0, 0.5, 0, 0.75, 0.25], bars.Select(b => b.Share));
        Assert.Equal([false, false, false, false, true], bars.Select(b => b.Today));
        Assert.Null(bars[1].Availability);
        Assert.Equal(0.86, bars[3].Availability);
    }

    [Fact]
    public void Day_bars_all_zero_are_empty()
    {
        var d = MachineEfficiency.Parse("""{ "days": [ { "day": "2026-12-16", "produced": 0 }, { "day": "2026-12-17", "produced": 0 } ] }""")!;
        var bars = d.DayBars(new DateTimeOffset(new DateTime(2026, 12, 17, 9, 0, 0, DateTimeKind.Local)));
        Assert.All(bars, b => Assert.Equal(0, b.Share));
        Assert.True(bars[1].Today);
    }

    [Fact]
    public void Sample_is_a_believable_day()
    {
        foreach (var station in new[] { 901, 902 })
        {
            var now = new DateTimeOffset(new DateTime(2026, 12, 17, 10, 37, 0, DateTimeKind.Local));
            var d = MachineEfficiency.Sample(station, now);
            Assert.Equal(station, d.StationNo);
            Assert.True(d.HasActivity);
            Assert.InRange(d.Availability!.Value, 0, 1);
            Assert.Equal(d.Hours.Sum(h => h.Produced), d.Produced);
            Assert.Equal(3, d.TopStops.Count);
            Assert.Equal(5, d.Days.Count);
            Assert.Equal(DateOnly.FromDateTime(now.DateTime), d.Days[^1].Day);
            Assert.NotEmpty(d.Band(now));
            Assert.NotNull(d.NowShare(now));
            var bars = d.DayBars(now);
            Assert.Equal(5, bars.Count);
            Assert.True(bars[^1].Today);
            Assert.Equal(d.Produced, bars[^1].Produced);
        }
    }
}
