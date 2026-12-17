import type { Metadata } from "next";
import { EmptyState, Note, PageHeader, PageShell, SectionCard, SectionTitle } from "@optipeople/ui/blocks";
import { WeekNav } from "@/components/weekplan/week-nav";
import { requireCapability } from "@/lib/auth";
import { formatNumber, getCapacityWeeks, type CapacityWeeks } from "@/lib/reports";
import { dayKey, requestTime } from "@/lib/time";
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
import { CapacityChart, CapacityOrdersTable, isOverCapacity } from "./capacity-views";

export const metadata: Metadata = { title: "Kapacitet" };

/** Weeks shown from the picked week on. */
const WEEKS = 6;

const hrefFor = (w: PlanWeek) => `/kapacitet?uge=${weekParam(w)}`;

/** "Kapacitet: 120 elementer pr. arbejdsdag (KMW svejsning)." */
function rateText(data: CapacityWeeks): string {
  if (data.elementsPerDay == null) return "Kapaciteten pr. arbejdsdag er ikke sat.";
  return `Kapacitet: ${formatNumber(data.elementsPerDay)} elementer pr. arbejdsdag (KMW svejsning).`;
}

// Order load against capacity for the whole factory, week by week, in
// elements (docs/plan-capacity-view.md, "Decided"). Load is the elements on
// orders due in the week, minus those already finished. Capacity is fixed:
// KMW Weld, the bottleneck, makes config.settings weld_capacity_per_day
// elements (120) per working day, times the week's working days. Figures from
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
  const overWeeks = data.weeks.filter(isOverCapacity);
  const label =
    last.year === week.year
      ? `Uge ${week.week} til ${last.week}, ${week.year}`
      : `Uge ${week.week}, ${week.year} til uge ${last.week}, ${last.year}`;

  return (
    <PageShell width="wide">
      <PageHeader
        title="Kapacitet"
        intro="Ordrernes elementer mod fabrikkens kapacitet, uge for uge."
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

      <SectionTitle
        title="Belastning mod kapacitet"
        aside={
          overWeeks.length === 0
            ? undefined
            : overWeeks.length === 1
              ? `Uge ${overWeeks[0].isoWeek} er over kapaciteten.`
              : `${formatNumber(overWeeks.length)} uger er over kapaciteten.`
        }
      />
      <SectionCard>
        <CapacityChart weeks={data.weeks} />
        <p className="mt-3 text-[12px] leading-[18px] text-[var(--ds-grey-medium-05)]">{rateText(data)}</p>
      </SectionCard>

      <SectionTitle title="Ordrer pr. uge" aside="Efter leveringsuge, fra produktionslisterne i portalen" />
      {data.orders.length === 0 ? (
        <EmptyState title="Ingen ordrer med levering i ugerne.">
          Kun ordrer med en produktionsliste i portalen tælles med.
        </EmptyState>
      ) : (
        <CapacityOrdersTable weeks={data.weeks} orders={data.orders} />
      )}

      <Note>
        Belastningen ligger i leveringsugen, da ordrerne ikke har en planlagt produktionsdato. Kun ordrer med en
        produktionsliste i portalen tælles med. Kapaciteten gælder hele fabrikken.
      </Note>
    </PageShell>
  );
}
