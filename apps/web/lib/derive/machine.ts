// Machine data in the read model (docs/machine-data.md §3 to §5). Pure.
//
//   deriveMachineEvents      raw machine rows to core.machine_events rows (§3)
//   orderMachine             an order's machine events to the spans its steps
//                            1 to 4 are cut from (§4; order.ts does the cut)
//   deriveMachineStationDay  one machine station, one Copenhagen day, to a
//                            core.station_day_facts row (§5)
//
// Times in are epoch ms (null: unknown); rows out carry ISO strings, as every
// other derive row.

import { elementBarcode } from "@/lib/scans";
import { dayEnd, dayStart } from "@/lib/time";
import { shiftBlocksOn } from "./calendar";
import { median } from "./station";
import {
  DEFAULT_PARAMS,
  MIN_REAL_ORDER_NO,
  type DeriveContext,
  type LocalDay,
  type MachineEventRow,
  type MachineName,
  type MachineStationKind,
  type OrderMachineEvent,
  type StationDayFactsRow,
  type StationGap,
} from "./types";

const iso = (ms: number) => new Date(ms).toISOString();
const sum = (values: number[]) => values.reduce((t, v) => t + v, 0);
const seconds = (ms: number) => Math.round(ms / 1000);
const finite = (n: number | null | undefined): n is number => n != null && Number.isFinite(n);

// ---------------------------------------------------------------------------
// Inputs: raw.* rows (times epoch ms, UTC instants)
// ---------------------------------------------------------------------------

/** A config.stations row of kind machine or buffer. */
export interface MachineStation {
  stationNo: number;
  name: string;
  kind: MachineStationKind;
  opticloudMachineId: string | null;
}

export interface RawSchirmerPart {
  partId: string;
  elementBarcode: string | null;
  orderNo: number | null;
  commission: string | null;
  lot: string | null;
  barNo: number | null;
  partNo: number | null;
  lengthMm: number | null;
  labelTime: number | null;
  machineId: string | null;
}

export interface RawKmwFrame {
  frameKey: string;
  result: string | null;
  welded: boolean | null;
  elementBarcode: string | null;
  orderNo: number | null;
  weldStart: number | null;
  heatSec: number | null;
  pressSec: number | null;
  leftWelder: number | null;
  waitSec: number | null;
  bufferInfeed: number | null;
  cleanerSec: number | null;
  totalSec: number | null;
  note: string | null;
  machineId: string | null;
}

export interface RawKmwPart {
  partKey: string;
  elementBarcode: string | null;
  orderNo: number | null;
  partType: string | null;
  status: string | null;
  enteredBuffer: number | null;
  leftBuffer: number | null;
  station: number | null;
  bufferMinutes: number | null;
  path: string | null;
  machineId: string | null;
}

export interface RawKmwBufferSlot {
  slotTime: number;
  percentOccupied: number | null;
  freeCompartments: number | null;
  parts: number | null;
  elements: number | null;
  orders: number | null;
  oldestPartMinutes: number | null;
  oldestOrderNo: number | null;
  partsOver4h: number | null;
  partsOver24h: number | null;
  machineId: string | null;
}

export interface RawMachineState {
  machineId: string;
  startAt: number;
  endAt: number | null;
  state: "running" | "stopped";
}

export interface RawMachineStop {
  stopId: string;
  machineId: string;
  startAt: number;
  endAt: number | null;
  reason: string | null;
  categoryName: string | null;
  isPlanned: boolean | null;
  durationSeconds: number | null;
}

export interface RawCounterHour {
  machineId: string;
  counter: string;
  hourStart: number;
  produced: number;
  rejected: number;
}

export interface RawMachineRun {
  runKey: string;
  machineId: string;
  orderNumber: string;
  startAt: number;
  endAt: number | null;
  counters: { name?: string | null; produced?: number | null; rejected?: number | null }[];
}

export interface RawMachineData {
  schirmerParts: RawSchirmerPart[];
  kmwFrames: RawKmwFrame[];
  kmwParts: RawKmwPart[];
  kmwBuffer: RawKmwBufferSlot[];
  states: RawMachineState[];
  stops: RawMachineStop[];
  counterHours: RawCounterHour[];
  runs: RawMachineRun[];
}

export const EMPTY_RAW_MACHINE_DATA: RawMachineData = {
  schirmerParts: [],
  kmwFrames: [],
  kmwParts: [],
  kmwBuffer: [],
  states: [],
  stops: [],
  counterHours: [],
  runs: [],
};

// ---------------------------------------------------------------------------
// Which machine a station is
// ---------------------------------------------------------------------------

/**
 * The machine name of a station: kind buffer is the buffer; else by its name
 * (Schirmer, KMW: the welder). Null for a machine it cannot place: its events
 * are not stored (core.machine_events allows the four names only).
 */
export function machineOf(station: Pick<MachineStation, "name" | "kind">): MachineName | null {
  if (station.kind === "buffer") return "buffer";
  const name = station.name.toLowerCase();
  if (name.includes("schirmer")) return "schirmer";
  if (name.includes("kmw")) return "kmw_welding";
  return null;
}

/**
 * The station a machine's rows go to: the one with the row's OpticCloud id.
 * A gateway list row without a known id goes to the station the list's other
 * rows name by id (the one most of them name), else the first station of that
 * machine. So a second station of the same name (the old OptiCloud machine
 * "KMW" added as a station is also `kmw_welding`) never takes KMW Svejser's
 * frames just because its station number is lower.
 */
function stationResolver(stations: MachineStation[], raw?: RawMachineData) {
  const byId = new Map<string, MachineStation>();
  const byMachine = new Map<MachineName, MachineStation>();
  for (const s of [...stations].sort((a, b) => a.stationNo - b.stationNo)) {
    const id = s.opticloudMachineId?.trim().toLowerCase();
    if (id) byId.set(id, s);
    const m = machineOf(s);
    if (m && !byMachine.has(m)) byMachine.set(m, s);
  }
  const home = new Map<MachineName, number>();
  if (raw) {
    const lists: [MachineName, { machineId: string | null }[]][] = [
      ["schirmer", raw.schirmerParts],
      ["kmw_welding", raw.kmwFrames],
      ["buffer", [...raw.kmwParts, ...raw.kmwBuffer]],
    ];
    for (const [machine, rows] of lists) {
      const votes = new Map<number, number>();
      for (const r of rows) {
        const s = r.machineId ? byId.get(r.machineId.trim().toLowerCase()) : undefined;
        if (s && machineOf(s) === machine) votes.set(s.stationNo, (votes.get(s.stationNo) ?? 0) + 1);
      }
      const best = [...votes].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
      if (best) home.set(machine, best[0]);
    }
  }
  return {
    /** For the gateways' lists: the machine is known from the list. */
    forList(machine: MachineName, machineId: string | null): number | null {
      const own = machineId ? byId.get(machineId.trim().toLowerCase()) : undefined;
      if (own) return own.stationNo;
      const listMachine = machine === "kmw_corner_cleaning" ? "kmw_welding" : machine;
      return home.get(listMachine) ?? byMachine.get(listMachine)?.stationNo ?? null;
    },
    /** For the machine API: by OptiCloud machine id only. */
    forMachineId(machineId: string): { stationNo: number; machine: MachineName } | null {
      const s = byId.get(machineId.trim().toLowerCase());
      const m = s ? machineOf(s) : null;
      return s && m ? { stationNo: s.stationNo, machine: m } : null;
    },
  };
}

// ---------------------------------------------------------------------------
// §3: raw rows to core.machine_events
// ---------------------------------------------------------------------------

const durationOf = (start: number, end: number | null) => (end != null && end >= start ? seconds(end - start) : null);
const num = (v: number | null | undefined) => (finite(v) ? Number(v) : null);

/**
 * Every machine event the raw rows make (docs/machine-data.md §3), by
 * source_id. Rows with no usable time are skipped. Machine API rows of a
 * machine with no station (or a station derive cannot place) are skipped.
 * Test orders (below MIN_REAL_ORDER_NO) are kept with their number.
 */
export function deriveMachineEvents(raw: RawMachineData, stations: MachineStation[]): MachineEventRow[] {
  const resolve = stationResolver(stations, raw);
  const out = new Map<string, MachineEventRow>();
  const add = (row: MachineEventRow) => out.set(row.sourceId, row);
  const base = {
    durationSeconds: null,
    orderNo: null,
    barcode: null,
    batchId: null,
    value: null,
    payload: null,
    endedAt: null,
  } satisfies Partial<MachineEventRow>;

  for (const p of raw.schirmerParts) {
    if (p.labelTime == null) continue;
    add({
      ...base,
      machine: "schirmer",
      stationNo: resolve.forList("schirmer", p.machineId),
      eventType: "part",
      eventAt: iso(p.labelTime),
      orderNo: p.orderNo,
      barcode: elementBarcode(p.elementBarcode, p.orderNo),
      value: num(p.lengthMm),
      payload: { lot: p.lot, barNo: p.barNo, partNo: p.partNo, commission: p.commission },
      sourceId: `sp:${p.partId}`,
    });
  }

  for (const f of raw.kmwFrames) {
    const start =
      f.weldStart ?? (f.leftWelder != null && finite(f.totalSec) ? f.leftWelder - Number(f.totalSec) * 1000 : null);
    if (start != null) {
      add({
        ...base,
        machine: "kmw_welding",
        stationNo: resolve.forList("kmw_welding", f.machineId),
        eventType: "run",
        eventAt: iso(start),
        endedAt: f.leftWelder != null ? iso(f.leftWelder) : null,
        durationSeconds: durationOf(start, f.leftWelder),
        orderNo: f.orderNo,
        barcode: elementBarcode(f.elementBarcode, f.orderNo),
        value: num(f.totalSec),
        payload: {
          result: f.result,
          welded: f.welded,
          heatSec: num(f.heatSec),
          pressSec: num(f.pressSec),
          waitSec: num(f.waitSec),
          note: f.note,
        },
        sourceId: `kf:${f.frameKey}`,
      });
    }
    if (finite(f.cleanerSec) && f.leftWelder != null) {
      add({
        ...base,
        machine: "kmw_corner_cleaning",
        stationNo: resolve.forList("kmw_corner_cleaning", f.machineId),
        eventType: "run",
        eventAt: iso(f.leftWelder),
        endedAt: f.bufferInfeed != null ? iso(f.bufferInfeed) : null,
        durationSeconds: durationOf(f.leftWelder, f.bufferInfeed),
        orderNo: f.orderNo,
        barcode: elementBarcode(f.elementBarcode, f.orderNo),
        value: Number(f.cleanerSec),
        sourceId: `kc:${f.frameKey}`,
      });
    }
  }

  for (const p of raw.kmwParts) {
    if (p.enteredBuffer == null) continue;
    add({
      ...base,
      machine: "buffer",
      stationNo: resolve.forList("buffer", p.machineId),
      eventType: "run",
      eventAt: iso(p.enteredBuffer),
      endedAt: p.leftBuffer != null ? iso(p.leftBuffer) : null,
      durationSeconds: durationOf(p.enteredBuffer, p.leftBuffer),
      orderNo: p.orderNo,
      barcode: elementBarcode(p.elementBarcode, p.orderNo),
      value: num(p.bufferMinutes),
      payload: { station: p.station, status: p.status, path: p.path, partType: p.partType },
      sourceId: `kp:${p.partKey}`,
    });
  }

  for (const b of raw.kmwBuffer) {
    add({
      ...base,
      machine: "buffer",
      stationNo: resolve.forList("buffer", b.machineId),
      eventType: "fill_level",
      eventAt: iso(b.slotTime),
      value: num(b.percentOccupied),
      payload: {
        freeCompartments: b.freeCompartments,
        parts: b.parts,
        elements: b.elements,
        orders: b.orders,
        oldestPartMinutes: num(b.oldestPartMinutes),
        oldestOrderNo: b.oldestOrderNo,
        partsOver4h: b.partsOver4h,
        partsOver24h: b.partsOver24h,
      },
      sourceId: `kb:${iso(b.slotTime)}`,
    });
  }

  for (const s of raw.states) {
    const at = resolve.forMachineId(s.machineId);
    if (!at) continue;
    add({
      ...base,
      machine: at.machine,
      stationNo: at.stationNo,
      eventType: s.state,
      eventAt: iso(s.startAt),
      endedAt: s.endAt != null ? iso(s.endAt) : null,
      durationSeconds: durationOf(s.startAt, s.endAt),
      sourceId: `ms:${s.machineId}:${iso(s.startAt)}`,
    });
  }

  for (const s of raw.stops) {
    const at = resolve.forMachineId(s.machineId);
    if (!at) continue;
    add({
      ...base,
      machine: at.machine,
      stationNo: at.stationNo,
      eventType: "stop",
      eventAt: iso(s.startAt),
      endedAt: s.endAt != null ? iso(s.endAt) : null,
      durationSeconds: s.durationSeconds ?? durationOf(s.startAt, s.endAt),
      value: s.durationSeconds ?? durationOf(s.startAt, s.endAt),
      payload: { reason: s.reason, category: s.categoryName, planned: s.isPlanned },
      sourceId: `st:${s.stopId}`,
    });
  }

  for (const c of raw.counterHours) {
    const at = resolve.forMachineId(c.machineId);
    if (!at) continue;
    add({
      ...base,
      machine: at.machine,
      stationNo: at.stationNo,
      eventType: "counter_hour",
      eventAt: iso(c.hourStart),
      endedAt: iso(c.hourStart + 3_600_000),
      durationSeconds: 3600,
      value: c.produced,
      payload: { counter: c.counter, rejected: c.rejected },
      sourceId: `ch:${c.machineId}:${c.counter}:${iso(c.hourStart)}`,
    });
  }

  for (const r of raw.runs) {
    const at = resolve.forMachineId(r.machineId);
    if (!at) continue;
    const counters = Array.isArray(r.counters) ? r.counters : [];
    // Schirmer counts cut parts in "snit"; elsewhere the first counter.
    const main =
      counters.find((c) => (c.name ?? "").toLowerCase() === (at.machine === "schirmer" ? "snit" : "")) ?? counters[0];
    add({
      ...base,
      machine: at.machine,
      stationNo: at.stationNo,
      eventType: "run",
      eventAt: iso(r.startAt),
      endedAt: r.endAt != null ? iso(r.endAt) : null,
      durationSeconds: durationOf(r.startAt, r.endAt),
      value: num(main?.produced ?? null),
      payload: { lot: r.orderNumber, counters },
      sourceId: `run:${r.runKey}`,
    });
  }

  return [...out.values()].sort((a, b) => a.eventAt.localeCompare(b.eventAt) || a.sourceId.localeCompare(b.sourceId));
}

/** What a machine event is, from its source_id prefix (docs/machine-data.md §3). */
export type MachineEventOrigin =
  | "schirmer_part"
  | "kmw_frame"
  | "kmw_cleaning"
  | "buffer_part"
  | "buffer_fill"
  | "state"
  | "stop"
  | "counter_hour"
  | "order_run";

const ORIGINS: Record<string, MachineEventOrigin> = {
  sp: "schirmer_part",
  kf: "kmw_frame",
  kc: "kmw_cleaning",
  kp: "buffer_part",
  kb: "buffer_fill",
  ms: "state",
  st: "stop",
  ch: "counter_hour",
  run: "order_run",
};

export function originOf(sourceId: string): MachineEventOrigin | null {
  return ORIGINS[sourceId.slice(0, sourceId.indexOf(":"))] ?? null;
}

// ---------------------------------------------------------------------------
// §4: an order's machine spans
// ---------------------------------------------------------------------------

/** A span [s, e) in epoch ms. */
export type Span = [number, number];

/**
 * The longest a Schirmer part is taken to have been cut for before its label
 * was printed (docs/machine-data.md §4). The label is the only time the
 * machine gives, so the cut is counted back from it.
 */
export const SCHIRMER_CUT_CAP_SECONDS = 300;

/** One Schirmer label: when it was printed, and the label before it on the machine (any order). */
export interface SchirmerLabel {
  at: number;
  /** Null: no earlier label is known. */
  previousAt: number | null;
}

/**
 * The time one part was cut in: from the previous label on the machine (any
 * order) to its own label, at most SCHIRMER_CUT_CAP_SECONDS. With no earlier
 * label, the cap.
 */
export function schirmerCutSpan(label: SchirmerLabel): Span {
  const cap = SCHIRMER_CUT_CAP_SECONDS * 1000;
  const gap = label.previousAt != null && label.previousAt <= label.at ? label.at - label.previousAt : cap;
  return [label.at - Math.min(gap, cap), label.at];
}

/** Schirmer work on some parts: their cut spans, overlapping and touching ones as one, oldest first. */
export function schirmerCuts(labels: SchirmerLabel[]): Span[] {
  return union(labels.map(schirmerCutSpan));
}

const isSchirmerPart = (e: OrderMachineEvent) => e.machine === "schirmer" && e.eventType === "part";

/**
 * Gives every Schirmer part that carries no `previousAt` the latest earlier
 * label among the events handed in (any order, test orders too). A part that
 * has one, also null, keeps it. So a caller either hands in the machine's
 * whole label sequence, or says what came before each label.
 */
export function withPreviousLabels(events: OrderMachineEvent[]): OrderMachineEvent[] {
  if (!events.some((e) => isSchirmerPart(e) && e.previousAt === undefined)) return events;
  const times = [...new Set(events.filter(isSchirmerPart).map((e) => Date.parse(e.eventAt)))].sort((a, b) => a - b);
  const before = new Map(times.map((t, i) => [t, i > 0 ? times[i - 1] : null]));
  return events.map((e) => {
    if (!isSchirmerPart(e) || e.previousAt !== undefined) return e;
    const previous = before.get(Date.parse(e.eventAt)) ?? null;
    return { ...e, previousAt: previous != null ? iso(previous) : null };
  });
}

/** What steps 1 to 4 of one order are cut from. Null fields: no such events. */
export interface OrderMachine {
  /**
   * The first machine event: where lead time starts when it is earlier than
   * the scans. For a Schirmer part that is the start of its cut, not its label.
   */
  firstAt: number;
  lastAt: number;
  /** From the start of the first cut to the last Schirmer label. */
  schirmer: Span | null;
  /** The cut spans of the order's parts (schirmerCuts): Schirmer work. The rest of `schirmer` is waiting. */
  schirmerCuts: Span[];
  /** KMW welding and corner cleaning runs, each [start, end]. */
  kmwRuns: Span[];
  /** First welding start; last corner cleaning end, else last welding end. */
  kmw: Span | null;
  /** Buffer runs [entered, left], an open one to `now`. */
  bufferRuns: Span[];
  /** First entered; last left, null while a part is still in. */
  buffer: { start: number; end: number | null } | null;
}

/** The events of the order route: Schirmer parts, KMW runs, buffer runs. */
function isRouteEvent(e: OrderMachineEvent): boolean {
  return (
    (e.machine === "schirmer" && e.eventType === "part") ||
    (e.eventType === "run" && (e.machine === "kmw_welding" || e.machine === "kmw_corner_cleaning" || e.machine === "buffer"))
  );
}

/** Machine events grouped by real order (MIN_REAL_ORDER_NO and up), route events only. */
export function machineEventsByOrder(events: OrderMachineEvent[]): Map<number, OrderMachineEvent[]> {
  const byOrder = new Map<number, OrderMachineEvent[]>();
  for (const e of events) {
    if (e.orderNo == null || e.orderNo < MIN_REAL_ORDER_NO || !isRouteEvent(e)) continue;
    const list = byOrder.get(e.orderNo);
    if (list) list.push(e);
    else byOrder.set(e.orderNo, [e]);
  }
  return byOrder;
}

/**
 * The spans of one order's route events. Null with none. A Schirmer part
 * without `previousAt` is measured against the other labels handed in.
 */
export function orderMachine(events: OrderMachineEvent[], now: number): OrderMachine | null {
  const route = withPreviousLabels(events).filter(isRouteEvent);
  if (route.length === 0) return null;
  const t = (v: string) => Date.parse(v);
  const labels = route.filter((e) => e.machine === "schirmer").map((e) => t(e.eventAt));
  const cuts = schirmerCuts(
    route
      .filter((e) => e.machine === "schirmer")
      .map((e) => ({ at: t(e.eventAt), previousAt: e.previousAt != null ? t(e.previousAt) : null }))
  );
  const welds = route.filter((e) => e.machine === "kmw_welding");
  const cleans = route.filter((e) => e.machine === "kmw_corner_cleaning");
  const parts = route.filter((e) => e.machine === "buffer");

  const runSpan = (e: OrderMachineEvent): Span => {
    const s = t(e.eventAt);
    return [s, e.endedAt != null ? Math.max(s, t(e.endedAt)) : s];
  };
  const kmwRuns = [...welds, ...cleans].map(runSpan);
  let kmw: Span | null = null;
  if (welds.length > 0) {
    const start = Math.min(...welds.map((e) => t(e.eventAt)));
    const ends = (cleans.length > 0 ? cleans : welds).map((e) => runSpan(e)[1]);
    kmw = [start, Math.max(start, ...ends)];
  }
  const bufferRuns = parts.map((e): Span => {
    const s = t(e.eventAt);
    return [s, e.endedAt != null ? Math.max(s, t(e.endedAt)) : Math.max(s, now)];
  });
  const buffer =
    parts.length > 0
      ? {
          start: Math.min(...parts.map((e) => t(e.eventAt))),
          end: parts.some((e) => e.endedAt == null) ? null : Math.max(...parts.map((e) => t(e.endedAt as string))),
        }
      : null;

  const instants = route.flatMap((e) => [t(e.eventAt), ...(e.endedAt != null ? [t(e.endedAt)] : [])]);
  // A label is the end of its cut: the order's work began where the cut did.
  const firstCut = cuts.length > 0 ? cuts[0][0] : Infinity;
  return {
    firstAt: Math.min(firstCut, ...route.map((e) => t(e.eventAt))),
    lastAt: Math.max(...instants),
    schirmer: labels.length > 0 ? [Math.min(firstCut, ...labels), Math.max(...labels)] : null,
    schirmerCuts: cuts,
    kmwRuns,
    kmw,
    bufferRuns,
    buffer,
  };
}

// ---------------------------------------------------------------------------
// §5: machine station days
// ---------------------------------------------------------------------------

function union(spans: Span[]): Span[] {
  const sorted = spans.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  const out: Span[] = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

function clip(spans: Span[], from: number, to: number): Span[] {
  return spans.map(([s, e]): Span => [Math.max(s, from), Math.min(e, to)]).filter(([s, e]) => e > s);
}

const length = (spans: Span[]) => sum(spans.map(([s, e]) => e - s));

/** The counter a machine is counted and charted by, in this order of preference (docs/machine-data.md §1). */
export const MAIN_COUNTERS = ["snit", "welds", "welded", "ud", "element", "emne"];

/** The main counter among these names: the first of MAIN_COUNTERS, else the first by name. Null with none. */
export function mainCounterOf(names: string[]): string | null {
  const preferred = MAIN_COUNTERS.map((m) => names.find((n) => n.toLowerCase() === m)).find((n) => n != null);
  return preferred ?? [...names].sort()[0] ?? null;
}

/** The counter name of a counter_hour event (payload.counter), or null. */
function counterName(e: MachineEventRow): string | null {
  const c = (e.payload as { counter?: unknown } | null)?.counter;
  return typeof c === "string" && c !== "" ? c : null;
}

/**
 * One machine station, one Copenhagen day (docs/machine-data.md §5). `events`
 * are the station's machine events that touch the day (more do no harm: they
 * are filtered here). Null when no event of the station touches the day, or
 * when nothing went through, the machine did not run, stood still for no
 * stretch in the shifts and no part waits in it (only hourly counters, fill
 * levels or stops that day): delete the stored row then.
 *
 *   count_through     Schirmer: parts labelled. Welder: frames that left the
 *                     welder. Buffer: parts that left the buffer. A machine
 *                     (not the buffer) with none of its list rows that day:
 *                     the day's sum of its main counter (counter_hour, see
 *                     MAIN_COUNTERS), e.g. the old OptiCloud machine "KMW",
 *                     which is named kmw_welding but sends no frames.
 *   time per piece    Schirmer, and a machine counted by its counter: running
 *                     seconds / count (median = mean). Welder: median
 *                     total_sec. Buffer: median dwell (buffer_minutes * 60).
 *                     Machine time: the working twin is the same figure.
 *
 * A station derive cannot name (machineOf null) gets no row: none of its
 * events are stored (core.machine_events holds the four names only).
 *   busy              running periods (an open one runs to the next state, or now).
 *   gaps              stopped periods inside the shifts.
 */
export function deriveMachineStationDay(
  station: MachineStation,
  localDay: LocalDay,
  events: MachineEventRow[],
  ctx: Pick<DeriveContext, "now" | "calendar" | "params">
): StationDayFactsRow | null {
  const params = { ...DEFAULT_PARAMS, ...ctx.params };
  const machine = machineOf(station);
  if (machine == null) return null;
  const from = dayStart(localDay);
  const to = dayEnd(localDay);
  const cutoff = Math.min(to, Math.max(from, ctx.now));
  const inDay = (ms: number) => ms >= from && ms < to;
  const t = (v: string) => Date.parse(v);

  const mine = events.filter((e) => e.stationNo === station.stationNo);
  // States: an open period ends where the next one of the station starts, or now.
  const states = mine
    .filter((e) => e.eventType === "running" || e.eventType === "stopped")
    .sort((a, b) => t(a.eventAt) - t(b.eventAt));
  const stateSpans = states.map((e, i) => {
    const s = t(e.eventAt);
    const next = states[i + 1];
    const end = e.endedAt != null ? t(e.endedAt) : next ? t(next.eventAt) : Math.max(s, ctx.now);
    return { type: e.eventType, span: [s, Math.max(s, end)] as Span };
  });
  const touches = (s: number, e: number | null) => s < to && (e ?? s) >= from;
  const touchingDay = mine.filter((e) => {
    if (e.eventType === "running" || e.eventType === "stopped") return false;
    return touches(t(e.eventAt), e.endedAt != null ? t(e.endedAt) : e.eventType === "run" ? Math.max(t(e.eventAt), ctx.now) : null);
  });
  const statesInDay = stateSpans.filter((s) => s.span[0] < cutoff && s.span[1] > from);
  if (touchingDay.length === 0 && statesInDay.length === 0) return null;

  // Pieces through.
  const origin = (e: MachineEventRow) => originOf(e.sourceId);
  let through: MachineEventRow[] = [];
  let durations: number[] = [];
  let openCount = 0;
  /** Count from the main counter, when the machine's list gave nothing that day. */
  let counted: number | null = null;
  const shifts = shiftBlocksOn(localDay, ctx.calendar).map(([s, e]): Span => [s, e]);
  const observedShifts = clip(shifts, from, cutoff);
  const busy = union(clip(statesInDay.filter((s) => s.type === "running").map((s) => s.span), from, cutoff));
  const busyInShift = observedShifts.flatMap(([s, e]) => clip(busy, s, e));

  if (machine === "schirmer") {
    through = mine.filter((e) => origin(e) === "schirmer_part" && inDay(t(e.eventAt)));
    if (through.length > 0 && busy.length > 0) durations = [Math.round(length(busy) / 1000 / through.length)];
  } else if (machine === "buffer") {
    const parts = mine.filter((e) => origin(e) === "buffer_part");
    through = parts.filter((e) => e.endedAt != null && inDay(t(e.endedAt)));
    durations = through.map((e) =>
      finite(e.value) ? Math.round(Number(e.value) * 60) : seconds(t(e.endedAt as string) - t(e.eventAt))
    );
    openCount = parts.filter((e) => e.endedAt == null && t(e.eventAt) < cutoff).length;
  } else {
    through = mine.filter((e) => origin(e) === "kmw_frame" && e.endedAt != null && inDay(t(e.endedAt)));
    durations = through.map((e) =>
      finite(e.value) ? Math.round(Number(e.value)) : seconds(t(e.endedAt as string) - t(e.eventAt))
    );
  }
  if (machine !== "buffer" && through.length === 0) {
    const hours = mine.filter((e) => e.eventType === "counter_hour" && inDay(t(e.eventAt)) && counterName(e) != null);
    const main = mainCounterOf([...new Set(hours.map((e) => counterName(e) as string))]);
    const total = sum(hours.filter((e) => counterName(e) === main && finite(e.value)).map((e) => Number(e.value)));
    if (total > 0) {
      counted = Math.round(total);
      durations = busy.length > 0 ? [Math.round(length(busy) / 1000 / counted)] : [];
    }
  }
  const countThrough = counted ?? through.length;
  const byRunning = machine === "schirmer" || counted != null;

  // Stood still: the stopped periods inside the shifts.
  const stopped = union(clip(statesInDay.filter((s) => s.type === "stopped").map((s) => s.span), from, cutoff));
  const stoppedInShift = union(observedShifts.flatMap(([s, e]) => clip(stopped, s, e)));
  const gaps: StationGap[] = stoppedInShift
    .filter(([s, e]) => e - s >= params.gapFloorSeconds * 1000)
    .map(([s, e]) => ({ startAt: iso(s), endAt: iso(e), seconds: seconds(e - s) }));
  const hasStates = statesInDay.length > 0;
  // Nothing through, nothing running, no standstill and nothing waiting in the
  // buffer: no row, so the day reads "Ingen data endnu", never "Normal".
  if (countThrough === 0 && busy.length === 0 && gaps.length === 0 && openCount === 0) return null;

  // First and last machine event inside the day (not the hourly counters or the fill level).
  const instants = mine
    .filter((e) => e.eventType !== "counter_hour" && e.eventType !== "fill_level")
    .flatMap((e) => [t(e.eventAt), ...(e.endedAt != null ? [t(e.endedAt)] : [])])
    .filter((ms) => inDay(ms) && ms <= Math.max(cutoff, from));

  const perPiece = median(durations);
  const mean = durations.length > 0 ? Math.round(sum(durations) / durations.length) : null;
  return {
    stationNo: station.stationNo,
    localDay,
    station: station.name,
    stationKind: station.kind,
    countThrough,
    elementsThrough: new Set(through.map((e) => e.barcode).filter((b): b is string => b != null && b !== "")).size,
    reworkPasses: 0,
    missingScanOutCount: 0,
    autoStoppedCount: 0,
    openCount,
    timePerPieceSeconds: perPiece,
    timePerPieceWorkingSeconds: perPiece,
    meanPieceSeconds: mean,
    passSecondsTotal: byRunning ? seconds(length(busy)) : sum(durations),
    availableSeconds: seconds(length(shifts)),
    observedSeconds: seconds(length(observedShifts)),
    busySeconds: seconds(length(busy)),
    busyInShiftSeconds: seconds(length(busyInShift)),
    // Without any state period the machine's idle time is not known: 0, and no gaps.
    idleSeconds: hasStates ? Math.max(0, seconds(length(observedShifts)) - seconds(length(busyInShift))) : 0,
    pausedSeconds: 0,
    longestGapSeconds: stoppedInShift.length > 0 ? seconds(Math.max(...stoppedInShift.map(([s, e]) => e - s))) : 0,
    gaps,
    longestWaitBeforeSeconds: null,
    longestWaitBeforeWorkingSeconds: null,
    firstScanAt: instants.length > 0 ? iso(Math.min(...instants)) : null,
    lastScanAt: instants.length > 0 ? iso(Math.max(...instants)) : null,
    byElementType: [],
    isComplete: ctx.now >= to,
    computedAt: iso(ctx.now),
  };
}
