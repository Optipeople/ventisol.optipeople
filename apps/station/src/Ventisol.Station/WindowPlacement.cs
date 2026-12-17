using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Threading;
using Microsoft.Win32;

namespace Ventisol.Station;

// Remembers where the window was, so it opens there again. Saved on every move and resize,
// not on close: the dev loop kills the app, and a kiosk PC may lose power.
static class WindowPlacement
{
    sealed record Saved(double Left, double Top, double Width, double Height, bool Maximized);

    static readonly string File = Path.Combine(AppPaths.Data, "window.json");

    public static void Track(Window w)
    {
        Restore(w);

        var save = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(400) };
        save.Tick += Ui.SafeTick(() => { save.Stop(); Save(w); });
        void Later(object? s, EventArgs e) { save.Stop(); save.Start(); }
        w.LocationChanged += Later;
        w.SizeChanged += (s, e) => Later(s, e);
        w.StateChanged += Later;

        // And when a monitor goes while the app runs. Raised on another thread; the handler is
        // removed with the window, as SystemEvents would keep it alive.
        void Displays(object? s, EventArgs e) => w.Dispatcher.BeginInvoke(() => Ui.KeepOnScreen(w));
        SystemEvents.DisplaySettingsChanged += Displays;
        w.Closed += (_, _) => SystemEvents.DisplaySettingsChanged -= Displays;
    }

    static void Restore(Window w)
    {
        try
        {
            // Null on a first start: use the defaults.
            if (AtomicFile.TryRead(File, Log.Write) is not { } text || JsonSerializer.Deserialize<Saved>(text) is not { } p) return;

            w.WindowStartupLocation = WindowStartupLocation.Manual;
            (w.Left, w.Top, w.Width, w.Height) = (p.Left, p.Top, p.Width, p.Height);
            // Monitors get unplugged: once the window has its handle, and before it shows, it is
            // brought back onto one that is there (Ui.KeepOnScreen). Maximized after that, so it
            // maximizes on the monitor it ends up on.
            w.SourceInitialized += (_, _) =>
            {
                Ui.KeepOnScreen(w);
                if (p.Maximized) w.WindowState = WindowState.Maximized;
            };
        }
        catch (Exception e) { Log.Write($"window.json could not be used, the window opens where Windows puts it: {e.Message}"); }
    }

    static void Save(Window w)
    {
        try
        {
            var r = w.WindowState == WindowState.Normal ? new Rect(w.Left, w.Top, w.Width, w.Height) : w.RestoreBounds;
            AtomicFile.TryWrite(File, JsonSerializer.Serialize(
                new Saved(r.Left, r.Top, r.Width, r.Height, w.WindowState == WindowState.Maximized)), Log.Write);
        }
        catch (Exception e) { Log.Write($"window.json not saved: {e.Message}"); } // Not worth failing the screen over.
    }
}
