using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using Ventisol.Station.ViewModels;

namespace Ventisol.Station;

// The "Fastlåste ordrer" widget (see StuckOrdersWidgetView.xaml). Picks the columns by the block's width,
// as DocumentWidgetView does, and cuts the rows to what fits the block's height, with "+ N mere" for the rest.
public partial class StuckOrdersWidgetView : UserControl
{
    // A row's height plus its gap, as in the XAML: 64 + 8, and 54 + 8 on a small block.
    const double RowStep = 72, SmallRowStep = 62, MoreHeight = 32;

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

        // As many rows as fit; when they don't all fit, one line less for "+ N mere".
        var step = small ? SmallRowStep : RowStep;
        var room = ListArea.ActualHeight + 8;
        var fit = Math.Max(0, (int)(room / step));
        if (fit < rows.Count) fit = Math.Max(0, (int)((room - MoreHeight) / step));
        var shown = fit >= rows.Count ? rows : rows.Take(fit).ToList();
        if (!ReferenceEquals(RowsList.ItemsSource, shown) && !(RowsList.ItemsSource is IEnumerable<StuckOrderRow> old && old.SequenceEqual(shown)))
            RowsList.ItemsSource = shown;
        var more = rows.Count - shown.Count;
        More.Text = $"+ {more} mere";
        More.Visibility = more > 0 ? Visibility.Visible : Visibility.Collapsed;
    }
}
