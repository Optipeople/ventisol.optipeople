// Machine data: reading raw.* machine rows and writing core.machine_events and
// the machine stations' core.station_day_facts (docs/machine-data.md §3, §5).
// Every function takes the `db` of a withService transaction; index.ts cuts
// the work into transactions and holds the writer lock.

import type { Db } from "@/lib/db";
import {
  deriveMachineEvents,
  deriveMachineStationDay,
  MIN_REAL_ORDER_NO,
  toSnake,
  type MachineEventRow,
  type MachineStation,
  type OrderMachineEvent,
  type RawMachineData,
  type StationDay,
  type StationDayFactsRow,
  type WorkCalendar,
  type DeriveParams,
} from "@/lib/derive";
import { addDays, dayEnd, dayStart, dayKey } from "@/lib/time";

const ms = (v: Date | string | null): number | null => (v == null ? null : new Date(v).getTime());
const n = (v: unknown): number | null => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const iso = (v: number) => new Date(v).toISOString();

/** Machine route events: what an order's steps 1 to 4 read. */
const ROUTE_EVENTS = `((machine = 'schirmer' and event_type = 'part')
   or (event_type = 'run' and machine in ('kmw_welding', 'kmw_corner_cleaning', 'buffer')))`;

/** Rows per insert statement. */
const INSERT_BATCH = 5000;

// ---------------------------------------------------------------------------
// raw.* in
// ---------------------------------------------------------------------------

/**
 * Where raw rows are read: a time window (each table by the time its event
 * starts, frames with a day's margin as their start may be put back from
 * left_welder), the rows of some orders (the gateways' lists only: the
 * machine API rows carry no order), or everything.
 */
export type RawFilter = { from: number; to: number } | { orderNos: number[] } | "all";

export async function loadRawMachine(db: Db, filter: RawFilter): Promise<RawMachineData> {
  const byTime = typeof filter === "object" && "from" in filter;
  const byOrder = typeof filter === "object" && "orderNos" in filter;
  if (byOrder && filter.orderNos.length === 0) {
    return { schirmerParts: [], kmwFrames: [], kmwParts: [], kmwBuffer: [], states: [], stops: [], counterHours: [], runs: [] };
  }
  const from = byTime ? iso(filter.from) : null;
  const to = byTime ? iso(filter.to) : null;
  const margin = byTime ? iso(filter.from - 86_400_000) : null;
  const where = (timeExpr: string, ordered: boolean) =>
    byTime
      ? { sql: `where ${timeExpr} >= $1::timestamptz and ${timeExpr} < $2::timestamptz`, params: [from, to] }
      : byOrder
        ? ordered
          ? { sql: "where order_no = any($1::int[])", params: [filter.orderNos] }
          : null
        : { sql: "", params: [] };

  const q = async <T>(sql: string, w: { sql: string; params: unknown[] } | null): Promise<T[]> =>
    w ? db.query<T>(`${sql} ${w.sql}`, w.params) : [];

  const parts = await q<Record<string, unknown>>(
    `select part_id, element_barcode, order_no, commission, lot, bar_no, part_no, length_mm, label_time, machine_id
       from raw.schirmer_parts`,
    where("label_time", true)
  );
  const frames = await q<Record<string, unknown>>(
    `select frame_key, result, welded, element_barcode, order_no, weld_start, heat_sec, press_sec, left_welder,
            wait_sec, buffer_infeed, cleaner_sec, total_sec, note, machine_id
       from raw.kmw_frames`,
    byTime
      ? {
          sql: `where coalesce(weld_start, left_welder) >= $1::timestamptz and coalesce(weld_start, left_welder) < $2::timestamptz`,
          params: [margin, iso((filter as { to: number }).to + 86_400_000)],
        }
      : where("", true)
  );
  const kmwParts = await q<Record<string, unknown>>(
    `select part_key, element_barcode, order_no, part_type, status, entered_buffer, left_buffer, station,
            buffer_minutes, path, machine_id
       from raw.kmw_parts`,
    where("entered_buffer", true)
  );
  const slots = await q<Record<string, unknown>>(
    `select slot_time, percent_occupied, free_compartments, parts, elements, orders, oldest_part_minutes,
            oldest_order_no, parts_over_4h, parts_over_24h, machine_id
       from raw.kmw_buffer`,
    where("slot_time", false)
  );
  const states = await q<Record<string, unknown>>(
    "select machine_id, start_at, end_at, state from raw.machine_states",
    where("start_at", false)
  );
  const stops = await q<Record<string, unknown>>(
    `select stop_id, machine_id, start_at, end_at, reason, category_name, is_planned, duration_seconds
       from raw.machine_stops`,
    where("start_at", false)
  );
  const counters = await q<Record<string, unknown>>(
    "select machine_id, counter, hour_start, produced, rejected from raw.machine_counter_hours",
    where("hour_start", false)
  );
  const runs = await q<Record<string, unknown>>(
    "select run_key, machine_id, order_number, start_at, end_at, counters from raw.machine_runs",
    where("start_at", false)
  );

  const str = (v: unknown) => (v == null ? null : String(v));
  return {
    schirmerParts: parts.map((r) => ({
      partId: String(r.part_id),
      elementBarcode: str(r.element_barcode),
      orderNo: n(r.order_no),
      commission: str(r.commission),
      lot: str(r.lot),
      barNo: n(r.bar_no),
      partNo: n(r.part_no),
      lengthMm: n(r.length_mm),
      labelTime: ms(r.label_time as Date | null),
      machineId: str(r.machine_id),
    })),
    kmwFrames: frames.map((r) => ({
      frameKey: String(r.frame_key),
      result: str(r.result),
      welded: r.welded == null ? null : Boolean(r.welded),
      elementBarcode: str(r.element_barcode),
      orderNo: n(r.order_no),
      weldStart: ms(r.weld_start as Date | null),
      heatSec: n(r.heat_sec),
      pressSec: n(r.press_sec),
      leftWelder: ms(r.left_welder as Date | null),
      waitSec: n(r.wait_sec),
      bufferInfeed: ms(r.buffer_infeed as Date | null),
      cleanerSec: n(r.cleaner_sec),
      totalSec: n(r.total_sec),
      note: str(r.note),
      machineId: str(r.machine_id),
    })),
    kmwParts: kmwParts.map((r) => ({
      partKey: String(r.part_key),
      elementBarcode: str(r.element_barcode),
      orderNo: n(r.order_no),
      partType: str(r.part_type),
      status: str(r.status),
      enteredBuffer: ms(r.entered_buffer as Date | null),
      leftBuffer: ms(r.left_buffer as Date | null),
      station: n(r.station),
      bufferMinutes: n(r.buffer_minutes),
      path: str(r.path),
      machineId: str(r.machine_id),
    })),
    kmwBuffer: slots.map((r) => ({
      slotTime: ms(r.slot_time as Date) as number,
      percentOccupied: n(r.percent_occupied),
      freeCompartments: n(r.free_compartments),
      parts: n(r.parts),
      elements: n(r.elements),
      orders: n(r.orders),
      oldestPartMinutes: n(r.oldest_part_minutes),
      oldestOrderNo: n(r.oldest_order_no),
      partsOver4h: n(r.parts_over_4h),
      partsOver24h: n(r.parts_over_24h),
      machineId: str(r.machine_id),
    })),
    states: states.map((r) => ({
      machineId: String(r.machine_id),
      startAt: ms(r.start_at as Date) as number,
      endAt: ms(r.end_at as Date | null),
      state: r.state === "running" ? "running" : "stopped",
    })),
    stops: stops.map((r) => ({
      stopId: String(r.stop_id),
      machineId: String(r.machine_id),
      startAt: ms(r.start_at as Date) as number,
      endAt: ms(r.end_at as Date | null),
      reason: str(r.reason),
      categoryName: str(r.category_name),
      isPlanned: r.is_planned == null ? null : Boolean(r.is_planned),
      durationSeconds: n(r.duration_seconds),
    })),
    counterHours: counters.map((r) => ({
      machineId: String(r.machine_id),
      counter: String(r.counter),
      hourStart: ms(r.hour_start as Date) as number,
      produced: Number(r.produced ?? 0),
      rejected: Number(r.rejected ?? 0),
    })),
    runs: runs.map((r) => ({
      runKey: String(r.run_key),
      machineId: String(r.machine_id),
      orderNumber: String(r.order_number),
      startAt: ms(r.start_at as Date) as number,
      endAt: ms(r.end_at as Date | null),
      counters: Array.isArray(r.counters) ? (r.counters as RawMachineData["runs"][number]["counters"]) : [],
    })),
  };
}

// ---------------------------------------------------------------------------
// core.machine_events out
// ---------------------------------------------------------------------------

const EVENT_COLUMNS: (keyof MachineEventRow)[] = [
  "machine",
  "stationNo",
  "eventType",
  "eventAt",
  "endedAt",
  "durationSeconds",
  "orderNo",
  "barcode",
  "batchId",
  "value",
  "sourceId",
  "payload",
];

/** Inserts machine events; one with a source_id already there is replaced. */
export async function upsertMachineEvents(db: Db, rows: MachineEventRow[], syncedAt: number): Promise<void> {
  const columns = EVENT_COLUMNS.map((c) => toSnake(c));
  const list = columns.join(", ");
  const updates = [...columns.filter((c) => c !== "source_id"), "synced_at"].map((c) => `${c} = excluded.${c}`).join(", ");
  for (let i = 0; i < rows.length; i += INSERT_BATCH) {
    const payload = rows.slice(i, i + INSERT_BATCH).map((row) => {
      const out: Record<string, unknown> = {};
      EVENT_COLUMNS.forEach((c, k) => (out[columns[k]] = row[c]));
      return out;
    });
    await db.query(
      `insert into core.machine_events (${list}, synced_at)
       select ${list}, $2::timestamptz from jsonb_populate_recordset(null::core.machine_events, $1::jsonb)
       on conflict (source_id) do update set ${updates}`,
      [JSON.stringify(payload), iso(syncedAt)]
    );
  }
}

/** The fields of a route event that steps 1 to 4 read: a change in them changes the order. */
const routeKey = (e: { orderNo: number | null; machine: string; eventAt: string; endedAt: string | null; barcode: string | null }) =>
  `${e.orderNo}|${e.machine}|${e.eventAt}|${e.endedAt}|${e.barcode}`;

interface StoredRoute {
  source_id: string;
  order_no: number | null;
  machine: string;
  event_at: Date;
  ended_at: Date | null;
  barcode: string | null;
}

const storedKey = (r: StoredRoute) =>
  routeKey({
    orderNo: r.order_no,
    machine: r.machine,
    eventAt: r.event_at.toISOString(),
    endedAt: r.ended_at ? r.ended_at.toISOString() : null,
    barcode: r.barcode,
  });

const isRoute = (e: MachineEventRow) =>
  (e.machine === "schirmer" && e.eventType === "part") ||
  (e.eventType === "run" && (e.machine === "kmw_welding" || e.machine === "kmw_corner_cleaning" || e.machine === "buffer"));

/** Real orders whose route events differ between the stored rows and the new ones. */
function changedOrders(old: StoredRoute[], fresh: MachineEventRow[]): number[] {
  const before = new Map(old.map((r) => [r.source_id, { key: storedKey(r), orderNo: r.order_no }]));
  const after = new Map(fresh.filter(isRoute).map((e) => [e.sourceId, { key: routeKey(e), orderNo: e.orderNo }]));
  const orders = new Set<number>();
  for (const [id, b] of before) {
    const a = after.get(id);
    if (!a || a.key !== b.key) {
      if (b.orderNo != null) orders.add(b.orderNo);
      if (a?.orderNo != null) orders.add(a.orderNo);
    }
  }
  for (const [id, a] of after) if (!before.has(id) && a.orderNo != null) orders.add(a.orderNo);
  return [...orders].filter((no) => no >= MIN_REAL_ORDER_NO).sort((a, b) => a - b);
}

export interface MachineEventsResult {
  /** Events written. */
  events: number;
  /** Real orders whose route events changed: rebuild them. */
  orderNos: number[];
  /** Machine station days the written or removed events lie on. */
  days: StationDay[];
}

function eventDays(rows: { stationNo: number | null; eventAt: string; endedAt: string | null }[], now: number): StationDay[] {
  const out = new Map<string, StationDay>();
  for (const r of rows) {
    if (r.stationNo == null) continue;
    const start = Date.parse(r.eventAt);
    const end = Math.min(r.endedAt != null ? Date.parse(r.endedAt) : start, Math.max(start, now));
    // A long period is not walked day by day past a week (a guard: the day rebuild reads by time).
    let day = dayKey(Math.max(start, end - 7 * 86_400_000));
    const last = dayKey(end);
    for (; day <= last; day = addDays(day, 1)) out.set(`${r.stationNo}|${day}`, { stationNo: r.stationNo, localDay: day });
  }
  return [...out.values()];
}

/**
 * Rebuilds core.machine_events for [from, to): the events whose event_at lies
 * in it are replaced by what the raw rows of the window give now.
 */
export async function replaceMachineEventsWindow(
  db: Db,
  from: number,
  to: number,
  stations: MachineStation[],
  now: number
): Promise<MachineEventsResult> {
  const raw = await loadRawMachine(db, { from, to });
  const fresh = deriveMachineEvents(raw, stations).filter((e) => {
    const t = Date.parse(e.eventAt);
    return t >= from && t < to;
  });
  const range = [iso(from), iso(to)];
  const old = await db.query<StoredRoute & { station_no: number | null }>(
    `select source_id, order_no, machine, event_at, ended_at, barcode, station_no
       from core.machine_events where event_at >= $1::timestamptz and event_at < $2::timestamptz and ${ROUTE_EVENTS}`,
    range
  );
  const gone = await db.query<{ station_no: number | null; event_at: Date; ended_at: Date | null }>(
    `delete from core.machine_events
      where event_at >= $1::timestamptz and event_at < $2::timestamptz and not (source_id = any($3::text[]))
      returning station_no, event_at, ended_at`,
    [...range, fresh.map((e) => e.sourceId)]
  );
  await upsertMachineEvents(db, fresh, now);
  return {
    events: fresh.length,
    orderNos: changedOrders(old, fresh),
    days: eventDays(
      [
        ...fresh,
        ...gone.map((g) => ({
          stationNo: g.station_no,
          eventAt: g.event_at.toISOString(),
          endedAt: g.ended_at ? g.ended_at.toISOString() : null,
        })),
      ],
      now
    ),
  };
}

/**
 * Rebuilds the route events (Schirmer parts, KMW frames, buffer parts) of
 * these orders from their raw rows, whatever their time: an order's raw row
 * that changed or vanished is caught here.
 */
export async function replaceOrderMachineEvents(
  db: Db,
  orderNos: number[],
  stations: MachineStation[],
  now: number
): Promise<MachineEventsResult> {
  if (orderNos.length === 0) return { events: 0, orderNos: [], days: [] };
  const raw = await loadRawMachine(db, { orderNos });
  const fresh = deriveMachineEvents(raw, stations).filter(isRoute);
  const old = await db.query<StoredRoute>(
    `select source_id, order_no, machine, event_at, ended_at, barcode
       from core.machine_events where order_no = any($1::int[]) and ${ROUTE_EVENTS}`,
    [orderNos]
  );
  const gone = await db.query<{ station_no: number | null; event_at: Date; ended_at: Date | null }>(
    `delete from core.machine_events
      where order_no = any($1::int[]) and ${ROUTE_EVENTS} and not (source_id = any($2::text[]))
      returning station_no, event_at, ended_at`,
    [orderNos, fresh.map((e) => e.sourceId)]
  );
  await upsertMachineEvents(db, fresh, now);
  return {
    events: fresh.length,
    orderNos: changedOrders(old, fresh),
    days: eventDays(
      [
        ...fresh,
        ...gone.map((g) => ({
          stationNo: g.station_no,
          eventAt: g.event_at.toISOString(),
          endedAt: g.ended_at ? g.ended_at.toISOString() : null,
        })),
      ],
      now
    ),
  };
}

/** Days per window of the full rebuild of core.machine_events (one read and one transaction each). */
export const MACHINE_REBUILD_WINDOW_DAYS = 7;

/**
 * The Copenhagen days the full rebuild of core.machine_events walks, in
 * windows of MACHINE_REBUILD_WINDOW_DAYS: from the day before the first raw
 * machine row to the day after the last (a frame's event may start before
 * its coalesce(weld_start, left_welder), corner cleaning ends after it).
 * Empty when no raw table holds a row. Each min/max reads one index.
 */
export async function machineRebuildWindows(db: Db): Promise<{ from: string; to: string }[]> {
  const rows = await db.query<{ first: Date | null; last: Date | null }>(
    `select least(
              (select min(label_time) from raw.schirmer_parts),
              (select min(coalesce(weld_start, left_welder)) from raw.kmw_frames),
              (select min(entered_buffer) from raw.kmw_parts),
              (select min(slot_time) from raw.kmw_buffer),
              (select min(start_at) from raw.machine_states),
              (select min(start_at) from raw.machine_stops),
              (select min(hour_start) from raw.machine_counter_hours),
              (select min(start_at) from raw.machine_runs)) as first,
            greatest(
              (select max(label_time) from raw.schirmer_parts),
              (select max(coalesce(weld_start, left_welder)) from raw.kmw_frames),
              (select max(entered_buffer) from raw.kmw_parts),
              (select max(slot_time) from raw.kmw_buffer),
              (select max(start_at) from raw.machine_states),
              (select max(start_at) from raw.machine_stops),
              (select max(hour_start) from raw.machine_counter_hours),
              (select max(start_at) from raw.machine_runs)) as last`
  );
  const first = rows[0]?.first;
  const last = rows[0]?.last;
  if (!first || !last) return [];
  const end = addDays(dayKey(last.getTime()), 1);
  const windows: { from: string; to: string }[] = [];
  for (let day = addDays(dayKey(first.getTime()), -1); day <= end; day = addDays(day, MACHINE_REBUILD_WINDOW_DAYS)) {
    const to = addDays(day, MACHINE_REBUILD_WINDOW_DAYS - 1);
    windows.push({ from: day, to: to < end ? to : end });
  }
  return windows;
}

/**
 * The last step of the full rebuild: removes the machine events outside
 * [from day, to day] (the windows' span), which no raw row gives any more.
 * With no windows (no raw rows at all) every event goes.
 */
export async function removeMachineEventsOutside(db: Db, span: { from: string; to: string } | null): Promise<number> {
  const gone = span
    ? await db.query("delete from core.machine_events where event_at < $1::timestamptz or event_at >= $2::timestamptz returning 1", [
        iso(dayStart(span.from)),
        iso(dayEnd(span.to)),
      ])
    : await db.query("delete from core.machine_events returning 1");
  return gone.length;
}

/**
 * The route events of these orders, for deriveOrders. A Schirmer part comes
 * with the label printed before it on the machine, whatever its order
 * (`previousAt`): derive counts the part's cut back to it.
 */
export async function loadOrderMachineEvents(db: Db, orderNos: number[]): Promise<OrderMachineEvent[]> {
  const real = orderNos.filter((no) => no >= MIN_REAL_ORDER_NO);
  if (real.length === 0) return [];
  const rows = await db.query<{
    machine: OrderMachineEvent["machine"];
    event_type: OrderMachineEvent["eventType"];
    event_at: Date;
    ended_at: Date | null;
    order_no: number;
    barcode: string | null;
    previous_at: Date | null;
  }>(
    `select e.machine, e.event_type, e.event_at, e.ended_at, e.order_no, e.barcode,
            case when e.machine = 'schirmer' then
              (select max(p.event_at) from core.machine_events p
                where p.machine = 'schirmer' and p.event_type = 'part' and p.event_at < e.event_at)
            end as previous_at
       from core.machine_events e
      where e.order_no = any($1::int[])
        and ((e.machine = 'schirmer' and e.event_type = 'part')
          or (e.event_type = 'run' and e.machine in ('kmw_welding', 'kmw_corner_cleaning', 'buffer')))
      order by e.event_at, e.source_id`,
    [real]
  );
  return rows.map((r) => ({
    machine: r.machine,
    eventType: r.event_type,
    eventAt: r.event_at.toISOString(),
    endedAt: r.ended_at ? r.ended_at.toISOString() : null,
    orderNo: r.order_no,
    barcode: r.barcode,
    // Null also says "no earlier label": derive must not look for one itself.
    ...(r.machine === "schirmer" ? { previousAt: r.previous_at ? r.previous_at.toISOString() : null } : {}),
  }));
}

/** Real orders with route events: they get a core.orders row even with no scan. */
export async function machineOrderNos(db: Db): Promise<number[]> {
  const rows = await db.query<{ order_no: number }>(
    `select distinct order_no from core.machine_events
      where order_no >= $1 and ${ROUTE_EVENTS} order by order_no`,
    [MIN_REAL_ORDER_NO]
  );
  return rows.map((r) => r.order_no);
}

// ---------------------------------------------------------------------------
// Machine station days
// ---------------------------------------------------------------------------

/** Open periods and runs older than this are not read for a day (a part whose exit was never seen). */
const OPEN_LOOKBACK_MS = 30 * 86_400_000;

/**
 * Recomputes machine station days (docs/machine-data.md §5), which must lie
 * within one window of days: one read of the stations' events that touch the
 * stretch, then a row per station day, upserted, or deleted when no event
 * touches the day. The caller holds the writer lock.
 */
export async function replaceMachineStationDays(
  db: Db,
  days: StationDay[],
  config: { calendar: WorkCalendar; params: DeriveParams; machines: MachineStation[] },
  now: number
): Promise<number> {
  const byNo = new Map(config.machines.map((m) => [m.stationNo, m]));
  const wanted = days.filter((d) => byNo.has(d.stationNo));
  if (wanted.length === 0) return 0;
  const first = wanted.reduce((min, d) => (d.localDay < min ? d.localDay : min), wanted[0].localDay);
  const last = wanted.reduce((max, d) => (d.localDay > max ? d.localDay : max), wanted[0].localDay);
  const from = dayStart(first);
  const to = dayEnd(last);
  const rows = await db.query<{
    machine: MachineEventRow["machine"];
    station_no: number;
    event_type: MachineEventRow["eventType"];
    event_at: Date;
    ended_at: Date | null;
    order_no: number | null;
    barcode: string | null;
    value: string | number | null;
    source_id: string;
    counter: string | null;
  }>(
    `select machine, station_no, event_type, event_at, ended_at, order_no, barcode, value, source_id,
            case when event_type = 'counter_hour' then payload ->> 'counter' end as counter
       from core.machine_events
      where station_no = any($1::int[])
        and event_type not in ('fill_level', 'stop')
        and event_at < $3::timestamptz
        and (coalesce(ended_at, event_at) >= $2::timestamptz
             or (ended_at is null and event_type in ('run', 'running', 'stopped') and event_at >= $4::timestamptz))
      order by event_at, source_id`,
    [[...new Set(wanted.map((d) => d.stationNo))], iso(from), iso(to), iso(from - OPEN_LOOKBACK_MS)]
  );
  const byStation = new Map<number, { row: MachineEventRow; s: number; e: number | null }[]>();
  for (const r of rows) {
    const row: MachineEventRow = {
      machine: r.machine,
      stationNo: r.station_no,
      eventType: r.event_type,
      eventAt: r.event_at.toISOString(),
      endedAt: r.ended_at ? r.ended_at.toISOString() : null,
      durationSeconds: null,
      orderNo: r.order_no,
      barcode: r.barcode,
      batchId: null,
      value: r.value == null ? null : Number(r.value),
      sourceId: r.source_id,
      // A counter_hour's counter: a machine with no list rows that day is counted by its main counter.
      payload: r.counter != null ? { counter: r.counter } : null,
    };
    const list = byStation.get(r.station_no);
    const entry = { row, s: r.event_at.getTime(), e: r.ended_at?.getTime() ?? null };
    if (list) list.push(entry);
    else byStation.set(r.station_no, [entry]);
  }

  const facts: StationDayFactsRow[] = [];
  const gone: { station_no: number; local_day: string }[] = [];
  for (const day of wanted) {
    const dayFrom = dayStart(day.localDay);
    const dayTo = dayEnd(day.localDay);
    const touching = (byStation.get(day.stationNo) ?? [])
      .filter((x) => x.s < dayTo && (x.e ?? (x.row.eventType === "part" ? x.s : Math.max(x.s, now))) >= dayFrom)
      .map((x) => x.row);
    const row = deriveMachineStationDay(byNo.get(day.stationNo) as MachineStation, day.localDay, touching, {
      now,
      calendar: config.calendar,
      params: config.params,
    });
    if (row) facts.push(row);
    else gone.push({ station_no: day.stationNo, local_day: day.localDay });
  }

  if (facts.length > 0) {
    const fields = Object.keys(facts[0]);
    const columns = fields.map(toSnake);
    const payload = facts.map((f) => {
      const out: Record<string, unknown> = {};
      fields.forEach((field, i) => (out[columns[i]] = (f as unknown as Record<string, unknown>)[field]));
      return out;
    });
    const list = columns.join(", ");
    const updates = columns
      .filter((c) => c !== "station_no" && c !== "local_day")
      .map((c) => `${c} = excluded.${c}`)
      .join(", ");
    await db.query(
      `insert into core.station_day_facts (${list})
       select ${list} from jsonb_populate_recordset(null::core.station_day_facts, $1::jsonb)
       on conflict (station_no, local_day) do update set ${updates}`,
      [JSON.stringify(payload)]
    );
  }
  if (gone.length > 0) {
    await db.query(
      `delete from core.station_day_facts f
        using jsonb_to_recordset($1::jsonb) as g(station_no integer, local_day date)
        where f.station_no = g.station_no and f.local_day = g.local_day`,
      [JSON.stringify(gone)]
    );
  }
  return wanted.length;
}

/** The first day with a machine event, or null. */
export async function firstMachineDay(db: Db): Promise<string | null> {
  const rows = await db.query<{ first: Date | null }>(
    "select min(event_at) as first from core.machine_events where station_no is not null"
  );
  return rows[0]?.first ? dayKey(rows[0].first.getTime()) : null;
}
