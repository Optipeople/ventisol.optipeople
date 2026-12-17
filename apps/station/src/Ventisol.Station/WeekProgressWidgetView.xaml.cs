using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Ventisol.Station.ViewModels;

namespace Ventisol.Station;

// The "Ugens produktion" widget (see WeekProgressWidgetView.xaml). Lays the list out at a design width
// and scales it to the tile, so the text grows with the tile and reads from across a room; picks the
// wide or the narrow layout by the tile's width, and tells the view model how much room the rows have
// (WeekProgressWidget.Room), which then shrinks them (RowScale) or cuts the list to fit.
public partial class WeekProgressWidgetView : UserControl
{
    // Below this width (in pixels on the screen) the tile gets the narrow layout.
    const double WideFrom = 620;
    // The widths each layout is drawn for, and the heights it gives a row and its header.
    const double FullWidth = 900, FullRowHeight = 64, FullHeaderHeight = 150;
    const double SmallWidth = 430, SmallRowHeight = 50, SmallHeaderHeight = 96;
    // A row's main text (its order number, or a summary line) at the design size, and the least it may
    // shrink to in pixels on the screen: 16, 60 % of its size on a 6x6 tile of a 1080p screen (27), still
    // read from across an office. A tile already drawn smaller than that is not shrunk at all.
    const double FullOrderText = 27, SmallOrderText = 25, MinText = 16;

    WeekProgressWidget? _vm;

    public WeekProgressWidgetView()
    {
        InitializeComponent();
        SizeChanged += (_, _) => Fit();
        DataContextChanged += (_, _) => Attach(DataContext as WeekProgressWidget);
    }

    void Attach(WeekProgressWidget? vm)
    {
        if (_vm is not null) _vm.PropertyChanged -= OnChanged;
        _vm = vm;
        if (_vm is not null) _vm.PropertyChanged += OnChanged;
        Show();
        Fit();
    }

    void OnChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(WeekProgressWidget.RowScale)) ScaleRows();
        else if (e.PropertyName is nameof(WeekProgressWidget.NoteWarn) or nameof(WeekProgressWidget.IsBehind)
            or nameof(WeekProgressWidget.HasTotals) or nameof(WeekProgressWidget.Message)
            or nameof(WeekProgressWidget.CarriedText)) Show();
    }

    // States the bindings don't carry: colours that mean something, and what is there at all.
    void Show()
    {
        var vm = _vm;
        var note = (Brush)FindResource(vm?.NoteWarn == true ? "Warn" : "Quiet");
        Note.Foreground = SmallNote.Foreground = note;
        var percent = (Brush)FindResource(vm?.IsBehind == true ? "Warn" : "Ink");
        BigPercent.Foreground = SmallPercent.Foreground = percent;
        var totals = vm?.HasTotals == true ? Visibility.Visible : Visibility.Hidden;
        Totals.Visibility = WeekBar.Visibility = Pace.Visibility = SmallPercent.Visibility = totals;
        Carried.Visibility = vm?.CarriedText is null ? Visibility.Collapsed : Visibility.Visible;
        var message = vm?.Message is not null;
        Message.Visibility = message ? Visibility.Visible : Visibility.Collapsed;
        List.Visibility = message ? Visibility.Collapsed : Visibility.Visible;
    }

    void Fit()
    {
        var w = ActualWidth;
        var h = ActualHeight;
        if (w < 1 || h < 1) return;
        var wide = w >= WideFrom;
        var (design, row, header, text) = wide
            ? (FullWidth, FullRowHeight, FullHeaderHeight, FullOrderText)
            : (SmallWidth, SmallRowHeight, SmallHeaderHeight, SmallOrderText);
        // As wide as the tile; never so large that not even a header and two rows fit in its height.
        var s = Math.Clamp(w / design, 0.6, 1.8);
        s = Math.Max(0.5, Math.Min(s, h / (header + 2 * row)));
        Scale.ScaleX = Scale.ScaleY = s;
        Body.Width = w / s;
        Body.Height = h / s;

        FullHeader.Visibility = wide ? Visibility.Visible : Visibility.Collapsed;
        SmallHeader.Visibility = wide ? Visibility.Collapsed : Visibility.Visible;
        var template = (DataTemplate)FindResource(wide ? "FullRow" : "CompactRow");
        if (List.ItemTemplate != template) List.ItemTemplate = template;
        // All on the screen: the rows' height below the header (a pixel spare for rounding), a row's normal
        // height, and the least it may shrink to so that its order number stays MinText tall.
        var normal = row * s;
        _vm?.Room(h - header * s - 1, normal, Math.Min(normal, row * MinText / text));
        ScaleRows();
    }

    // The rows shrunk as a whole, as wide as the tile still.
    void ScaleRows()
    {
        var r = _vm is { } vm && vm.RowScale > 0 ? vm.RowScale : 1;
        RowScale.ScaleX = RowScale.ScaleY = r;
        if (!double.IsNaN(Body.Width)) List.Width = Body.Width / r;
    }
}
