using System.Globalization;
using Ventisol.Station.Core.Cloud;

namespace Ventisol.Station;

// A made-up week for "Ugens produktion" in --showcase, so the widget can be seen without the portal:
// a crowded one of 30 orders, two carried over from last week, 7 in progress, 13 not started, 8 packed,
// more than a tile has rows for.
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
            Order("58743", "Skive Tømrerforretning", monday, 18, 9, WeekOrderStatus.InProgress, false, 6),
            Order("58744", "Randers Byggecenter", monday, 12, 2, WeekOrderStatus.InProgress, false, 2),
            Order("58746", "Odense Vinduesfabrik", monday, 26, 15, WeekOrderStatus.InProgress, false, 4, 7),
            Order("58745", "Esbjerg Vinduesmontage", monday, 20, 0, WeekOrderStatus.NotStarted),
            Order("58747", "Horsens Boligbyg", monday, 14, 0, WeekOrderStatus.NotStarted),
            Order("58748", "Thisted Tømrer ApS", monday, 9, 0, WeekOrderStatus.NotStarted),
            Order("58750", "Silkeborg Facade & Tag", monday, 32, 0, WeekOrderStatus.NotStarted),
            Order("58751", "Haderslev Byggeselskab", monday, 16, 0, WeekOrderStatus.NotStarted),
            Order("58753", "Næstved Snedkeri", monday, 11, 0, WeekOrderStatus.NotStarted),
            Order("58754", "Herning Totalbyg", monday, 24, 0, WeekOrderStatus.NotStarted),
            Order("58756", "Roskilde Vindue og Dør", monday, 7, 0, WeekOrderStatus.NotStarted),
            Order("58705", "Ribe Byggefirma", lastMonday, 14, 14, WeekOrderStatus.Packed),
            Order("58710", "Lund & Co. Snedkeri", monday, 20, 20, WeekOrderStatus.Packed),
            Order("58712", "Holstebro Murer og Tømrer", monday, 28, 28, WeekOrderStatus.Packed),
            Order("58716", "Viborg Boligbyg", monday, 6, 6, WeekOrderStatus.Packed),
            Order("58717", "Svendborg Tømrerlaug", monday, 12, 12, WeekOrderStatus.Packed),
            Order("58718", "Aalborg Boligservice", monday, 18, 18, WeekOrderStatus.Packed),
            Order("58720", "Vejle Byggefirma", monday, 10, 10, WeekOrderStatus.Packed),
            Order("58723", "Frederikshavn Tømrer", monday, 22, 22, WeekOrderStatus.Packed),
        };
        var own = orders.Where(WeekProgress.IsOwn).ToList();
        var totals = new WeekTotals(own.Count, own.Sum(o => o.Elements), own.Sum(o => o.Finished), own.Count(o => o.Status == WeekOrderStatus.Packed),
            orders.Count - own.Count);
        return new WeekProgress(year, week, monday, monday.AddDays(4), new DateTimeOffset(now), totals, WeekProgress.Sorted(orders));
    }
}
