// Where production is behind, for the station app's "Bagud" widget (GET
// /api/station/behind), shown at the weekly production meeting. Two periods:
// last full ISO week and this week so far (Copenhagen), plus the most
// critical orders.
//
// Definitions:
//   - capacity: rpt.capacity_weeks' capacity_elements for the week (elements
//     finished per shift hour over the 8 full weeks before this week, times
//     the week's shift time). capacityEstimated: that rate window starts
//     before RELIABLE_DATA_FROM, so the rate is an estimate.
//   - last week planned: the elements and orders of rpt.capacity_weeks whose
//     delivery week is last week (the week's own orders; earlier ones carried
//     in are not counted; cancelled orders neither). missedOrders: those not packed by last week's
//     Sunday (still not packed, or packed later).
//   - finished: elements whose final assembly pass (assembly Out, else
//     packing Out) lies in the period, counted per element as
//     rpt.capacity_weeks counts its rate. This week: up to now.
//   - this week's load: the elements still to make on the orders of "Ugens
//     produktion" (getWeekProgress: the week's own orders plus the
//     recently scanned ones carried over), not packed. remainingCapacity:
//     capacity times the share of the week's shift time still ahead of now.
//     overCapacity: load above remaining capacity (as isOverCapacity on
//     /kapacitet, a week without a capacity figure is never over).
//   - late: an order in progress whose deadline has passed (orderDeliveryStatus
//     via rpt.orders_in_progress p_status 'late'); at risk: its forecast lands
//     after the deadline ('at_risk'). Orders never scanned are not in
//     core.orders and so never late or at risk here.
//   - carried over: getWeekProgress rows with carriedOver, not packed.
//   - RELIABLE_DATA_FROM: a late or at-risk order last scanned before it is
//     left out (counted in leftOutUnreliable), as Fastlåste ordrer leaves
//     such rows out; a period starting before it is flagged reliable: false.
//
// The station has no portal login, so this runs as service, with a viewer
// claim for this deployment's account for app.has_role (rpt.capacity_weeks,
// rpt.settings), as week-progress does.

import { withService, type Db } from "@/lib/db";
import { workingSecondsBetween } from "@/lib/derive/calendar";
import { RELIABLE_DATA_FROM } from "@/lib/derive/types";
import { loadCalendar } from "@/lib/readmodel/config";
import { inProgressOn } from "@/lib/reports/orders";
import { contextFor, loadSettings, rows } from "@/lib/reports/shared";
import type { InProgressOrderRow } from "@/lib/reports/types";
import { addDays, dayKey, dayStart } from "@/lib/time";
import { mondayOf, shiftWeek, weekOfDay } from "@/lib/weekplan/week";
import { getWeekProgress, type WeekOrder } from "./week-progress";

/** Orders sent at most; ordersTotal says how many there were. */
export const MAX_ORDERS = 30;
const PAGE = 200;
const MAX_PAGES = 10;
const DAY_MS = 86_400_000;

export type BehindState = "late" | "at_risk" | "carried_over";

export interface BehindOrder {
  orderNo: string;
  customer: string | null;
  state: BehindState;
  deliveryYear: number | null;
  deliveryWeek: number | null;
  /** ISO: the deadline (start of the Monday after the delivery week, plus grace). */
  dueAt: string | null;
  /** Whole days past the deadline, at least 1, for a late order; else null. */
  daysLate: number | null;
  forecastReadyAt: string | null;
  elements: number;
  remaining: number;
  /** 0-100, rounded down. */
  percent: number;
  /** Where it is now ("Station 30", "Montage, venter"); null when not known. */
  station: string | null;
  /** Also among this week's carried-over orders. */
  carriedOver: boolean;
}

interface WeekBase {
  year: number;
  week: number;
  weekStart: string;
  weekEnd: string;
  /** False when the week starts before RELIABLE_DATA_FROM. */
  reliable: boolean;
  capacityElements: number | null;
  finishedElements: number;
}

export interface LastWeek extends WeekBase {
  plannedElements: number;
  plannedOrders: number;
  missedOrders: number;
  /** Finished fewer elements than planned. */
  behind: boolean;
}

export interface ThisWeek extends WeekBase {
  remainingCapacityElements: number | null;
  loadElements: number;
  overCapacity: boolean;
  late: number;
  atRisk: number;
  carriedOver: number;
}

export interface Behind {
  generatedAt: string;
  reliableFrom: string;
  capacityEstimated: boolean;
  lastWeek: LastWeek;
  thisWeek: ThisWeek;
  /** Late first (longest late first), then at risk, then carried over; at most MAX_ORDERS. */
  orders: BehindOrder[];
  ordersTotal: number;
  leftOutUnreliable: number;
}

export interface BehindOptions {
  /** Overrides RELIABLE_DATA_FROM (tests on older fixtures). */
  reliableFrom?: number;
}

interface CapacityResult {
  weeks: { weekStart: string; capacityElements: number | null; shiftSeconds: number }[];
  orders: { weekStart: string; orderNo: string; deliveryDate: string | null; elements: number }[];
  rateFrom: string | null;
}

const SET_CLAIMS_SQL = `
  select set_config('request.jwt.claims',
                    jsonb_build_object('account_id', i.account_id, 'role', 'viewer')::text,
                    true)
    from app.instance i`;

// Elements finished per period, by rpt.capacity_weeks' rule: the pass that
// ended at the element's assembled_at (else packed_at), on its local day.
// $1 from, $2 to (last week), $3 from, $4 to (this week).
const FINISHED_SQL = `
  select count(*) filter (where fin.local_day between $1::date and $2::date)::integer as last_week,
         count(*) filter (where fin.local_day between $3::date and $4::date)::integer as this_week
    from core.elements e
    cross join lateral (
      select i.local_day
        from core.station_intervals i
       where i.barcode = e.barcode
         and i.status = 'done'
         and i.end_at = coalesce(e.assembled_at, e.packed_at)
       limit 1
    ) fin
   where coalesce(e.assembled_at, e.packed_at) >= $1::date - 1
     and coalesce(e.assembled_at, e.packed_at) < $4::date + 2`;

const PACKED_SQL = `
  select o.order_no::text as order_no, o.status, o.packed_local_day::text as packed_local_day
    from core.orders o
   where o.order_no::text = any($1::text[])`;

// ---------------------------------------------------------------------------
// Pure pieces
// ---------------------------------------------------------------------------

/** Load above capacity; a week without a capacity figure is never over (isOverCapacity on /kapacitet). */
export function overCapacity(load: number, capacity: number | null): boolean {
  return capacity != null && load > capacity;
}

/** Capacity times the share of the week's shift time from `now` to its end; null without capacity or shift time. */
export function remainingCapacity(capacity: number | null, weekShiftSeconds: number, remainingShiftSeconds: number): number | null {
  if (capacity == null || weekShiftSeconds <= 0) return null;
  const share = Math.min(1, Math.max(0, remainingShiftSeconds / weekShiftSeconds));
  return Math.round(capacity * share * 10) / 10;
}

/** Whole days past the deadline, at least 1 once it has passed; null before it or without one. */
export function daysLate(dueAt: string | null, now: number): number | null {
  if (dueAt == null) return null;
  const past = now - Date.parse(dueAt);
  return past >= 0 ? Math.max(1, Math.ceil(past / DAY_MS)) : null;
}

function percentOf(finished: number, elements: number): number {
  return elements > 0 ? Math.min(100, Math.floor((Math.max(0, finished) * 100) / elements)) : 0;
}

function fromInProgress(r: InProgressOrderRow, state: BehindState, now: number, carried: Set<string>): BehindOrder {
  const elements = Math.max(0, r.elements);
  const finished = Math.min(elements, Math.max(r.elementsAssembled, r.elementsPacked));
  return {
    orderNo: String(r.orderNo),
    customer: r.customer,
    state,
    deliveryYear: r.deliveryYear,
    deliveryWeek: r.deliveryWeek,
    dueAt: r.dueAt,
    daysLate: state === "late" ? daysLate(r.dueAt, now) : null,
    forecastReadyAt: r.forecastReadyAt,
    elements,
    remaining: Math.max(0, elements - finished),
    percent: percentOf(finished, elements),
    station: r.currentLabel || null,
    carriedOver: carried.has(String(r.orderNo)),
  };
}

function fromWeekOrder(o: WeekOrder, names: Map<number, string>): BehindOrder {
  const week = o.deliveryDate ? weekOfDay(o.deliveryDate) : null;
  return {
    orderNo: o.orderNo,
    customer: o.customer,
    state: "carried_over",
    deliveryYear: week?.year ?? null,
    deliveryWeek: week?.week ?? null,
    dueAt: null,
    daysLate: null,
    forecastReadyAt: null,
    elements: o.elements,
    remaining: o.remaining,
    percent: o.percent,
    station: o.currentStations.length > 0 ? o.currentStations.map((n) => names.get(n) ?? `Station ${n}`).join(", ") : null,
    carriedOver: true,
  };
}

const byDue = (a: BehindOrder, b: BehindOrder) =>
  (a.dueAt ?? "9999").localeCompare(b.dueAt ?? "9999") || Number(a.orderNo) - Number(b.orderNo);

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

async function allInProgress(db: Db, status: "late" | "at_risk", now: number): Promise<InProgressOrderRow[]> {
  const ctx = contextFor(await loadSettings(db));
  const out: InProgressOrderRow[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const p = await inProgressOn(db, ctx, { now, status, sort: "due", dir: "asc", page, pageSize: PAGE });
    out.push(...p.rows);
    if (out.length >= p.total || p.rows.length < PAGE) break;
  }
  return out;
}

export async function getBehind(now: number = Date.now(), options: BehindOptions = {}): Promise<Behind> {
  const reliableFrom = options.reliableFrom ?? RELIABLE_DATA_FROM;
  const reliableDay = dayKey(reliableFrom);
  const today = dayKey(now);
  const thisW = weekOfDay(today);
  const lastW = shiftWeek(thisW, -1);
  const thisStart = mondayOf(thisW);
  const thisEnd = addDays(thisStart, 6);
  const lastStart = mondayOf(lastW);
  const lastEnd = addDays(lastStart, 6);

  const [progress, data] = await Promise.all([
    getWeekProgress(thisW, now),
    withService(async (db) => {
      await db.query(SET_CLAIMS_SQL);
      const [cap] = await rows<{ result: CapacityResult }>(
        db,
        "select rpt.capacity_weeks($1::date, 2, $2::date) as result",
        [lastStart, today]
      );
      const capacity = cap?.result ?? { weeks: [], orders: [], rateFrom: null };
      const planned = capacity.orders.filter((o) => o.weekStart === lastStart && o.deliveryDate === lastStart);
      const packed = await rows<{ orderNo: string; status: string; packedLocalDay: string | null }>(db, PACKED_SQL, [
        planned.map((o) => o.orderNo),
      ]);
      const [finished] = await rows<{ lastWeek: number; thisWeek: number }>(db, FINISHED_SQL, [
        lastStart,
        lastEnd,
        thisStart,
        thisEnd,
      ]);
      const late = await allInProgress(db, "late", now);
      const atRisk = await allInProgress(db, "at_risk", now);
      const calendar = await loadCalendar(db);
      const names = await rows<{ stationNo: number; name: string }>(db, "select station_no, name from rpt.stations()");
      return { capacity, planned, packed, finished, late, atRisk, calendar, names };
    }),
  ]);

  const { capacity, packed, finished, calendar } = data;
  const capOf = (start: string) => capacity.weeks.find((w) => w.weekStart === start)?.capacityElements ?? null;

  // Last week: planned against finished, and the planned orders not packed by its Sunday. A cancelled
  // order (a manual "Annullér") was never to be made.
  const packedByNo = new Map(packed.map((p) => [p.orderNo, p]));
  const planned = data.planned.filter((o) => packedByNo.get(o.orderNo)?.status !== "cancelled");
  const missedOrders = planned.filter((o) => {
    const p = packedByNo.get(o.orderNo);
    return !(p?.status === "packed" && p.packedLocalDay != null && p.packedLocalDay <= lastEnd);
  }).length;
  const plannedElements = planned.reduce((s, o) => s + o.elements, 0);
  const lastFinished = finished?.lastWeek ?? 0;

  // This week: what is left against the shift time that is left.
  const open = progress.orders.filter((o) => o.status !== "packed");
  const loadElements = open.reduce((s, o) => s + o.remaining, 0);
  const weekFrom = dayStart(thisStart);
  const weekTo = dayStart(addDays(thisEnd, 1));
  const weekShift = workingSecondsBetween(weekFrom, weekTo, calendar);
  const leftShift = workingSecondsBetween(Math.min(Math.max(now, weekFrom), weekTo), weekTo, calendar);
  const thisCapacity = capOf(thisStart);
  const remainingCap = remainingCapacity(thisCapacity, weekShift, leftShift);

  // The orders: late, at risk, carried over; none last scanned before reliableFrom.
  const carried = open.filter((o) => o.carriedOver);
  const carriedNos = new Set(carried.map((o) => o.orderNo));
  const reliable = (r: InProgressOrderRow) => r.lastScanAt != null && Date.parse(r.lastScanAt) >= reliableFrom;
  const lateKept = data.late.filter(reliable);
  const riskKept = data.atRisk.filter(reliable);
  const leftOutUnreliable = data.late.length - lateKept.length + (data.atRisk.length - riskKept.length);

  const names = new Map(data.names.map((s) => [s.stationNo, s.name]));
  const listed = new Set<string>();
  const all: BehindOrder[] = [];
  for (const [list, state] of [[lateKept, "late"], [riskKept, "at_risk"]] as const) {
    const part = list.map((r) => fromInProgress(r, state, now, carriedNos)).sort(byDue);
    for (const o of part) {
      if (listed.has(o.orderNo)) continue;
      listed.add(o.orderNo);
      all.push(o);
    }
  }
  for (const o of carried) {
    if (listed.has(o.orderNo)) continue;
    if (o.lastScanAt == null || Date.parse(o.lastScanAt) < reliableFrom) continue;
    listed.add(o.orderNo);
    all.push(fromWeekOrder(o, names));
  }

  return {
    generatedAt: new Date(now).toISOString(),
    reliableFrom: new Date(reliableFrom).toISOString(),
    capacityEstimated: capacity.rateFrom == null || capacity.rateFrom < reliableDay,
    lastWeek: {
      year: lastW.year,
      week: lastW.week,
      weekStart: lastStart,
      weekEnd: lastEnd,
      reliable: lastStart >= reliableDay,
      capacityElements: capOf(lastStart),
      finishedElements: lastFinished,
      plannedElements,
      plannedOrders: planned.length,
      missedOrders,
      behind: lastFinished < plannedElements,
    },
    thisWeek: {
      year: thisW.year,
      week: thisW.week,
      weekStart: thisStart,
      weekEnd: thisEnd,
      reliable: thisStart >= reliableDay,
      capacityElements: thisCapacity,
      finishedElements: finished?.thisWeek ?? 0,
      remainingCapacityElements: remainingCap,
      loadElements,
      overCapacity: overCapacity(loadElements, remainingCap),
      late: lateKept.length,
      atRisk: riskKept.length,
      carriedOver: carried.length,
    },
    orders: all.slice(0, MAX_ORDERS),
    ordersTotal: all.length,
    leftOutUnreliable,
  };
}
