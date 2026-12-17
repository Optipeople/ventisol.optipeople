using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using Ventisol.Station.Core.Cloud;
using Ventisol.Station.ViewModels;

namespace Ventisol.Station;

// The "Ugens nøgletal" widget (see WeekKpisWidgetView.xaml). Picks the layout by the block's size: on a
// narrow or low block only the main KPI per week, stacked; else the table, laid out 900 wide with a height
// that matches the block's shape, so the Viewbox fills the block and the type grows with it. As many KPI
// rows as fit at a readable height, the most important first.
// On a 12 x 6 grid on a full-HD screen a 2 x 2 block is about 300 x 340: the stacked layout.
public partial class WeekKpisWidgetView : UserControl
{
    const double TableWidth = 900, HeaderHeight = 104, FooterHeight = 32, RowHeight = 80, MinTableWidth = 560, MinTableHeight = 260;

    WeekKpisWidget? _vm;

    public WeekKpisWidgetView()
    {
        InitializeComponent();
        SizeChanged += (_, _) => Fit();
        Body.SizeChanged += (_, _) => Fit();
        DataContextChanged += (_, _) => Attach(DataContext as WeekKpisWidget);
    }

    void Attach(WeekKpisWidget? vm)
    {
        if (_vm is not null) _vm.PropertyChanged -= OnChanged;
        _vm = vm;
        if (_vm is not null) _vm.PropertyChanged += OnChanged;
        Fit();
    }

    void OnChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(WeekKpisWidget.Message) or nameof(WeekKpisWidget.StaleText) or nameof(WeekKpisWidget.Rows)) Fit();
    }

    void Fit()
    {
        double w = Body.ActualWidth, h = Body.ActualHeight;
        var vm = _vm;
        var small = ActualWidth < MinTableWidth || ActualHeight < MinTableHeight;
        TitleText.FontSize = small ? 17 : 22;
        Show(Stale, !string.IsNullOrEmpty(vm?.StaleText));

        var hasData = vm is not null && vm.Message is null && vm.Rows.Count > 0;
        Show(MessageText, !hasData);
        Show(Compact, hasData && small);
        Show(TableBox, hasData && !small);
        if (!hasData || vm is null || w <= 0 || h <= 0) return;

        if (small)
        {
            var main = vm.Rows[0];
            CompactLabel.Text = main.Label;
            CompactLast.Content = main.Last;
            CompactThis.Content = main.This;
            return;
        }

        // The table's height at its laid-out width, in the block's shape; the rows that fit at RowHeight.
        var height = TableWidth * h / w;
        var rows = (int)Math.Clamp(Math.Floor((height - HeaderHeight - FooterHeight) / RowHeight), 1, vm.Rows.Count);
        Table.Height = Math.Max(height, HeaderHeight + FooterHeight + rows * RowHeight);
        var shown = vm.Rows.Take(rows).ToList();
        if (RowList.ItemsSource is not IReadOnlyList<KpiRowView> had || !had.SequenceEqual(shown)) RowList.ItemsSource = shown;
        // The clock note only matters once a time is shown.
        Show(ClockLine, shown.Any(r => r.Kpi is WeekKpi.LeadTime or WeekKpi.WaitTime));
    }

    static void Show(UIElement e, bool visible) => e.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
}
