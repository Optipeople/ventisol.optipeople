using Ventisol.Station.Core;

namespace Ventisol.Station.Tests;

// How "Fastlåste ordrer" fits its tile without paging: shrink, then fold the least stuck.
public class StuckFitTests
{
    const double Step = 72;

    [Fact]
    public void Nothing_to_fit() => Assert.Equal(new StuckFit.Plan(1, 0, 0), StuckFit.Make(0, 500, Step, 0.6));

    [Fact]
    public void Rows_that_fit_keep_their_size() => Assert.Equal(new StuckFit.Plan(1, 4, 0), StuckFit.Make(4, 400, Step, 0.6));

    [Fact]
    public void Rows_shrink_to_fit_down_to_the_least_scale()
    {
        var plan = StuckFit.Make(8, 432, Step, 0.6);
        Assert.Equal((8, 0), (plan.Visible, plan.Folded));
        Assert.Equal(0.75, plan.Scale, 6);
        // Exactly at the least scale still shows all.
        Assert.Equal(new StuckFit.Plan(0.6, 10, 0), StuckFit.Make(10, 432, Step, 0.6));
    }

    [Fact]
    public void Past_the_least_scale_the_least_stuck_fold_into_one_row()
    {
        // 432 at 0.6 holds 10 slots: 9 rows and the summary row.
        var plan = StuckFit.Make(15, 432, Step, 0.6);
        Assert.Equal((9, 6), (plan.Visible, plan.Folded));
        Assert.Equal(0.6, plan.Scale, 6);
        Assert.Equal(15, plan.Visible + plan.Folded);
    }

    [Fact]
    public void The_most_stuck_order_always_shows()
    {
        Assert.Equal((1, 4), (StuckFit.Make(5, 50, Step, 0.6).Visible, StuckFit.Make(5, 50, Step, 0.6).Folded));
        Assert.Equal((1, 4), (StuckFit.Make(5, 0, Step, 0.6).Visible, StuckFit.Make(5, 0, Step, 0.6).Folded));
    }

    [Fact]
    public void Never_grows_past_full_size() => Assert.True(StuckFit.Make(3, 10_000, Step, 0.6).Scale <= 1);

    [Theory]
    [InlineData(1.0, 0.6)]
    [InlineData(1.5, 0.4)]
    [InlineData(0.5, 1.0)]
    [InlineData(4.0, 0.3)]
    public void Least_scale_is_measured_on_the_glass(double device, double least) =>
        Assert.Equal(least, StuckFit.MinScale(device), 6);

    [Theory]
    [InlineData(26, 40, "26–40 t")]
    [InlineData(30, 30, "30 t")]
    [InlineData(26, 76, "26 t – 3 d 4 t")]
    [InlineData(76, 50, "2 d 2 t – 3 d 4 t")]
    public void Folded_span_in_the_duration_style(int least, int most, string text) =>
        Assert.Equal(text, StuckOrders.Range(TimeSpan.FromHours(least), TimeSpan.FromHours(most)));

    [Fact]
    public void Folded_row_text() =>
        Assert.Equal("+ 6 mere (26–40 t)", StuckOrders.FoldedText(6, TimeSpan.FromHours(26), TimeSpan.FromHours(40)));
}
