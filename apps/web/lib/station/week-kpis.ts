// Factory-wide week KPIs for the station app's "Ugens nøgletal" widget (GET
// /api/station/week-kpis), shown at the weekly production meeting. Two
// periods: last week (the last full ISO week, Monday to Sunday, Copenhagen)
// and this week (Monday 00:00 up to now), each with its change.
//
// The figures are those of rpt.period_kpis (lib/reports/overview.ts,
// periodKpisOn): the orders packed in the period. That function takes whole
// days, and "this week up to now against last week up to the same point"
// needs a time of day, so the same aggregates are read here over packed_at in
// half-open instants [from, to), all four periods in one query.
//
// Definitions (orders with status packed and packed_at in the period):
//   - elementsPacked: sum of elements_packed.
//   - ordersPacked: the number of such orders.
//   - onTimePercent: on_time of those with a delivery week (on_time not
//     null), in percent with one decimal; null when none has one.
//   - leadSeconds, waitSeconds: the mean lead time and waiting time per order
//     on the report clock (rpt.settings use_working_time: working time, else
//     wall time), as the portal's Overblik shows them; null without orders.
//   - reworkOrders: orders with rework_count > 0.
// Changes:
//   - last week against the week before it, every KPI.
//   - this week: the counts (elements, orders, rework) against last week up to
//     the same weekday and time of day ("same_point"); on-time, lead and wait
//     time against the whole of last week ("full_week").
//   Each change carries the value it compares with, the difference and the
//   difference in percent (null with a zero base). A period that starts before
//   RELIABLE_DATA_FROM is not trusted: its values are null, and so is every
//   change compared with it.
//
// The station has no portal login, so this runs as service. Neither
// rpt.settings nor core.orders checks app.has_role, so no viewer claim is
// needed (unlike rpt.capacity_weeks in week-progress).

import { withService } from "@/lib/db";
import { RELIABLE_DATA_FROM } from "@/lib/derive/types";
import { contextFor, loadSettings, rows } from "@/lib/reports/shared";
import type { Clock } from "@/lib/reports/types";
import { addDays, dayKey, dayStart, startOfWeek } from "@/lib/time";
import { weekOfDay } from "@/lib/weekplan/week";

export interface WeekKpiValues {
  elementsPacked: number;
  ordersPacked: number;
  onTimePercent: number | null;
  onTimeOrders: number;
  onTimeKnown: number;
  leadSeconds: number | null;
  waitSeconds: number | null;
  reworkOrders: number;
}

export type ChangeBasis = "previous_week" | "same_point" | "full_week";

export interface KpiChange {
  basis: ChangeBasis;
  /** The value compared with. */
  previous: number;
  /** current - previous; percentage points for onTimePercent. */
  delta: number;
  /** delta / previous in percent, rounded; null when previous is 0. */
  percent: number | null;
}

export type ChangeKey = "elementsPacked" | "ordersPacked" | "onTimePercent" | "leadSeconds" | "waitSeconds" | "reworkOrders";
export type WeekKpiChanges = Record<ChangeKey, KpiChange | null>;

export interface WeekKpiPeriod {
  year: number;
  week: number;
  /** Copenhagen Monday 00:00, ISO instant. */
  from: string;
  /** Exclusive: the next Monday 00:00 for a full week, now for this week. */
  to: string;
  complete: boolean;
  /** Null when the period starts before reliableFrom. */
  values: WeekKpiValues | null;
  changes: WeekKpiChanges;
}

export interface WeekKpis {
  generatedAt: string;
  clock: Clock;
  reliableFrom: string;
  lastWeek: WeekKpiPeriod;
  thisWeek: WeekKpiPeriod;
}

const COUNT_KEYS = ["elementsPacked", "ordersPacked", "reworkOrders"] as const;
const RATE_KEYS = ["onTimePercent", "leadSeconds", "waitSeconds"] as const;

// ---------------------------------------------------------------------------
// Pure pieces
// ---------------------------------------------------------------------------

export interface Window {
  from: number;
  to: number;
}

/** The four windows: this week up to now, the same point last week, last week, the week before. */
export function weekWindows(now: number): {
  thisWeek: Window;
  samePoint: Window;
  lastWeek: Window;
  weekBefore: Window;
  thisMonday: string;
  lastMonday: string;
} {
  const today = dayKey(now);
  const thisMonday = startOfWeek(today);
  const lastMonday = addDays(thisMonday, -7);
  const beforeMonday = addDays(thisMonday, -14);
  // Same weekday and time of day a week back (by the local clock, so a DST switch between does not shift it).
  const samePointEnd = dayStart(addDays(today, -7)) + (now - dayStart(today));
  return {
    thisWeek: { from: dayStart(thisMonday), to: now },
    samePoint: { from: dayStart(lastMonday), to: samePointEnd },
    lastWeek: { from: dayStart(lastMonday), to: dayStart(thisMonday) },
    weekBefore: { from: dayStart(beforeMonday), to: dayStart(lastMonday) },
    thisMonday,
    lastMonday,
  };
}

/** The change from `previous` to `current`; null when either is unknown. */
export function change(current: number | null, previous: number | null, basis: ChangeBasis): KpiChange | null {
  if (current == null || previous == null) return null;
  const delta = Math.round((current - previous) * 10) / 10;
  return { basis, previous, delta, percent: previous === 0 ? null : Math.round((delta / previous) * 100) };
}

const NO_CHANGES: WeekKpiChanges = {
  elementsPacked: null,
  ordersPacked: null,
  onTimePercent: null,
  leadSeconds: null,
  waitSeconds: null,
  reworkOrders: null,
};

/** Every KPI's change: the counts against `countBase`, the rates and averages against `rateBase`. */
export function changes(
  current: WeekKpiValues | null,
  countBase: WeekKpiValues | null,
  rateBase: WeekKpiValues | null,
  countBasis: ChangeBasis,
  rateBasis: ChangeBasis
): WeekKpiChanges {
  if (current == null) return NO_CHANGES;
  const out = { ...NO_CHANGES };
  for (const k of COUNT_KEYS) out[k] = countBase ? change(current[k], countBase[k], countBasis) : null;
  for (const k of RATE_KEYS) out[k] = rateBase ? change(current[k], rateBase[k], rateBasis) : null;
  return out;
}

/** A row of the aggregate query. */
export interface KpiRow {
  ordersPacked: number;
  elementsPacked: number;
  leadSeconds: number | null;
  leadWorkingSeconds: number | null;
  waitSeconds: number | null;
  waitWorkingSeconds: number | null;
  onTimeOrders: number;
  onTimeKnown: number;
  reworkOrders: number;
}

export function toValues(row: KpiRow | undefined, useWorking: boolean): WeekKpiValues {
  const r = row ?? {
    ordersPacked: 0,
    elementsPacked: 0,
    leadSeconds: null,
    leadWorkingSeconds: null,
    waitSeconds: null,
    waitWorkingSeconds: null,
    onTimeOrders: 0,
    onTimeKnown: 0,
    reworkOrders: 0,
  };
  const pick = (wall: number | null, working: number | null) => (useWorking ? (working ?? wall) : wall);
  return {
    elementsPacked: r.elementsPacked,
    ordersPacked: r.ordersPacked,
    onTimePercent: r.onTimeKnown > 0 ? Math.round((1000 * r.onTimeOrders) / r.onTimeKnown) / 10 : null,
    onTimeOrders: r.onTimeOrders,
    onTimeKnown: r.onTimeKnown,
    leadSeconds: pick(r.leadSeconds, r.leadWorkingSeconds),
    waitSeconds: pick(r.waitSeconds, r.waitWorkingSeconds),
    reworkOrders: r.reworkOrders,
  };
}

export interface ShapeInput {
  now: number;
  useWorking: boolean;
  reliableFrom: number;
  /** Rows for thisWeek, samePoint, lastWeek, weekBefore, in that order. */
  rows: [KpiRow | undefined, KpiRow | undefined, KpiRow | undefined, KpiRow | undefined];
}

/** The widget's answer from the four aggregate rows. */
export function shapeWeekKpis(input: ShapeInput): WeekKpis {
  const w = weekWindows(input.now);
  const trusted = (win: Window, row: KpiRow | undefined) =>
    win.from >= input.reliableFrom ? toValues(row, input.useWorking) : null;
  const thisWeek = trusted(w.thisWeek, input.rows[0]);
  const samePoint = trusted(w.samePoint, input.rows[1]);
  const lastWeek = trusted(w.lastWeek, input.rows[2]);
  const weekBefore = trusted(w.weekBefore, input.rows[3]);
  const iso = (ms: number) => new Date(ms).toISOString();
  const thisW = weekOfDay(w.thisMonday);
  const lastW = weekOfDay(w.lastMonday);
  return {
    generatedAt: iso(input.now),
    clock: input.useWorking ? "working" : "wall",
    reliableFrom: iso(input.reliableFrom),
    lastWeek: {
      ...lastW,
      from: iso(w.lastWeek.from),
      to: iso(w.lastWeek.to),
      complete: true,
      values: lastWeek,
      changes: changes(lastWeek, weekBefore, weekBefore, "previous_week", "previous_week"),
    },
    thisWeek: {
      ...thisW,
      from: iso(w.thisWeek.from),
      to: iso(w.thisWeek.to),
      complete: false,
      values: thisWeek,
      changes: changes(thisWeek, samePoint, lastWeek, "same_point", "full_week"),
    },
  };
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

// rpt.period_kpis's aggregates over packed_at windows; a window without orders still gives a row.
const KPI_SQL = `
  select r.i,
         count(o.order_no)::integer as orders_packed,
         coalesce(sum(o.elements_packed), 0)::integer as elements_packed,
         round(avg(o.lead_seconds))::integer as lead_seconds,
         round(avg(o.lead_working_seconds))::integer as lead_working_seconds,
         round(avg(o.wait_seconds))::integer as wait_seconds,
         round(avg(o.wait_working_seconds))::integer as wait_working_seconds,
         (count(o.order_no) filter (where o.on_time))::integer as on_time_orders,
         count(o.on_time)::integer as on_time_known,
         (count(o.order_no) filter (where o.rework_count > 0))::integer as rework_orders
    from unnest($1::timestamptz[], $2::timestamptz[]) with ordinality as r(f, t, i)
    left join core.orders o
      on o.status = 'packed' and o.packed_at >= r.f and o.packed_at < r.t
   group by r.i
   order by r.i`;

export async function getWeekKpis(
  now: number = Date.now(),
  options: { reliableFrom?: number } = {}
): Promise<WeekKpis> {
  const w = weekWindows(now);
  const windows = [w.thisWeek, w.samePoint, w.lastWeek, w.weekBefore];
  const { useWorking, found } = await withService(async (db) => {
    const ctx = contextFor(await loadSettings(db));
    const found = await rows<KpiRow & { i: number }>(db, KPI_SQL, [
      windows.map((x) => new Date(x.from)),
      windows.map((x) => new Date(x.to)),
    ]);
    return { useWorking: ctx.useWorking, found };
  });
  const byIndex = (i: number) => found.find((r) => Number(r.i) === i);
  return shapeWeekKpis({
    now,
    useWorking,
    reliableFrom: options.reliableFrom ?? RELIABLE_DATA_FROM,
    rows: [byIndex(1), byIndex(2), byIndex(3), byIndex(4)],
  });
}
