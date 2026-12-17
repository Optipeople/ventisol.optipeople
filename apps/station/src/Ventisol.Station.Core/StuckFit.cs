namespace Ventisol.Station.Core;

// How "Fastlåste ordrer" fits its rows into its tile, without paging: first the rows shrink, down to a
// least scale still readable from across the room; then the least stuck rows (the end of the list) fold
// into one summary row ("+ 6 mere (26–40 t)"). The most stuck orders always stay on screen.
public static class StuckFit
{
    // Visible: rows shown at the top; Folded: rows behind the summary row (0: no summary row).
    public readonly record struct Plan(double Scale, int Visible, int Folded);

    // rowStep: one row's height with its gap, at scale 1. The summary row takes one row's room.
    public static Plan Make(int rowCount, double available, double rowStep, double minScale)
    {
        if (rowCount <= 0 || rowStep <= 0) return new(1, 0, 0);
        minScale = Math.Clamp(minScale, 0.05, 1);
        available = Math.Max(0, available);

        // All rows, shrunk no more than needed (never grown).
        var scale = Math.Min(1, available / (rowCount * rowStep));
        if (scale >= minScale) return new(scale, rowCount, 0);

        // Too many even at the least scale: as many as fit there, one of them the summary row.
        var slots = (int)Math.Floor(available / (rowStep * minScale) + 1e-9);
        // With room for one row only, that is the most stuck order; the count is in the header.
        var visible = Math.Clamp(slots - 1, 1, rowCount);
        if (visible == rowCount) return new(minScale, rowCount, 0);
        // Grow back toward 1 when the rows and the summary leave room.
        scale = Math.Clamp(available / ((visible + 1) * rowStep), minScale, 1);
        return new(scale, visible, rowCount - visible);
    }

    // The least scale for rows designed at 1: minShare of their normal height in real screen pixels.
    // deviceScale: device pixels per layout unit where the tile is drawn (DPI times any scaling above
    // it), so on a 150 % screen the rows may shrink further and still be as tall on the glass.
    public static double MinScale(double deviceScale, double minShare = 0.6) =>
        deviceScale > 0 ? Math.Clamp(minShare / deviceScale, 0.3, 1) : minShare;
}
