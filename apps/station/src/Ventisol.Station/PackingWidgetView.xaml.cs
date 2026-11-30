using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Ventisol.Station.ViewModels;

namespace Ventisol.Station;

// The Pakkeliste widget (see PackingWidgetView.xaml). Picks what to show by the block's size, as
// DocumentWidgetView does, shows the idle text with no order open, the green banner of a complete
// order, colours the message line, and scrolls the row of the piece scanned last into view.
public partial class PackingWidgetView : UserControl
{
    PackingViewModel? _vm;

    public PackingWidgetView()
    {
        InitializeComponent();
        SizeChanged += (_, _) => Fit();
        DataContextChanged += (_, _) => Attach(DataContext as PackingViewModel);
    }

    void Attach(PackingViewModel? vm)
    {
        if (_vm is not null) _vm.PropertyChanged -= OnChanged;
        _vm = vm;
        if (_vm is not null) _vm.PropertyChanged += OnChanged;
        Show();
    }

    void OnChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(PackingViewModel.HasOrder) or nameof(PackingViewModel.IsMessageWarn) or nameof(PackingViewModel.IsComplete)
            or nameof(PackingViewModel.HasReturned)) Show();
        if (e.PropertyName == nameof(PackingViewModel.Rows)) Dispatcher.BeginInvoke(ScrollToLast, System.Windows.Threading.DispatcherPriority.Loaded);
    }

    void Show()
    {
        var order = _vm?.HasOrder == true;
        Idle.Visibility = order ? Visibility.Collapsed : Visibility.Visible;
        OrderText.Visibility = HeaderText.Visibility = Counter.Visibility = order ? Visibility.Visible : Visibility.Hidden;
        Fit();
        Message.Foreground = (Brush)FindResource(_vm?.IsMessageWarn == true ? "Warn" : "Ink");
        // Complete: the counter green and the banner. A piece back in production: red.
        Counter.Foreground = (Brush)FindResource(_vm?.HasReturned == true ? "AlarmText" : _vm?.IsComplete == true ? "OkText" : "Ink");
    }

    void ScrollToLast()
    {
        if (_vm?.Rows.FirstOrDefault(r => r.Last) is not { } last) return;
        if (RowsList.ItemContainerGenerator.ContainerFromItem(last) is FrameworkElement row) row.BringIntoView();
    }

    void Fit()
    {
        double w = ActualWidth, h = ActualHeight;
        // A small block keeps the order, the counter and the message.
        var small = h < 300 || w < 520;
        var order = _vm?.HasOrder == true;
        var complete = order && _vm?.IsComplete == true;
        Banner.Visibility = complete ? Visibility.Visible : Visibility.Collapsed;
        Body.Visibility = small || !order ? Visibility.Collapsed : Visibility.Visible;
        // The small block: the positions by state in place of the rows (the banner says it all when complete).
        TallyPanel.Visibility = small && order && !complete ? Visibility.Visible : Visibility.Collapsed;
        Strip.Visibility = small ? Visibility.Collapsed : Visibility.Visible;
        Tag = w < 900 ? "narrow" : null;
        Counter.FontSize = small ? 44 : 72;
        OrderText.FontSize = small ? 26 : 34;
        BannerText.FontSize = small ? 19 : 28;
        BannerCheck.Width = small ? 22 : 30;
        BannerCheck.Height = small ? 18 : 24;
    }
}
