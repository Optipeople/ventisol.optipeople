using Ventisol.Station.Core;

namespace Ventisol.Station;

// Made-up stuck orders for "Fastlåste ordrer" in --showcase, so the widget can be seen without the
// portal: one at a machine, one in a buffer, one stuck over three days.
static class StuckSamples
{
    public static IReadOnlyList<StuckOrder> Orders(DateTimeOffset now)
    {
        StuckOrder Order(string no, string customer, int? station, string name, StuckPlace kind, string state, double hours, int? elements) =>
            new(no, customer, null, station, name, kind, state, now.AddHours(-hours), now.AddHours(-hours - 1), hours, elements);

        return StuckOrders.Sort(
        [
            Order("58702", "Tømrerfirma Jensen & Søn", 4, "Montage 2", StuckPlace.Assembly, "paused", 79.5, 6),
            Order("58714", "Byg-Nord ApS", 9, "CNC Homag", StuckPlace.Machine, "machine", 41.2, 3),
            Order("58719", "Hansen Vinduer og Døre", null, "Mellemlager", StuckPlace.Buffer, "waiting", 30.4, null),
            Order("58721", "Kolding Boligbyg A/S", 7, "Pakning", StuckPlace.Packing, "no_scan_out", 26.1, 12),
        ], now);
    }
}
