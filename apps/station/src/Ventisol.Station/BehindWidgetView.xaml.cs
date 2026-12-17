using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Cloud;
using Ventisol.Station.ViewModels;

namespace Ventisol.Station;

// The "Bagud" widget (see BehindWidgetView.xaml). Picks the layout by the block's size, as
// MachineEfficiencyWidgetView does: on a small block (2 x 2 on a 12 x 6 grid is about 300 x 340) the two
// periods stack and show their counts only; from a medium block they stand side by side with their
// details. The orders fill what height is left, fitted as StuckOrdersWidgetView fits its rows (StuckFit):
// shrunk to a least readable size, then the rest folded into "+ N mere" with those the portal did not send.
public partial class BehindWidgetView : UserControl
{
    // A row's height plus its gap, as in the XAML.
    const double RowHeight = 56, Gap = 8;
    const double SmallWidth = 420, SmallHeight = 300, NarrowWidth = 760, PeriodsShare = 0.62;

    BehindWidget? _vm;

    public BehindWidgetView()
    {
        InitializeComponent();
        SizeChanged += (_, _) => Fit();
        ListArea.SizeChanged += (_, _) => FitRows();
        DataContextChanged += (_, _) => Attach(DataContext as BehindWidget);
    }

    void Attach(BehindWidget? vm)
    {
        if (_vm is not null) _vm.PropertyChanged -= OnChanged;
        _vm = vm;
        if (_vm is not null) _vm.PropertyChanged += OnChanged;
        Fit();
    }

    void OnChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(BehindWidget.Lines) or nameof(BehindWidget.Status) or nameof(BehindWidget.OrdersTotal)
            or nameof(BehindWidget.IsCalm) or nameof(BehindWidget.StaleText) or nameof(BehindWidget.Note)
            or nameof(BehindWidget.OverCapacity)) Fit();
    }

    void Fit()
    {
        double w = ActualWidth, h = ActualHeight;
        var vm = _vm;
        var small = w < SmallWidth || h < SmallHeight;
        Tag = small ? "small" : w < NarrowWidth ? "narrow" : null;
        TitleText.FontSize = small ? 17 : 22;

        // Small: one period under the other, counts only, so the numbers stay large in a narrow tile.
        Grid.SetRow(ThisPeriod, small ? 1 : 0);
        Grid.SetColumn(ThisPeriod, small ? 0 : 1);
        Grid.SetColumnSpan(LastPeriod, small ? 2 : 1);
        Grid.SetColumnSpan(ThisPeriod, small ? 2 : 1);
        LastPeriod.Margin = small ? new Thickness(0, 0, 0, 14) : new Thickness(0, 0, 20, 0);
        PeriodGrid.Width = small ? 420 : 760;
        Show(LastDetails, !small);
        Show(ThisDetails, !small);
        Show(OverPill, vm?.OverCapacity == true);
        // The periods may take most of the height, never all of it: the orders or the calm line get the rest.
        Periods.MaxHeight = Math.Max(0, (h - 60) * (small ? 0.8 : PeriodsShare));

        var hasData = vm?.HasData == true;
        Show(Periods, hasData);
        Show(Stale, !string.IsNullOrEmpty(vm?.StaleText));
        Show(NoteText, !small && !string.IsNullOrEmpty(vm?.Note));
        FitRows();
    }

    void FitRows()
    {
        var vm = _vm;
        var lines = vm?.Lines ?? [];
        var status = vm?.Status;
        Show(StatusText, status is not null && !(vm?.HasData ?? false));
        Show(Calm, status is null && vm?.IsCalm == true);

        var minScale = StuckFit.MinScale(DeviceScale());
        var room = ListArea.ActualHeight + Gap;
        // Not even one row fits at the least scale: no list (the counts above say it).
        var fits = room >= (RowHeight + Gap) * minScale;
        var extra = Math.Max(0, (vm?.OrdersTotal ?? 0) - lines.Count);
        var count = lines.Count + (extra > 0 ? 1 : 0);
        var plan = StuckFit.Make(count, room, RowHeight + Gap, minScale);
        Show(List, fits && lines.Count > 0);

        // A row for those the portal did not send is part of the plan; it shows as the folded row.
        var visible = Math.Min(lines.Count, plan.Visible);
        if (extra > 0 && plan.Folded == 0) visible = Math.Min(lines.Count, count - 1);
        // Room for one row only: the most critical order, no "+ N mere" (the counts above say how many).
        var oneRow = room < 2 * (RowHeight + Gap) * minScale;
        if (oneRow)
        {
            visible = Math.Min(1, lines.Count);
            plan = plan with { Scale = Math.Clamp(ListArea.ActualHeight / RowHeight, minScale, 1) };
        }
        Scale.ScaleX = Scale.ScaleY = plan.Scale;
        var shown = visible >= lines.Count ? lines : lines.Take(visible).ToList();
        if (!(RowsList.ItemsSource is IEnumerable<BehindLine> old && old.SequenceEqual(shown)))
            RowsList.ItemsSource = shown;

        var more = oneRow ? 0 : lines.Count - visible + extra;
        Folded.Padding = Tag is "small" ? new Thickness(12, 0, 12, 0) : new Thickness(16, 0, 16, 0);
        Show(Folded, more > 0);
        if (more > 0) FoldedText.Text = Behind.MoreText(more);
    }

    // Device pixels per layout unit here: the screen's DPI times any scaling of the window above the tile.
    double DeviceScale()
    {
        try
        {
            if (PresentationSource.FromVisual(this) is not { CompositionTarget: { } target, RootVisual: { } root }) return 1;
            var dpi = target.TransformToDevice.M22;
            var t = TransformToAncestor(root);
            var above = (t.Transform(new Point(0, 1)) - t.Transform(new Point(0, 0))).Length;
            return above > 0 ? dpi * above : dpi;
        }
        catch (InvalidOperationException) { return VisualTreeHelper.GetDpi(this).DpiScaleY; }
    }

    static void Show(UIElement e, bool visible) => e.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
}
