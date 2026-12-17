using System.Globalization;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station;

// A made-up week for "Ugens produktion" in --showcase, so the widget can be seen without the portal:
// two orders carried over from last week, some in progress, some not started, some packed.
static class WeekSamples
{
    public static WeekProgress Week(DateTime now)
    {
        var (year, week) = WeekProgress.IsoWeek(now);
        var monday = DateOnly.FromDateTime(ISOWeek.ToDateTime(year, week, DayOfWeek.Monday));
        var lastMonday = monday.AddDays(-7);

        WeekOrder Order(string no, string customer, DateOnly due, int elements, int finished, WeekOrderStatus status, bool carried = false, params int[] stations) =>
            new(no, customer, due, elements, finished, elements - finished, elements > 0 ? finished * 100 / elements : 0, status, carried,
                stations, finished > 0 ? new DateTimeOffset(now.AddMinutes(-7 * finished % 300)) : null);

        var orders = new List<WeekOrder>
        {
            Order("58714", "Tømrerfirma Jensen & Søn", lastMonday, 24, 19, WeekOrderStatus.InProgress, true, 4),
            Order("58719", "Byg-Nord ApS", lastMonday, 12, 0, WeekOrderStatus.NotStarted, true),
            Order("58721", "Hansen Vinduer og Døre", monday, 30, 12, WeekOrderStatus.InProgress, false, 3),
            Order("58722", "Kolding Boligbyg A/S", monday, 18, 7, WeekOrderStatus.InProgress, false, 2, 5),
            Order("58726", "Møller Entreprise", monday, 40, 40, WeekOrderStatus.InProgress),
            Order("58730", "Aarhus Facaderenovering", monday, 16, 3, WeekOrderStatus.InProgress, false, 1),
            Order("58733", "Vestjysk Tømrer & Snedker", monday, 22, 0, WeekOrderStatus.NotStarted),
            Order("58735", "Fyns Byggeservice", monday, 10, 0, WeekOrderStatus.NotStarted),
            Order("58738", "Andersen Totalentreprise", monday, 34, 0, WeekOrderStatus.NotStarted),
            Order("58740", "Sønderborg Vinduescenter", monday, 8, 0, WeekOrderStatus.NotStarted),
            Order("58741", "Nordsjællands Boligselskab", monday, 26, 0, WeekOrderStatus.NotStarted),
            Order("58705", "Ribe Byggefirma", lastMonday, 14, 14, WeekOrderStatus.Packed),
            Order("58710", "Lund & Co. Snedkeri", monday, 20, 20, WeekOrderStatus.Packed),
            Order("58712", "Holstebro Murer og Tømrer", monday, 28, 28, WeekOrderStatus.Packed),
            Order("58716", "Viborg Boligbyg", monday, 6, 6, WeekOrderStatus.Packed),
        };
        var totals = new WeekTotals(orders.Count, orders.Sum(o => o.Elements), orders.Sum(o => o.Finished), orders.Count(o => o.Status == WeekOrderStatus.Packed));
        return new WeekProgress(year, week, monday, monday.AddDays(4), new DateTimeOffset(now), totals, WeekProgress.Sorted(orders));
    }
}
