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
        Assert.Empty(d.HourBars(Now));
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
        Assert.Equal("tor 17", MachineEfficiency.DayLabel(new DateOnly(2026, 12, 17)));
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
    public void Hour_bars_cover_the_shift()
    {
        var d = MachineEfficiency.Parse(Full)!;
        var bars = d.HourBars(Now);
        Assert.Equal(8, bars.Count);
        Assert.Equal((20, 0.5), (bars[0].Produced, bars[0].Share));
        Assert.Equal((40, 1.0), (bars[1].Produced, bars[1].Share));
        Assert.Equal(0, bars[2].Produced);
        Assert.True(bars[4].Current);
        Assert.False(bars[4].Future);
        Assert.True(bars[5].Future);
        Assert.Single(bars, b => b.Current);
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
            Assert.Equal(8, d.HourBars(now).Count);
        }
    }
}
