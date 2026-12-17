namespace Ventisol.Station;

// Whether a window is on a monitor that is there now, all in pixels. A window that is mostly off
// every monitor (one that was unplugged) goes to the middle of the primary work area, made small
// enough to fit. No window here, so the tests can run it.
static class ScreenFit
{
    public readonly record struct Box(int Left, int Top, int Right, int Bottom)
    {
        public int Width => Right - Left;
        public int Height => Bottom - Top;
        public long Area => (long)Math.Max(0, Width) * Math.Max(0, Height);

        public Box Intersect(Box o) =>
            new(Math.Max(Left, o.Left), Math.Max(Top, o.Top), Math.Min(Right, o.Right), Math.Min(Bottom, o.Bottom));
    }

    // Null when at least half the window is on one of the monitors' work areas.
    public static Box? Fit(Box window, IReadOnlyList<Box> workAreas, Box primaryWork)
    {
        var shown = workAreas.Select(a => window.Intersect(a)).Where(i => i.Width > 0 && i.Height > 0).Sum(i => i.Area);
        if (window.Area > 0 && shown * 2 >= window.Area) return null;

        var width = Math.Min(Math.Max(window.Width, 1), primaryWork.Width);
        var height = Math.Min(Math.Max(window.Height, 1), primaryWork.Height);
        var left = primaryWork.Left + (primaryWork.Width - width) / 2;
        var top = primaryWork.Top + (primaryWork.Height - height) / 2;
        return new Box(left, top, left + width, top + height);
    }
}
