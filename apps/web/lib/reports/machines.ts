// The machines before assembly: Schirmer, KMW Svejser and KMW Buffer
// (docs/machine-data.md). One machine's day (state timeline, stops with
// reasons, hourly counters, the shifts and the running time outside them),
// stop reasons over a period, and the buffer now
// and over a day. SQL: rpt.machine_timeline, rpt.machine_counters,
// rpt.machine_stops, rpt.buffer_now, rpt.buffer_fill, rpt.buffer_waiting,
// rpt.order_part_paths, rpt.station_day.
//
// The SQL takes instants; the Copenhagen day bounds are computed here with
// lib/time, like rpt.station_timeline.

import { z } from "zod";
import type { Claims, Db } from "@/lib/db";
import { mainCounterOf } from "@/lib/derive";
import { runningOvertimeSeconds, shiftSpansOn } from "@/lib/machines/shift-day";
import { classifyElementType, elementTypeName as builtInTypeName } from "@/lib/orderdoc/element-types";
import { positionFor } from "@/lib/orderdoc/position";
import type { OrderPosition } from "@/lib/orderdoc/types";
import { loadCalendar } from "@/lib/readmodel/config";
import { rulesFromConfig } from "@/lib/readmodel/orderinfo";
import { elementBarcode, parseBarcode } from "@/lib/scans";
import { dayEnd, dayStart } from "@/lib/time";
import { getStationDetailRow } from "./stations";
import {
  clockSchema,
  daySchema,
  nowSchema,
  report,
  rows,
  stationNoSchema,
  type ReportContext,
} from "./shared";
import type {
  BufferDay,
  BufferFillPoint,
  BufferNow,
  BufferOrder,
  MachineCounterHour,
  MachineCounterTotal,
  MachineDay,
  MachineStateSpan,
  MachineStop,
  MachineStopReason,
  MachineStopsByStation,
  MachineStopsReport,
  OrderPartPath,
  Period,
} from "./types";

/** Danish names of the counters the gateways send (docs/machine-data.md §1). */
export const COUNTER_LABELS: Record<string, string> = {
  snit: "Dele skåret",
  lot: "Stænger",
  welds: "Svejsninger",
  welded: "Rammer svejst",
  released: "Frigivet",
  notarrived: "Ikke ankommet",
  ind: "Dele ind",
  ud: "Dele ud",
  element: "Hele elementer",
  einzel: "Enkeltdele ind",
  emne: "Emner",
};

export const counterLabel = (counter: string): string => COUNTER_LABELS[counter.toLowerCase()] ?? counter;

const MINUTE = 60_000;

// ---------------------------------------------------------------------------
// Pure pieces (tested on their own)
// ---------------------------------------------------------------------------

interface TimelineRaw {
  eventType: "running" | "stopped" | "stop";
  startAt: string;
  endAt: string | null;
  seconds: number | null;
  reason: string | null;
  category: string | null;
  planned: boolean | null;
}

/**
 * Running and stopped periods and stops, clipped to [from, to) and to `now`.
 * An open running or stopped period ends where the next period of the
 * station starts (rpt.machine_timeline does so too, also for a next period
 * outside the day), as deriveMachineStationDay does; one with no later
 * period ends at now (or at the end of the day, for a past day). Nothing is
 * drawn past now.
 */
export function clipMachineTimeline(
  raw: TimelineRaw[],
  from: number,
  to: number,
  now: number
): { states: MachineStateSpan[]; stops: MachineStop[] } {
  const states: MachineStateSpan[] = [];
  const stops: MachineStop[] = [];
  const limit = Math.min(to, Math.max(from, now));
  const periodStarts = raw
    .filter((r) => r.eventType !== "stop")
    .map((r) => Date.parse(r.startAt))
    .sort((a, b) => a - b);
  for (const r of raw) {
    const start = Date.parse(r.startAt);
    const next = r.eventType === "stop" ? undefined : periodStarts.find((s) => s > start);
    const open = r.endAt == null && next == null;
    const rawEnd = r.endAt != null ? Date.parse(r.endAt) : next != null ? Math.min(next, Math.max(start, now)) : limit;
    const s = Math.max(start, from);
    const e = Math.min(rawEnd, to);
    if (!(e > s)) continue;
    const span = { startAt: new Date(s).toISOString(), endAt: new Date(e).toISOString(), open: open && e >= limit };
    if (r.eventType === "stop") {
      stops.push({
        ...span,
        seconds: open ? null : (r.seconds ?? Math.round((rawEnd - start) / 1000)),
        reason: r.reason ?? "Ikke registreret",
        category: r.category ?? null,
        planned: r.planned ?? false,
      });
    } else {
      states.push({ ...span, state: r.eventType, seconds: Math.round((e - s) / 1000) });
    }
  }
  return { states, stops };
}

/** Sum of the clipped periods of one state; null without any period at all. */
export function stateSeconds(states: MachineStateSpan[], state: MachineStateSpan["state"]): number | null {
  if (states.length === 0) return null;
  return states.filter((s) => s.state === state).reduce((n, s) => n + s.seconds, 0);
}

/** The counter totals of a day, the main counter first, then by name. */
export function counterTotals(counters: MachineCounterHour[]): { totals: MachineCounterTotal[]; main: string | null } {
  const byCounter = new Map<string, MachineCounterTotal>();
  for (const c of counters) {
    const t = byCounter.get(c.counter) ?? { counter: c.counter, label: c.label, produced: 0, rejected: 0 };
    t.produced += c.produced;
    t.rejected += c.rejected;
    byCounter.set(c.counter, t);
  }
  // The same choice as the machine station day's count (lib/derive mainCounterOf).
  const mainName = mainCounterOf([...byCounter.keys()]);
  const totals = [...byCounter.values()].sort(
    (a, b) => Number(b.counter === mainName) - Number(a.counter === mainName) || a.counter.localeCompare(b.counter)
  );
  return { totals, main: mainName };
}

interface StopRaw {
  stationNo: number;
  name: string;
  kind: string;
  sortOrder: number | null;
  reason: string;
  category: string | null;
  planned: boolean;
  stops: number;
  seconds: number;
  longestSeconds: number | null;
}

/** Stop reasons grouped per machine, in station order, each machine's longest reason first. */
export function groupStops(period: Period, raw: StopRaw[]): MachineStopsReport {
  const stations: MachineStopsByStation[] = [];
  for (const r of raw) {
    let s = stations.find((x) => x.stationNo === r.stationNo);
    if (!s) {
      s = { stationNo: r.stationNo, name: r.name, kind: r.kind, stops: 0, seconds: 0, reasons: [] };
      stations.push(s);
    }
    const reason: MachineStopReason = {
      stationNo: r.stationNo,
      name: r.name,
      reason: r.reason,
      category: r.category,
      planned: r.planned,
      stops: r.stops,
      seconds: r.seconds,
      longestSeconds: r.longestSeconds,
    };
    s.reasons.push(reason);
    s.stops += r.stops;
    s.seconds += r.seconds;
  }
  for (const s of stations) s.reasons.sort((a, b) => b.seconds - a.seconds || a.reason.localeCompare(b.reason));
  return {
    period,
    stops: stations.reduce((n, s) => n + s.stops, 0),
    seconds: stations.reduce((n, s) => n + s.seconds, 0),
    stations,
  };
}

/** The buffer's day: the slots, the peak and the average fill. */
export function bufferDay(day: string, capacity: number | null, fill: BufferFillPoint[]): BufferDay {
  const percents = fill.map((f) => f.percentOccupied).filter((v): v is number => v != null);
  const elements = fill.map((f) => f.elements).filter((v): v is number => v != null);
  return {
    day,
    capacity,
    fill,
    peakElements: elements.length > 0 ? Math.max(...elements) : null,
    peakPercent: percents.length > 0 ? Math.max(...percents) : null,
    averagePercent:
      percents.length > 0 ? Math.round((percents.reduce((a, b) => a + b, 0) / percents.length) * 10) / 10 : null,
  };
}

// ---------------------------------------------------------------------------
// Reads inside a report transaction (the month report uses machineStopsOn)
// ---------------------------------------------------------------------------

export async function machineStopsOn(
  db: Db,
  from: string,
  to: string,
  stationNo: number | null
): Promise<MachineStopsReport> {
  const raw = await rows<StopRaw>(
    db,
    "select * from rpt.machine_stops($1::timestamptz, $2::timestamptz, $3::integer)",
    [new Date(dayStart(from)), new Date(dayEnd(to)), stationNo]
  );
  return groupStops({ from, to }, raw);
}

async function bufferFillOn(db: Db, day: string): Promise<BufferFillPoint[]> {
  return rows<BufferFillPoint>(db, "select * from rpt.buffer_fill($1::timestamptz, $2::timestamptz)", [
    new Date(dayStart(day)),
    new Date(dayEnd(day)),
  ]);
}

/** A path rpt.order_part_paths could not name: core.elements has a row only once the element is scanned at a station. */
export const partPathLacksLabel = (p: Pick<OrderPartPath, "position" | "elementTypeName">): boolean =>
  p.position == null || p.elementTypeName == null;

/**
 * Names the paths of elements not yet scanned at a station from the order's
 * own data: position, sub-position and piece from the barcode, the element
 * type from the position on the 3E list (the same rules the read model types
 * a scanned element with). What the read model already gave is kept. A
 * barcode of another order, or a position the list does not have, stays as it is.
 */
export function labelPartPaths(
  paths: OrderPartPath[],
  orderNo: number,
  positions: readonly OrderPosition[],
  types: { id: string; name: string; recognition: unknown; active: boolean }[]
): OrderPartPath[] {
  if (!paths.some(partPathLacksLabel)) return paths;
  const doc = { positions: positions.filter((p) => p != null && typeof p.number === "number") };
  const rules = rulesFromConfig(types);
  const names = new Map(types.map((t) => [t.id, t.name]));
  const labelled = paths.map((p) => {
    if (!partPathLacksLabel(p)) return p;
    let { position, subPosition, piece, elementTypeName: typeName } = p;
    if (position == null) {
      // Events derived before position-first labels were turned around carry them as they came.
      const parts = parseBarcode(elementBarcode(p.barcode, orderNo));
      if (!parts || parts.orderNo !== orderNo) return p;
      ({ position, subPosition, piece } = parts);
    }
    if (typeName == null) {
      const line = positionFor(doc, position, subPosition ?? 1);
      if (line) {
        const id = classifyElementType({ fields: Array.isArray(line.fields) ? line.fields : [] }, rules);
        typeName = names.get(id) ?? builtInTypeName(id);
      }
    }
    return { ...p, position, subPosition, piece, elementTypeName: typeName };
  });
  // The SQL sorted the unnamed ones last: by position again, the rest as it came.
  const key = (v: number | null) => v ?? Number.MAX_SAFE_INTEGER;
  return labelled
    .map((p, i) => ({ p, i }))
    .sort(
      (a, b) =>
        key(a.p.position) - key(b.p.position) ||
        key(a.p.subPosition) - key(b.p.subPosition) ||
        key(a.p.piece) - key(b.p.piece) ||
        a.i - b.i
    )
    .map((x) => x.p);
}

type PartPathRaw = Omit<OrderPartPath, "bufferSeconds">;

/** The part path of one order. `now` ends the time in the buffer of a part still in it. */
export async function partPathsOn(db: Db, orderNo: number, now: number): Promise<OrderPartPath[]> {
  const raw = await rows<PartPathRaw>(db, "select * from rpt.order_part_paths($1::integer)", [orderNo]);
  return raw.map((p) => {
    const inAt = p.bufferInAt ? Date.parse(p.bufferInAt) : null;
    const outAt = p.bufferOutAt ? Date.parse(p.bufferOutAt) : p.bufferOpen > 0 ? now : null;
    return {
      ...p,
      bufferSeconds: inAt != null && outAt != null && outAt >= inAt ? Math.round((outAt - inAt) / 1000) : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Wrappers
// ---------------------------------------------------------------------------

export const machineDayParams = z.object({
  stationNo: stationNoSchema,
  day: daySchema,
  now: nowSchema,
  clock: clockSchema,
});

async function machineDayOn(
  db: Db,
  ctx: ReportContext,
  p: z.output<typeof machineDayParams>
): Promise<MachineDay> {
  const from = dayStart(p.day);
  const to = dayEnd(p.day);
  const station = await getStationDetailRow(db, ctx, p.stationNo, p.day);
  const timelineRaw = await rows<TimelineRaw>(
    db,
    "select * from rpt.machine_timeline($1::integer, $2::timestamptz, $3::timestamptz)",
    [p.stationNo, new Date(from), new Date(to)]
  );
  const { states, stops } = clipMachineTimeline(timelineRaw, from, to, p.now);
  const countersRaw = await rows<Omit<MachineCounterHour, "label">>(
    db,
    "select * from rpt.machine_counters($1::integer, $2::timestamptz, $3::timestamptz)",
    [p.stationNo, new Date(from), new Date(to)]
  );
  const counters = countersRaw.map((c) => ({ ...c, label: counterLabel(c.counter) }));
  const { totals, main } = counterTotals(counters);
  const stopReasons = (await machineStopsOn(db, p.day, p.day, p.stationNo)).stations.flatMap((s) => s.reasons);
  const calendar = await loadCalendar(db);

  let buffer: BufferDay | null = null;
  if (station.kind === "buffer") {
    buffer = bufferDay(p.day, ctx.settings.bufferCapacity ?? null, await bufferFillOn(db, p.day));
  }

  return {
    clock: ctx.clock,
    day: p.day,
    station,
    states,
    runningSeconds: stateSeconds(states, "running"),
    stoppedSeconds: stateSeconds(states, "stopped"),
    shifts: shiftSpansOn(p.day, calendar),
    overtimeSeconds: runningOvertimeSeconds(states, calendar),
    stops,
    stopReasons,
    counters,
    counterTotals: totals,
    mainCounter: main,
    buffer,
  };
}

/**
 * One machine or the buffer on one day: its station row, running and stopped
 * periods, stops with reasons, hourly counters and, for the buffer, the fill
 * level over the day against the capacity. Any role.
 */
export async function getMachineDay(claims: Claims, params: z.input<typeof machineDayParams>): Promise<MachineDay> {
  const p = machineDayParams.parse(params);
  return report(claims, p.clock, (db, ctx) => machineDayOn(db, ctx, p));
}

export const machineStopsParams = z
  .object({ from: daySchema, to: daySchema, stationNo: stationNoSchema.optional() })
  .refine((p) => p.from <= p.to, "from must not be after to");

/** Registered stops per machine and reason over a period, the longest first. Any role. */
export async function getMachineStops(
  claims: Claims,
  params: z.input<typeof machineStopsParams>
): Promise<MachineStopsReport> {
  const p = machineStopsParams.parse(params);
  return report(claims, undefined, (db) => machineStopsOn(db, p.from, p.to, p.stationNo ?? null));
}

export const bufferNowParams = z.object({
  now: nowSchema,
  /** The longest-waiting orders to list. */
  limit: z.number().int().min(1).max(200).default(20),
});

type BufferNowRaw = Omit<BufferNow, "hasData" | "capacityPercent" | "waiting" | "waitingTotal">;

interface BufferOrderRaw extends BufferOrder {
  totalOrders: number;
}

/**
 * The buffer now: the newest fill level (5-minute slots) against the
 * capacity, parts over 4 and 24 hours, and the orders waiting longest. Any role.
 */
export async function getBufferNow(claims: Claims, params: z.input<typeof bufferNowParams>): Promise<BufferNow> {
  const p = bufferNowParams.parse(params);
  return report(claims, undefined, async (db) => {
    const [now] = await rows<BufferNowRaw>(db, "select * from rpt.buffer_now($1::timestamptz)", [new Date(p.now)]);
    const waitingRaw = await rows<BufferOrderRaw>(db, "select * from rpt.buffer_waiting($1::timestamptz, $2::integer)", [
      new Date(p.now),
      p.limit,
    ]);
    const waiting: BufferOrder[] = waitingRaw.map((row) => {
      const { totalOrders, ...o } = row;
      void totalOrders;
      return o;
    });
    const capacity = now?.capacity ?? null;
    const elements = now?.elements ?? null;
    return {
      ...now,
      hasData: now?.at != null || waiting.length > 0,
      capacity,
      capacityPercent: capacity != null && capacity > 0 && elements != null ? Math.round((elements / capacity) * 100) : null,
      waiting,
      waitingTotal: waitingRaw[0]?.totalOrders ?? 0,
    };
  });
}

export const bufferDayParams = z.object({ day: daySchema });

/** The buffer's fill level over one day against its capacity. Any role. */
export async function getBufferDay(claims: Claims, params: z.input<typeof bufferDayParams>): Promise<BufferDay> {
  const p = bufferDayParams.parse(params);
  return report(claims, undefined, async (db, ctx) =>
    bufferDay(p.day, ctx.settings.bufferCapacity ?? null, await bufferFillOn(db, p.day))
  );
}

/** Minutes as whole seconds, for the oldest part in the buffer. */
export const minutesToSeconds = (minutes: number | null | undefined): number | null =>
  minutes == null ? null : Math.round((minutes * MINUTE) / 1000);
