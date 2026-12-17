import type { Metadata } from "next";
import { EmptyState, Note, PageHeader, PageShell, SectionCard, SectionTitle } from "@optipeople/ui/blocks";
import { WeekNav } from "@/components/weekplan/week-nav";
import { requireCapability } from "@/lib/auth";
import { formatNumber, getCapacityWeeks, type CapacityWeeks } from "@/lib/reports";
import { dayKey, formatDisplayDay, requestTime } from "@/lib/time";
import {
  mondayOf,
  parseWeekParam,
  shiftWeek,
  weekChoiceLabel,
  weekChoices,
  weekOfDay,
  weekParam,
  type PlanWeek,
} from "@/lib/weekplan/week";
import { loadLevel } from "@/lib/reports/capacity";
import { CapacityChart, CapacityOrdersTable, ProducedChart, ProducedTable } from "./capacity-views";
import { weldAxis } from "@/lib/reports/weld-axis";

export const metadata: Metadata = { title: "Kapacitet" };

/** Weeks shown from the picked week on. */
const WEEKS = 6;

const hrefFor = (w: PlanWeek) => `/kapacitet?uge=${weekParam(w)}`;

/** "Kapacitet på KMW svejsning: planlagt 90 og maks. 120 svejsninger pr. arbejdsdag." */
function rateText(data: CapacityWeeks): string {
  const parts = [
    data.plannedWeldsPerDay != null ? `planlagt ${formatNumber(data.plannedWeldsPerDay)}` : null,
    data.maxWeldsPerDay != null ? `maks. ${formatNumber(data.maxWeldsPerDay)}` : null,
  ].filter(Boolean);
  if (parts.length === 0) return "Kapaciteten pr. arbejdsdag er ikke sat.";
  return `Kapacitet på KMW svejsning: ${parts.join(" og ")} svejsninger pr. arbejdsdag, gange ugens arbejdsdage.`;
}

/** "2 uger er over maks. kapacitet, 1 uge er over det planlagte." */
function levelText(data: CapacityWeeks): string | undefined {
  const count = (n: number) => (n === 1 ? "1 uge er" : `${formatNumber(n)} uger er`);
  const overMax = data.weeks.filter((w) => loadLevel(w) === "over_max");
  const overPlanned = data.weeks.filter((w) => loadLevel(w) === "over_planned");
  const parts = [
    overMax.length === 1
      ? `Uge ${overMax[0].isoWeek} er over maks. kapacitet`
      : overMax.length > 1
        ? `${count(overMax.length)} over maks. kapacitet`
        : null,
    overPlanned.length === 1
      ? `${overMax.length > 0 ? "uge" : "Uge"} ${overPlanned[0].isoWeek} er over det planlagte`
      : overPlanned.length > 1
        ? `${count(overPlanned.length)} over det planlagte`
        : null,
  ].filter(Boolean);
  return parts.length === 0 ? undefined : `${parts.join(", ")}.`;
}

// Order load against capacity for the whole factory, week by week, in welds
// (docs/plan-capacity-view.md, "Decided"). The bottleneck is KMW Weld. Load
// is the welds still to make on the orders due in the week: an element is its
// outer frame plus one weld per sash, and it is done when KMW has welded all
// of it (or, without KMW data, when it is scanned through assembly or the
// order is packed). An order due before the week KMW data starts in, with no
// KMW frame at all, was welded before the data: no load ("før KMW-data").
// Capacity is two lines: config.settings
// weld_planned_per_day (90) and weld_capacity_per_day (120) welds per working
// day, times the week's working days. Below: what KMW made per production
// week. Both charts share one fixed axis (lib/reports/weld-axis.ts). Figures from
// lib/reports (getCapacityWeeks). The week is in the URL: ?uge=2026-51.
export default async function CapacityPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const raw = Array.isArray(params.uge) ? params.uge[0] : params.uge;
  const thisWeek = weekOfDay(dayKey(requestTime()));
  const week = parseWeekParam(raw) ?? thisWeek;
  const ctx = await requireCapability(hrefFor(week), "reports.view");
  const data = await getCapacityWeeks(ctx.claims, { day: mondayOf(week), weeks: WEEKS });

  const last = shiftWeek(week, WEEKS - 1);
  const axis = weldAxis(data.maxWeldsPerDay, data.plannedWeldsPerDay);
  const currentWeekStart = mondayOf(thisWeek);
  const dataFromDay = data.dataFrom == null ? null : dayKey(Date.parse(data.dataFrom));
  const label =
    last.year === week.year
      ? `Uge ${week.week} til ${last.week}, ${week.year}`
      : `Uge ${week.week}, ${week.year} til uge ${last.week}, ${last.year}`;

  return (
    <PageShell width="wide">
      <PageHeader
        title="Kapacitet"
        intro="Svejsninger der mangler på ordrerne mod KMW-svejserens kapacitet, uge for uge."
      />

      <WeekNav
        week={week.week}
        year={week.year}
        range={label}
        value={weekParam(week)}
        choices={weekChoices(thisWeek, week).map((w) => ({
          value: weekParam(w),
          label: weekChoiceLabel(w, thisWeek.year),
          href: hrefFor(w),
        }))}
        previousHref={hrefFor(shiftWeek(week, -1))}
        nextHref={hrefFor(shiftWeek(week, 1))}
      />

      <SectionTitle title="Belastning mod kapacitet" aside={levelText(data)} />
      <SectionCard>
        <CapacityChart weeks={data.weeks} axis={axis} />
        <p className="mt-3 text-[12px] leading-[18px] text-[var(--ds-grey-medium-05)]">
          {rateText(data)} Over det planlagte er en advarsel, over maks. er over kapacitet.
        </p>
      </SectionCard>

      <SectionTitle title="Svejset pr. uge" aside="Efter produktionsdato på KMW svejsning" />
      <SectionCard>
        <ProducedChart
          weeks={data.produced}
          axis={axis}
          currentWeekStart={currentWeekStart}
          dataFromDay={dataFromDay}
        />
      </SectionCard>
      <ProducedTable weeks={data.produced} currentWeekStart={currentWeekStart} dataFromDay={dataFromDay} />

      <SectionTitle title="Ordrer pr. uge" aside="Efter leveringsuge, fra produktionslisterne i portalen" />
      {data.orders.length === 0 ? (
        <EmptyState title="Ingen ordrer med levering i ugerne.">
          Kun ordrer med en produktionsliste i portalen tælles med.
        </EmptyState>
      ) : (
        <CapacityOrdersTable weeks={data.weeks} orders={data.orders} />
      )}

      <Note>
        Alt tælles i svejsninger på KMW, som er flaskehalsen. En svejsning er én karm eller én ramme: et element er
        én svejsning for karmen plus én for hver ramme (et fast felt har ingen ramme), talt fra produktionslistens
        skæreliste. Står der &quot;ca.&quot;, mangler skærelisten, og antallet er anslået ud fra felterne.
      </Note>
      <Note>
        Belastningen er de svejsninger, der mangler på ordrerne med levering i ugen. Den ligger i leveringsugen, da
        ordrerne ikke har en planlagt produktionsdato. Et element er færdigt, når alle dets svejsninger er lavet på
        KMW. Uden data fra KMW{dataFromDay ? ` (før ${formatDisplayDay(dataFromDay)})` : ""} tæller de elementer,
        der er scannet gennem montage, og en pakket ordre er helt færdig. En ordre med levering før den uge, hvor
        data fra KMW begynder, og helt uden svejsninger i KMW-data regnes som svejset, før data begyndte: den står
        som &quot;før KMW-data&quot;, mangler ingen svejsninger og er ikke forsinket her. Annullerede ordrer tælles
        ikke med, og kun
        ordrer med en produktionsliste i portalen er med. Startede ordrer med levering før den første uge og
        svejsninger tilbage står i den første uge som forsinkede.
      </Note>
      <Note>
        Svejset pr. uge er de svejsninger, KMW har lavet i ugen, og de elementer, de hører til, uanset ordre og
        leveringsuge. Ugen, hvor data fra KMW begynder, er ikke en hel uge og er mærket &quot;data fra&quot; med
        datoen. Begge diagrammer har samme faste skala, så samme antal altid har samme højde.
      </Note>
    </PageShell>
  );
}
