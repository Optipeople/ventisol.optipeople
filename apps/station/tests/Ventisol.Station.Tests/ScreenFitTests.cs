using Ventisol.Station;
using Box = Ventisol.Station.ScreenFit.Box;

namespace Ventisol.Station.Tests;

public class ScreenFitTests
{
    static readonly Box Primary = new(0, 0, 1920, 1040);

    [Fact]
    public void A_window_on_a_monitor_stays_where_it_is() =>
        Assert.Null(ScreenFit.Fit(new Box(100, 100, 1700, 1000), [Primary], Primary));

    [Fact]
    public void A_window_half_on_a_monitor_stays_where_it_is() =>
        Assert.Null(ScreenFit.Fit(new Box(1120, 100, 2720, 1000), [Primary], Primary));

    // The bug: on the unplugged monitor to the left, its right edge touching the primary's left edge.
    [Fact]
    public void A_window_on_an_unplugged_monitor_moves_to_the_middle_of_the_primary() =>
        Assert.Equal(new Box(160, 70, 1760, 970), ScreenFit.Fit(new Box(-1600, 228, 0, 1128), [Primary], Primary));

    [Fact]
    public void A_window_mostly_off_screen_moves() =>
        Assert.NotNull(ScreenFit.Fit(new Box(1800, 100, 3400, 1000), [Primary], Primary));

    [Fact]
    public void A_window_larger_than_the_primary_is_made_to_fit() =>
        Assert.Equal(Primary, ScreenFit.Fit(new Box(-3000, 0, 0, 2000), [Primary], Primary));

    [Fact]
    public void A_window_on_a_second_monitor_that_is_there_stays() =>
        Assert.Null(ScreenFit.Fit(new Box(-1500, 200, -100, 900), [Primary, new Box(-1920, 0, 0, 1040)], Primary));
}
