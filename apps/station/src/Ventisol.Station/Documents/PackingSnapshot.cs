using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Ventisol.Station.Core;
using Ventisol.Station.Core.Documents;
using Ventisol.Station.Core.Packing;
using Ventisol.Station.ViewModels;

namespace Ventisol.Station.Documents;

// A developer's look at the Pakkeliste widget without a scanner: a Pakning station in memory, some
// pieces of an order checked out, rendered to a PNG, then exit. Nothing is recorded or sent, and no
// OptiCloud is used. Run it with its own data folder, so it never meets the running app:
//   $env:VENTISOL_STATION_DATA = "$env:TEMP\vs-snap"
//   VentisolStation.exe --snapshot-packing <folder or -> <order> <out.png> [--size 1200x620] [--small]
// With a documents folder the order's production list is read from its PDF; with "-" (or no PDF)
// a made-up list of three positions is used. About two thirds of its pieces are checked out, one
// extra, a second order is left half done (the strip), and the last answer is a piece already
// checked out. --small renders the widget as a small block (order, counter and message only).
// --checked 1=4,2=1 checks out exactly the first 4 pieces of Pos. 1 and the first of Pos. 2 instead
// (by the position's label, the last one named is the piece scanned last), with no extra;
// --complete checks out every expected piece (the order-complete look).
static class PackingSnapshot
{
    public const string Flag = "--snapshot-packing";

    public static async void Run(Application app, string[] args)
    {
        try
        {
            var i = Array.FindIndex(args, a => a.Equals(Flag, StringComparison.OrdinalIgnoreCase));
            var (folder, order, output) = (args[i + 1], int.Parse(args[i + 2]), args[i + 3]);
            var (width, height) = args.Contains("--small", StringComparer.OrdinalIgnoreCase) ? (460, 260) : (1200, 620);
            var s = Array.FindIndex(args, a => a.Equals("--size", StringComparison.OrdinalIgnoreCase));
            if (s >= 0 && args[s + 1].Split('x') is [var w, var h]) (width, height) = (int.Parse(w), int.Parse(h));

            PackingList? list = null;
            if (folder != "-")
            {
                var load = await new OrderDocuments(new OrderDocumentLocator(folder)).LoadListsAsync(order);
                list = PackingList.FromLoad(order, load);
                if (list is null) Log.Write($"Packing snapshot: no list for {order} in {folder} ({load.Note}), a made-up one is used");
            }
            list ??= PackingList.FromDocument(order, MadeUp(order));

            var station = new StationViewModel(StationConfig.Defaults[6] with { WorkMode = StationWorkMode.Pakning });
            var packing = station.Packing!;
            packing.SetList(list);
            var other = order + 1;
            packing.SetList(PackingList.FromDocument(other, MadeUp(other)));
            var now = DateTimeOffset.Now;
            var at = now.AddMinutes(-20);
            void Scan(Barcode b) { at = at.AddSeconds(40); station.Handle(new ElementCode(b.Raw, b, true), at); }

            foreach (var b in new[] { PackingList.Code(other, 1, 1, 1), PackingList.Code(other, 2, 1, 1) }) Scan(b);
            var pieces = list.ExpectedPieces().ToList();
            var c = Array.FindIndex(args, a => a.Equals("--checked", StringComparison.OrdinalIgnoreCase));
            if (args.Contains("--complete", StringComparer.OrdinalIgnoreCase))
                foreach (var b in pieces) Scan(b);
            else if (c >= 0)
                foreach (var part in args[c + 1].Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                {
                    var (label, n) = part.Split('=') is [var l, var q] ? (l, int.Parse(q)) : (part, 1);
                    var p = list.Positions.First(x => x.Label == label);
                    for (var k = 1; k <= n; k++) Scan(p.Piece(order, k));
                }
            else
            {
                foreach (var b in pieces.Take(Math.Max(1, pieces.Count * 2 / 3))) Scan(b);
                Scan(PackingList.Code(order, 99, 1, 1));
                Scan(pieces[0]);
            }

            // As a scan PC shows it: with the buttons for doing by hand what the scanner does.
            PackingViewModel.HandsOn = true;
            var vm = new PackingViewModel(station);
            vm.Refresh(at.AddSeconds(30)); // soon after the last scan, so a complete order still shows
            var view = new PackingWidgetView { DataContext = vm };
            var block = new Border { Style = (Style)app.FindResource("WidgetPanel"), ClipToBounds = true, Child = view };
            var window = new Window
            {
                Width = width, Height = height, WindowStyle = WindowStyle.None, ResizeMode = ResizeMode.NoResize,
                ShowInTaskbar = false, ShowActivated = false, Left = -30000, Top = -30000,
                FontFamily = (FontFamily)app.FindResource("Hanken"), UseLayoutRounding = true,
                Background = (Brush)app.FindResource("Canvas"), Content = block,
            };
            window.Show();
            await Task.Delay(1600); // past the flash of the row scanned last

            var bitmap = new RenderTargetBitmap(width, height, 96, 96, PixelFormats.Pbgra32);
            bitmap.Render(window.Content as Visual);
            var png = new PngBitmapEncoder();
            png.Frames.Add(BitmapFrame.Create(bitmap));
            using (var f = File.Create(output)) png.Save(f);
            Log.Write($"Packing snapshot of {order} saved to {output} ({list.Source}, {vm.CounterText})");
            window.Close();
        }
        catch (Exception ex) { Log.Write($"Packing snapshot failed: {ex}"); }
        app.Shutdown();
    }

    // Three positions: 3 x Drej Kip, 4 x Fast karm, 1 x Terrassedør.
    static OrderDocument MadeUp(int order)
    {
        static OrderPosition P(int n, int q, string system, string opening, decimal w, decimal h) =>
            new($"{n}", n, null, system, null, null, null, q, null, [], [new Core.Documents.OrderField("1", opening, null, [], [], [])], null, null,
                new ElementSize(w, h, $"{w},0 * {h},0"), [], [], [], [], 0, 1, null);
        return new(null, 1, OrderDocumentHeader.Empty with { OrderNumber = order, Customer = ["Jensen Byg ApS"], DeliveryWeek = 48 },
            [P(1, 3, "Drej Kip", "DK", 1485, 1380), P(2, 4, "Fast karm", "Fast", 980, 1200), P(3, 1, "Terrassedør", "Dør", 1890, 2180)], []);
    }
}
