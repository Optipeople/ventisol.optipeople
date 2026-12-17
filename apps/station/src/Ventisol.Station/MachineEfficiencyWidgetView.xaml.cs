using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using Ventisol.Station.ViewModels;

namespace Ventisol.Station;

// The "Maskineffektivitet" widget (see MachineEfficiencyWidgetView.xaml). Picks the sections by the block's
// size, as StuckOrdersWidgetView does: the state chip and the two numbers always; the state band unless the
// block is narrow and tall (numbers stacked); the bars per workday with more height (4 x 3 and up), with each
// day's availability when there is room; the top stops on a large block.
// On a 12 x 6 grid on a full-HD screen a 2 x 2 block is about 300 x 340: state and numbers only, stacked.
// A short block (2 rows on a small screen, under BandHeight) is compact: smaller title and chip, the numbers
// side by side scaled into the height left, and the band with its start and end always under them.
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
        var narrow = w < BandWidth;
        var shortBlock = h < BandHeight;
        var stacked = narrow && !shortBlock;
        var small = narrow || shortBlock;
        Tag = small ? "small" : w < NarrowWidth ? "narrow" : null;
        TitleText.FontSize = small ? 17 : 22;

        // Short: everything tighter, so the band keeps its room under the numbers.
        Root.Margin = shortBlock ? new Thickness(16, 10, 16, 8) : new Thickness(22, 18, 22, 16);
        TitleRow.Margin = new Thickness(0, 0, 0, shortBlock ? 4 : 10);
        ChipRow.Margin = new Thickness(0, 0, 0, shortBlock ? 6 : 12);
        Chip.Height = shortBlock ? 24 : 32;
        Chip.CornerRadius = new CornerRadius(shortBlock ? 12 : 16);
        Chip.Padding = new Thickness(shortBlock ? 10 : 14, 0, shortBlock ? 10 : 14, 0);
        ChipText.FontSize = SinceText.FontSize = shortBlock ? 15 : 18;
        BandArea.Margin = new Thickness(0, shortBlock ? 6 : 18, 0, 0);
        BandBar.Height = shortBlock ? 16 : 24;
        // The numbers' row takes the height left (the Viewbox scales them down into it); else sized to them.
        KpiRow.Height = shortBlock ? new GridLength(1, GridUnitType.Star) : GridLength.Auto;
        DaysRow.Height = shortBlock ? GridLength.Auto : new GridLength(1, GridUnitType.Star);
        // Scaled down hard there, so the labels are laid out larger to stay readable.
        FirstLabel.FontSize = SecondLabel.FontSize = Rejected.FontSize = shortBlock ? 26 : 17;

        // Narrow and tall: the numbers stacked and scaled to the room left; with no data at all, only the message.
        var hasData = vm?.HasData == true;
        Grid.SetColumn(SecondKpi, stacked ? 0 : 1);
        Grid.SetRow(SecondKpi, stacked ? 1 : 0);
        Grid.SetColumnSpan(FirstKpi, stacked ? 2 : 1);
        Grid.SetColumnSpan(SecondKpi, stacked ? 2 : 1);
        SecondKpi.Margin = stacked ? new Thickness(0, 10, 0, 0) : new Thickness(16, 0, 0, 0);
        KpiGrid.Width = stacked ? 300 : 560;
        Grid.SetRowSpan(Kpis, stacked ? 5 : 1);
        Show(Kpis, hasData || !small);

        var message = small && hasData ? null : vm?.Message;
        var day = vm is not null && vm.Message is null;
        Show(MessageText, message is not null);
        Show(Stale, !string.IsNullOrEmpty(vm?.StaleText));
        Show(Rejected, !string.IsNullOrEmpty(vm?.RejectedText));
        Show(BandArea, day && !stacked && vm!.Band.Count > 0);
        Show(NowMarker, vm?.HasNow == true);
        // The days stand also on a quiet day: the days before it still say something.
        Show(DaysArea, hasData && !small && h >= DaysHeight && vm!.HasDays);
        DaysList.Tag = h >= PercentHeight ? null : "short";
        Show(Extras, hasData && w >= ExtrasWidth && h >= ExtrasHeight);
        Show(NoStops, vm is not null && !vm.HasStops);
    }

    static void Show(UIElement e, bool visible) => e.Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
}
