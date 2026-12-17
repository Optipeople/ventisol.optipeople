using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using Ventisol.Station.ViewModels;

namespace Ventisol.Station;

// The "Maskineffektivitet" widget (see MachineEfficiencyWidgetView.xaml). Picks the sections by the block's
// size, as StuckOrdersWidgetView does: the state chip and the two numbers always; the state band from a
// medium block; the bars per workday with more height (4 x 3 and up), with each day's availability when
// there is room; the top stops on a large block.
// On a 12 x 6 grid on a full-HD screen a 2 x 2 block is about 300 x 340: state and numbers only.
public partial class MachineEfficiencyWidgetView : UserControl
{
    const double BandWidth = 340, BandHeight = 320, DaysHeight = 420, PercentHeight = 480, ExtrasWidth = 680, ExtrasHeight = 620, NarrowWidth = 560;

    MachineEfficiencyWidget? _vm;

    public MachineEfficiencyWidgetView()
    {
        InitializeComponent();
        SizeChanged += (_, _) => Fit();
        DataContextChanged += (_, _) => Attach(DataContext as MachineEfficiencyWidget);
    }

    void Attach(MachineEfficiencyWidget? vm)
    {
        if (_vm is not null) _vm.PropertyChanged -= OnChanged;
        _vm = vm;
        if (_vm is not null) _vm.PropertyChanged += OnChanged;
        Fit();
    }

    void OnChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(MachineEfficiencyWidget.Message) or nameof(MachineEfficiencyWidget.StaleText)
            or nameof(MachineEfficiencyWidget.RejectedText) or nameof(MachineEfficiencyWidget.HasNow)
            or nameof(MachineEfficiencyWidget.Days) or nameof(MachineEfficiencyWidget.Band)
            or nameof(MachineEfficiencyWidget.HasStops) or nameof(MachineEfficiencyWidget.HasDays)) Fit();
    }

    void Fit()
    {
        double w = ActualWidth, h = ActualHeight;
        var vm = _vm;
        var small = w < BandWidth || h < BandHeight;
        Tag = small ? "small" : w < NarrowWidth ? "narrow" : null;
        TitleText.FontSize = small ? 17 : 22;

        // Small: the numbers stacked and scaled to the room left; with no data at all, only the message.
        var hasData = vm?.HasData == true;
        Grid.SetColumn(SecondKpi, small ? 0 : 1);
        Grid.SetRow(SecondKpi, small ? 1 : 0);
        Grid.SetColumnSpan(FirstKpi, small ? 2 : 1);
        Grid.SetColumnSpan(SecondKpi, small ? 2 : 1);
        SecondKpi.Margin = small ? new Thickness(0, 10, 0, 0) : new Thickness(16, 0, 0, 0);
        KpiGrid.Width = small ? 300 : 560;
        Grid.SetRowSpan(Kpis, small ? 5 : 1);
        Show(Kpis, hasData || !small);

        var message = small && hasData ? null : vm?.Message;
        var day = vm is not null && vm.Message is null;
        Show(MessageText, message is not null);
        Show(Stale, !string.IsNullOrEmpty(vm?.StaleText));
        Show(Rejected, !string.IsNullOrEmpty(vm?.RejectedText));
        Show(BandArea, day && !small && vm!.Band.Count > 0);
        Show(NowMarker, vm?.HasNow == true);
        // The days stand also on a quiet day: the days before it still say something.
        Show(DaysArea, hasData && !small && h >= DaysHeight && vm!.HasDays);
        DaysList.Tag = h >= PercentHeight ? null : "short";
        Show(Extras, hasData && w >= ExtrasWidth && h >= ExtrasHeight);
        Show(NoStops, vm is not null && !vm.HasStops);
    }

    static void Show(UIElement e, bool visible) => e.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
}
