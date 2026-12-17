using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Ventisol.Station.Core;
using Ventisol.Station.ViewModels;

namespace Ventisol.Station;

// The "Fastlåste ordrer" widget (see StuckOrdersWidgetView.xaml). Picks the columns by the block's width,
// as DocumentWidgetView does, and fits the rows to its height without paging (StuckFit): they shrink, at
// least to a size still readable on the glass, and then the least stuck fold into one summary row.
public partial class StuckOrdersWidgetView : UserControl
{
    // A row's height plus its gap, as in the XAML: 64 + 8, and 54 + 8 on a small block.
    const double RowHeight = 64, SmallRowHeight = 54, Gap = 8;

    StuckOrdersWidget? _vm;

    public StuckOrdersWidgetView()
    {
        InitializeComponent();
        SizeChanged += (_, _) => Fit();
        ListArea.SizeChanged += (_, _) => Fit();
        DataContextChanged += (_, _) => Attach(DataContext as StuckOrdersWidget);
    }

    void Attach(StuckOrdersWidget? vm)
    {
        if (_vm is not null) _vm.PropertyChanged -= OnChanged;
        _vm = vm;
        if (_vm is not null) _vm.PropertyChanged += OnChanged;
        Fit();
    }

    void OnChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(StuckOrdersWidget.Rows) or nameof(StuckOrdersWidget.Status) or nameof(StuckOrdersWidget.Count)) Fit();
    }

    void Fit()
    {
        double w = ActualWidth, h = ActualHeight;
        var small = w < 420 || h < 220;
        Tag = small ? "small" : w < 680 ? "narrow" : null;

        var rows = _vm?.Rows ?? [];
        var status = _vm?.Status;
        CountPill.Visibility = rows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        StatusText.Visibility = status is not null && rows.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        Calm.Visibility = status is null && rows.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        List.Visibility = rows.Count > 0 ? Visibility.Visible : Visibility.Collapsed;

        var row = small ? SmallRowHeight : RowHeight;
        // The last row's gap may hang off the bottom.
        var plan = StuckFit.Make(rows.Count, ListArea.ActualHeight + Gap, row + Gap, StuckFit.MinScale(DeviceScale()));
        Scale.ScaleX = Scale.ScaleY = plan.Scale;

        var shown = plan.Visible >= rows.Count ? rows : rows.Take(plan.Visible).ToList();
        if (!(RowsList.ItemsSource is IEnumerable<StuckOrderRow> old && old.SequenceEqual(shown)))
            RowsList.ItemsSource = shown;

        Folded.Height = row;
        Folded.Padding = small ? new Thickness(12, 0, 12, 0) : new Thickness(16, 0, 16, 0);
        Folded.Visibility = plan.Folded > 0 ? Visibility.Visible : Visibility.Collapsed;
        if (plan.Folded > 0)
        {
            var folded = rows.Skip(plan.Visible).Select(r => r.Hours).ToList();
            FoldedText.Text = StuckOrders.FoldedText(plan.Folded, TimeSpan.FromHours(folded.Min()), TimeSpan.FromHours(folded.Max()));
        }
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
}
