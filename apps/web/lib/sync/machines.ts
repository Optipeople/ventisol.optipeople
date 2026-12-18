// Machine sync: Schirmer, KMW Svejser and KMW Buffer (docs/machine-data.md §2).
//
//   lists        VentisolSchirmerParts, VentisolKmwFrames, VentisolKmwParts and
//                VentisolKmwBuffer (written by the gateways) into
//                raw.schirmer_parts / kmw_frames / kmw_parts / kmw_buffer.
//                Every run.
//   machine API  state periods, stops, counters per hour and order runs of
//                every config.stations row of kind machine/buffer with an
//                OptiCloud machine id, into raw.machine_states / machine_stops /
//                machine_counter_hours / machine_runs. Per machine two reads:
//                the full read (today and yesterday, local days, runs too) at
//                most every MACHINE_INTERVAL_MS, with states and stops from
//                the oldest still open row (at most 7 days back); and between
//                them the today read (today only: states, stops and counters,
//                no runs; states and stops from yesterday when a row of
//                yesterday is still open) at most every
//                MACHINE_TODAY_INTERVAL_MS, so the station widget is at most
//                about a minute behind. A read only starts with enough of the
//                run's time left (MACHINE_FULL_MIN_MS, MACHINE_TODAY_MIN_MS);
//                a full read that does not fit becomes a today read, and a
//                machine that gets neither is read next run. The machines are
//                read most overdue first (machineReadOrder), so a short budget
//                does not always leave the same machines last. Each call stands
//                alone (a failed one is filed per endpoint), and what a call
//                no longer returns in a window it answered in full is deleted.
//
// LISTS
//
// Newest first (Orderby the list's time column, IsAscending=false), with the
// stop rule of scans.ts: stop at the first page that brought nothing new and
// lies wholly below the floor (newest stored time minus 10 minutes). Every 5
// minutes a run is deep: the floor is at least 6 hours back, and for
// VentisolKmwParts it also reaches the oldest stored part that is not Gone
// (at most 7 days back), since a part's row changes while it moves. When the
// rows are seen not to come newest first, the list is read from its last page
// backwards until a page brings nothing new. A first sync, or one cut short by
// the page limit, keeps a backfill cursor (detail.lists[name].backfillPage)
// that later runs continue down to 2026-11-25.
//
// The buffer (storedOrder) cannot be sorted: its Time is US-format text, and
// OptiCloud serves it sorted as that text ("12/1/…" < "12/10/…" < "12/2/…",
// "1/1/2027" first of all), so new rows land in the middle of the list or on
// page 1, not on the last page. Every run therefore looks the new rows up by
// their day: the date part of the text ("12/10/2026") of today, yesterday
// and each day back to the newest stored row (at most STORED_SEARCH_DAYS)
// is found by a binary search over the pages, from the page it was on last
// run (detail.lists[name].dayPages), and every page holding it is read; a
// day with no rows yet has the two pages it would go in between read. The
// date parts hold only digits and "/", which sort alike whether OptiCloud
// compares ordinally or by culture ("/" below the digits), and a day's rows
// are contiguous whatever the order of the times within it. Page 1 and the
// last page are read every run too. Times from the future (a gateway's clock)
// cannot steer this: the days come from our clock.
//
// As a backstop the list is also swept, every page, from
// STORED_SWEEP_INTERVAL_MS after the last sweep got through: a few pages a
// run (STORED_SWEEP_PAGES_PER_RUN, in at most half of the run's time left),
// going on from detail.lists[name].sweepPage. The first sweep and the
// reconcile take as many pages as the run's limit allows. A page that fails
// is retried next run (sweepPage goes back to it, detail.lists[name].
// failedPages counts the tries) and skipped with a warning after
// STORED_PAGE_TRIES, so one bad page cannot hold the pages after it back;
// the pages that loaded are stored either way.
//
// A list that does not exist yet is "no_table", not an error.
//
// List times are UTC (a value without offset is UTC). The buffer's Time is a
// US-format UTC string ("12/1/2026 1:00:00 PM").
//
// CHANGES
//
// Each page and each machine is written in one transaction which also merges
// the order numbers and Copenhagen days of the inserted, changed (and, for an
// order moved, previous) rows into "pending:machines". After the run they go
// to applyMachineChanges; the queue is only dropped when it returned. A throw
// there is filed in the job's status (detail.applyError) and never fails the
// sync: the queue simply waits for the next run.
//
// The nightly reconcile (runMachineReconcile) reads the lists 7 days deep
// and the machine API for the last 7 days. The first runs backfill the
// machine API from 2026-11-25, a few days per run.

import { withService, type Db } from "@/lib/db";
import { INVERSIONS_ALLOWED } from "@/lib/paging";
import { applyMachineChanges } from "@/lib/readmodel/machines";
import type { MasterDataRow } from "@/lib/scans";
import { getValue, parseScanTime } from "@/lib/scans";
import { addDays, dayKey, dayStart } from "@/lib/time";
import {
  fetchCounterDay,
  fetchCounterNames,
  fetchRuns,
  fetchStates,
  fetchStops,
  hasMachineApi,
  type MachineApiSource,
  type StatesSource,
  windowOf,
} from "./machine-api";
import { getOptiCloud, type OptiCloudSource, type ServiceAccess, type SourcePage } from "./opticloud-service";
import { asInt, asText, failureStatus, recordNoAccess, walkPages } from "./scans";
import {
  errorText,
  getPrivate,
  JOBS,
  PRIVATE,
  readState,
  setPrivate,
  deletePrivate,
  writeState,
  type Detail,
  type JobStatus,
} from "./state";

/** The first local day the machine data is read from. */
export const BACKFILL_FROM_DAY = "2026-11-25";
/** The full read (today and yesterday) of one machine is made at most this often by the minute sync. */
export const MACHINE_INTERVAL_MS = 5 * 60_000;
/**
 * The today read of one machine is made at most this often. Under a minute,
 * so a cron run that starts a few seconds early still reads.
 */
export const MACHINE_TODAY_INTERVAL_MS = 50_000;
/** A full read only starts with this much of the machine budget left. */
export const MACHINE_FULL_MIN_MS = 8_000;
/** A today read only starts with this much of the machine budget left. */
export const MACHINE_TODAY_MIN_MS = 3_000;
/** Ordinary floor: this far below the newest stored row. */
export const LIST_MARGIN_MS = 10 * 60_000;
/** A deep run (every 5 minutes) reads at least this far back. */
export const LIST_DEEP_WINDOW_MS = 6 * 3_600_000;
export const LIST_DEEP_INTERVAL_MS = 5 * 60_000;
/** Parts not Gone are read again at most this far back by the minute sync. */
export const OPEN_PART_MAX_AGE_MS = 7 * 86_400_000;
/** Pages one list reads at most per run (500 rows each). */
export const LIST_MAX_PAGES = 20;
/** A storedOrder list is swept again (a backstop to the day search) this long after the last sweep got through. */
export const STORED_SWEEP_INTERVAL_MS = 60 * 60_000;
/** Pages a sweep asks for at once. */
export const STORED_SWEEP_CONCURRENCY = 3;
/** Pages a minute run gives the sweep (the first sweep and the reconcile take the run's page limit). */
export const STORED_SWEEP_PAGES_PER_RUN = 3;
/** Days back (today included) the day search of a storedOrder list looks for. */
export const STORED_SEARCH_DAYS = 7;
/** Pages either side of the page the search hit that one day's rows are followed onto (a day is under 2 pages of 500 rows). */
export const STORED_DAY_SPREAD_PAGES = 6;
/** Tries (one a run) a sweep gives a failing page before it skips it. */
export const STORED_PAGE_TRIES = 3;
/** Days the reconcile reads again. */
export const RECONCILE_MACHINE_DAYS = 7;
/** Days of machine API backfill per machine per run. */
export const BACKFILL_DAYS_PER_RUN = 3;
/** The machine part of a minute sync takes at most this long. */
export const MACHINE_SYNC_BUDGET_MS = 20_000;

// --- table specs ---

type Kind = "text" | "int" | "num" | "bool" | "time" | "ustime" | "jsonb";

interface Column {
  name: string;
  kind: Kind;
  /** The list column it is read from. Default: the name in PascalCase. */
  from?: string;
}

interface TableSpec {
  table: string;
  keys: string[];
  columns: Column[];
  /** The column with the order number, if any. */
  orderColumn?: string;
  /** Columns whose Copenhagen day counts as touched. */
  dayColumns: string[];
}

export interface ListSpec extends TableSpec {
  list: string;
  /** The list column the API sorts by. */
  orderBy: string;
  /** Our column holding that time. */
  timeColumn: string;
  /** Rows of this list change after they were written. */
  openRows?: { statusColumn: string; doneStatus: string };
  /**
   * The time column is a String, which OptiCloud sorts as text, so new rows
   * can land on any page: the list is read unsorted and swept in full (see
   * the head of this file).
   */
  storedOrder?: boolean;
  /**
   * The time column can be empty. OptiCloud (SQL Server) sorts empty values
   * last in a newest-first read, where the stop rule never gets: a deep run
   * also reads the last pages, backwards, while they hold rows without a time.
   */
  nullableTime?: boolean;
}

const PG: Record<Kind, string> = {
  text: "text",
  int: "integer",
  num: "numeric",
  bool: "boolean",
  time: "timestamptz",
  ustime: "timestamptz",
  jsonb: "jsonb",
};

const c = (name: string, kind: Kind, from?: string): Column => ({ name, kind, from });

const ROW_COLUMNS = [c("machine_id", "text"), c("row_id", "text", "@id"), c("created_date", "time", "@created")];

export const SCHIRMER_PARTS: ListSpec = {
  list: "VentisolSchirmerParts",
  table: "raw.schirmer_parts",
  keys: ["part_id"],
  orderBy: "LabelTime",
  timeColumn: "label_time",
  orderColumn: "order_no",
  dayColumns: ["label_time"],
  columns: [
    c("part_id", "text"),
    c("barcode", "text"),
    c("element_barcode", "text"),
    c("order_no", "int"),
    c("commission", "text"),
    c("lot", "text"),
    c("batch", "text"),
    c("bar_no", "int"),
    c("part_no", "int"),
    c("length_mm", "num"),
    c("label_time", "time"),
    ...ROW_COLUMNS,
  ],
};

export const KMW_FRAMES: ListSpec = {
  list: "VentisolKmwFrames",
  table: "raw.kmw_frames",
  keys: ["frame_key"],
  orderBy: "WeldStart",
  timeColumn: "weld_start",
  // A frame that never welded has no WeldStart (docs/machine-data.md §3).
  nullableTime: true,
  orderColumn: "order_no",
  dayColumns: ["weld_start", "left_welder", "buffer_infeed"],
  columns: [
    c("frame_key", "text"),
    c("result", "text"),
    c("welded", "bool"),
    c("scan_id", "text"),
    c("element_barcode", "text"),
    c("element_id", "text"),
    c("order_no", "int"),
    c("order_pos", "int"),
    c("function", "text"),
    c("height_mm", "num"),
    c("width_mm", "num"),
    c("weld_start", "time"),
    c("weld_end", "time"),
    c("heat_sec", "num"),
    c("press_sec", "num"),
    c("left_welder", "time"),
    c("wait_sec", "num"),
    c("buffer_infeed", "time"),
    c("cleaner_sec", "num"),
    c("total_sec", "num"),
    c("note", "text"),
    c("status", "text"),
    c("location", "text"),
    c("buffer_compartment", "int"),
    c("buffer_position", "int"),
    c("entered_buffer", "time"),
    c("station", "int"),
    ...ROW_COLUMNS,
  ],
};

export const KMW_PARTS: ListSpec = {
  list: "VentisolKmwParts",
  table: "raw.kmw_parts",
  keys: ["part_key"],
  orderBy: "FirstSeen",
  timeColumn: "first_seen",
  orderColumn: "order_no",
  dayColumns: ["first_seen", "entered_buffer", "left_buffer", "arrived_station", "left_line"],
  openRows: { statusColumn: "status", doneStatus: "Gone" },
  columns: [
    c("part_key", "text"),
    c("scan_id", "text"),
    c("element_barcode", "text"),
    c("element_id", "text"),
    c("order_no", "int"),
    c("order_pos", "int"),
    c("function", "text"),
    c("part_type", "text"),
    c("height_mm", "num"),
    c("width_mm", "num"),
    c("status", "text"),
    c("location", "text"),
    c("first_seen", "time"),
    c("entered_buffer", "time"),
    c("element_complete", "time"),
    c("left_buffer", "time"),
    c("arrived_station", "time"),
    c("station", "int"),
    c("left_line", "time"),
    c("buffer_minutes", "num"),
    c("path", "text"),
    ...ROW_COLUMNS,
  ],
};

export const KMW_BUFFER: ListSpec = {
  list: "VentisolKmwBuffer",
  table: "raw.kmw_buffer",
  keys: ["slot_time"],
  orderBy: "Time",
  timeColumn: "slot_time",
  storedOrder: true,
  dayColumns: ["slot_time"],
  columns: [
    c("slot_time", "ustime", "Time"),
    c("percent_occupied", "num"),
    c("free_compartments", "int"),
    c("parts", "int"),
    c("elements", "int"),
    c("orders", "int"),
    c("oldest_part_minutes", "num"),
    c("oldest_order_no", "int"),
    c("parts_over_4h", "int"),
    c("parts_over_24h", "int"),
    ...ROW_COLUMNS,
  ],
};

export const MACHINE_LISTS: readonly ListSpec[] = [SCHIRMER_PARTS, KMW_FRAMES, KMW_PARTS, KMW_BUFFER];

const STATES_SPEC: TableSpec = {
  table: "raw.machine_states",
  keys: ["machine_id", "start_at"],
  dayColumns: ["start_at", "end_at"],
  columns: [
    c("machine_id", "text"),
    c("start_at", "time"),
    c("end_at", "time"),
    c("state", "text"),
    c("event_id", "text"),
    c("shift_name", "text"),
    c("duration_seconds", "int"),
    c("source", "text"),
  ],
};

const STOPS_SPEC: TableSpec = {
  table: "raw.machine_stops",
  keys: ["stop_id"],
  dayColumns: ["start_at", "end_at"],
  columns: [
    c("stop_id", "text"),
    c("machine_id", "text"),
    c("start_at", "time"),
    c("end_at", "time"),
    c("reason", "text"),
    c("configuration_name", "text"),
    c("category_name", "text"),
    c("is_planned", "bool"),
    c("shift_name", "text"),
    c("duration_seconds", "int"),
    c("tags", "jsonb"),
  ],
};

const COUNTERS_SPEC: TableSpec = {
  table: "raw.machine_counter_hours",
  keys: ["machine_id", "counter", "hour_start"],
  dayColumns: ["hour_start"],
  columns: [c("machine_id", "text"), c("counter", "text"), c("hour_start", "time"), c("produced", "int"), c("rejected", "int")],
};

const RUNS_SPEC: TableSpec = {
  table: "raw.machine_runs",
  keys: ["run_key"],
  dayColumns: ["start_at", "end_at"],
  columns: [
    c("run_key", "text"),
    c("machine_id", "text"),
    c("order_number", "text"),
    c("start_at", "time"),
    c("end_at", "time"),
    c("counters", "jsonb"),
  ],
};

// --- one list row to one raw row ---

const pascal = (snake: string) =>
  snake
    .split("_")
    .map((p) => (p.length > 0 ? p[0].toUpperCase() + p.slice(1) : p))
    .join("");

const US_TIME_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i;

/** "12/1/2026 1:00:00 PM" (UTC) as ISO text. ISO text is accepted as well. */
export function parseUsUtcTime(value: unknown): string | null {
  const s = asText(value);
  if (!s) return null;
  const m = US_TIME_RE.exec(s);
  if (!m) {
    const ms = parseScanTime(s);
    return ms == null ? null : new Date(ms).toISOString();
  }
  let hour = Number(m[4]);
  const ampm = m[7]?.toUpperCase();
  if (ampm === "AM" && hour === 12) hour = 0;
  if (ampm === "PM" && hour < 12) hour += 12;
  const ms = Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2]), hour, Number(m[5]), m[6] ? Number(m[6]) : 0);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function asNum(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).trim().replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

function asBool(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  const s = asText(v)?.toLowerCase();
  if (s === "true" || s === "1" || s === "yes") return true;
  if (s === "false" || s === "0" || s === "no") return false;
  return null;
}

function asUtcIso(v: unknown): string | null {
  const ms = parseScanTime(v);
  return ms == null ? null : new Date(ms).toISOString();
}

export type RawRow = Record<string, unknown>;

/** The raw row of one list row, or null when it has no key. */
export function toRawListRow(spec: ListSpec, row: MasterDataRow): RawRow | null {
  const values = row.values ?? {};
  const out: RawRow = {};
  for (const col of spec.columns) {
    const raw =
      col.from === "@id" ? row.id : col.from === "@created" ? row.createdDate : getValue(values, col.from ?? pascal(col.name));
    out[col.name] =
      col.kind === "text"
        ? asText(raw)
        : col.kind === "int"
          ? asInt(raw)
          : col.kind === "num"
            ? asNum(raw)
            : col.kind === "bool"
              ? asBool(raw)
              : col.kind === "ustime"
                ? parseUsUtcTime(raw)
                : col.kind === "time"
                  ? asUtcIso(raw)
                  : (raw ?? null);
  }
  for (const key of spec.keys) if (out[key] == null) return null;
  return out;
}

// --- writing ---

export interface Touched {
  orderNos: Set<number>;
  localDays: Set<string>;
}

export const emptyTouched = (): Touched => ({ orderNos: new Set(), localDays: new Set() });

export interface UpsertOutcome {
  inserted: number;
  changed: number;
  touched: Touched;
}

const qi = (name: string) => `"${name}"`;

function upsertSql(spec: TableSpec): string {
  const cols = spec.columns.map((col) => col.name);
  const values = cols.filter((col) => !spec.keys.includes(col));
  const tracked = [...new Set([...(spec.orderColumn ? [spec.orderColumn] : []), ...spec.dayColumns])];
  const keyMatch = (a: string, b: string) => spec.keys.map((k) => `${a}.${qi(k)} = ${b}.${qi(k)}`).join(" and ");
  return `
    with r as (
      select * from jsonb_to_recordset($1::jsonb) as r(${spec.columns.map((col) => `${qi(col.name)} ${PG[col.kind]}`).join(", ")})
    ),
    old as (
      select ${[...spec.keys, ...tracked.filter((t) => !spec.keys.includes(t))].map((t) => `o.${qi(t)}`).join(", ")}
        from ${spec.table} o
       where (${spec.keys.map((k) => `o.${qi(k)}`).join(", ")}) in (select ${spec.keys.map((k) => `r.${qi(k)}`).join(", ")} from r)
    ),
    up as (
      insert into ${spec.table} as t (${cols.map(qi).join(", ")}, synced_at)
      select ${cols.map((col) => `r.${qi(col)}`).join(", ")}, $2::timestamptz from r
      on conflict (${spec.keys.map(qi).join(", ")}) do update set
        ${values.map((col) => `${qi(col)} = excluded.${qi(col)}`).join(", ")}, synced_at = excluded.synced_at
      where (${values.map((col) => `t.${qi(col)}`).join(", ")}) is distinct from (${values.map((col) => `excluded.${qi(col)}`).join(", ")})
      returning ${[...new Set([...spec.keys, ...tracked])].map((t) => `t.${qi(t)}`).join(", ")}, (t.xmax = 0) as inserted
    )
    select up.*, ${tracked.map((t) => `old.${qi(t)} as ${qi(`old_${t}`)}`).join(", ") || "null as nothing"}
      from up left join old on ${keyMatch("old", "up")}`;
}

const sqlCache = new Map<string, string>();

/** Stores rows idempotently by key: one statement. The same key twice in `rows`: the last wins. */
export async function upsertRows(db: Db, spec: TableSpec, rows: RawRow[], now: number): Promise<UpsertOutcome> {
  const byKey = new Map<string, RawRow>();
  for (const row of rows) byKey.set(JSON.stringify(spec.keys.map((k) => row[k])), row);
  const touched = emptyTouched();
  if (byKey.size === 0) return { inserted: 0, changed: 0, touched };
  let sql = sqlCache.get(spec.table);
  if (!sql) sqlCache.set(spec.table, (sql = upsertSql(spec)));
  const result = await db.query<Record<string, unknown>>(sql, [JSON.stringify([...byKey.values()]), new Date(now).toISOString()]);
  let inserted = 0;
  for (const r of result) {
    if (r.inserted) inserted++;
    for (const prefix of ["", "old_"]) {
      if (spec.orderColumn) {
        const order = r[`${prefix}${spec.orderColumn}`];
        if (order != null) touched.orderNos.add(Number(order));
      }
      for (const col of spec.dayColumns) {
        const t = r[`${prefix}${col}`];
        if (t != null) touched.localDays.add(dayKey(new Date(t as string | Date).getTime()));
      }
    }
  }
  return { inserted, changed: result.length - inserted, touched };
}

/** Merges into "pending:machines". In the caller's transaction, beside the write it describes. */
export async function queueTouched(db: Db, touched: Touched): Promise<void> {
  if (touched.orderNos.size === 0 && touched.localDays.size === 0) return;
  const before = (await getPrivate<{ orderNos?: number[]; localDays?: string[] }>(db, PRIVATE.pendingMachines))?.value;
  const orderNos = new Set([...(before?.orderNos ?? []), ...touched.orderNos]);
  const localDays = new Set([...(before?.localDays ?? []), ...touched.localDays]);
  await setPrivate(db, PRIVATE.pendingMachines, {
    orderNos: [...orderNos].sort((a, b) => a - b),
    localDays: [...localDays].sort(),
  });
}

function merge(into: Touched, from: Touched): void {
  for (const o of from.orderNos) into.orderNos.add(o);
  for (const d of from.localDays) into.localDays.add(d);
}

/** Writes rows of one table and queues what changed, in one transaction. */
async function store(spec: TableSpec, rows: RawRow[], now: number): Promise<UpsertOutcome> {
  return withService(async (db) => {
    const outcome = await upsertRows(db, spec, rows, now);
    await queueTouched(db, outcome.touched);
    return outcome;
  });
}

// --- handing changes to the read model ---

export type MachineApplyOutcome =
  | { status: "none" }
  | { status: "ok"; orders: number; stationDays: number; orderNos: number; localDays: number }
  | { status: "error"; error: string };

/**
 * Hands "pending:machines" to applyMachineChanges. The queue is dropped only
 * when it returned; a throw is returned as an outcome, never thrown.
 */
export async function flushMachineChanges(now: number, deadline?: number): Promise<MachineApplyOutcome> {
  const pending = await withService((db) =>
    getPrivate<{ orderNos?: number[]; localDays?: string[] }>(db, PRIVATE.pendingMachines)
  );
  const orderNos = pending?.value.orderNos ?? [];
  const localDays = pending?.value.localDays ?? [];
  if (orderNos.length === 0 && localDays.length === 0) {
    // Nothing changed, but today's machine station days move with the clock.
    try {
      await applyMachineChanges({ orderNos: [], localDays: [] }, now, { deadline });
      return { status: "none" };
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    const result = await applyMachineChanges({ orderNos, localDays }, now, { deadline });
    // What was handed over goes, except what the budget left (result.remaining);
    // rows queued meanwhile stay.
    const leftOrders = result?.remaining?.orderNos ?? [];
    const leftDays = result?.remaining?.localDays ?? [];
    await withService(async (db) => {
      const now2 = (await getPrivate<{ orderNos?: number[]; localDays?: string[] }>(db, PRIVATE.pendingMachines))?.value;
      const restOrders = [
        ...new Set([...(now2?.orderNos ?? []).filter((o) => !orderNos.includes(o)), ...leftOrders]),
      ].sort((a, b) => a - b);
      const restDays = [...new Set([...(now2?.localDays ?? []).filter((d) => !localDays.includes(d)), ...leftDays])].sort();
      if (restOrders.length === 0 && restDays.length === 0) await deletePrivate(db, PRIVATE.pendingMachines);
      else await setPrivate(db, PRIVATE.pendingMachines, { orderNos: restOrders, localDays: restDays });
    });
    return {
      status: "ok",
      orders: result?.orders ?? 0,
      stationDays: result?.stationDays ?? 0,
      orderNos: orderNos.length,
      localDays: localDays.length,
    };
  } catch (err) {
    return { status: "error", error: errorText(err) };
  }
}

// --- lists ---

export interface ListResult {
  status: JobStatus;
  pagesRead: number;
  rowsRead: number;
  inserted: number;
  changed: number;
  unordered?: boolean;
  /** The first page a later run goes on from, while the first read is not through. */
  backfillPage?: number | null;
  /** storedOrder: the page an unfinished sweep goes on from, null when none. */
  sweepPage?: number | null;
  /** storedOrder: ISO time the last sweep got through every page. */
  sweptAt?: string | null;
  /** storedOrder: the first page each searched day ("12/10/2026") was found on, the next run's starting guess. */
  dayPages?: Record<string, number> | null;
  /** storedOrder: pages the sweep failed to read, and how often in a row. */
  failedPages?: Record<string, number> | null;
  /** storedOrder: pages that failed or were skipped this run. */
  warning?: string;
  error?: string;
}

interface ListMemory {
  backfillPage?: number | null;
  sweepPage?: number | null;
  sweptAt?: string | null;
  dayPages?: Record<string, number> | null;
  failedPages?: Record<string, number> | null;
}

async function listFloor(
  spec: ListSpec,
  now: number,
  deep: boolean,
  wide: number | null
): Promise<{ floor: number; empty: boolean; newest: number | null }> {
  return withService(async (db) => {
    const rows = await db.query<{ newest: Date | string | null; n: number | string }>(
      `select max(${qi(spec.timeColumn)}) as newest, count(*) as n from ${spec.table}`
    );
    const newest = rows[0]?.newest == null ? null : new Date(rows[0].newest).getTime();
    if (Number(rows[0]?.n ?? 0) === 0) return { floor: Number.NEGATIVE_INFINITY, empty: true, newest: null };
    let floor = Math.min(newest ?? now, now) - LIST_MARGIN_MS;
    if (deep) floor = Math.min(floor, now - LIST_DEEP_WINDOW_MS);
    if (wide != null) floor = Math.min(floor, now - wide);
    if (deep && spec.openRows) {
      const open = await db.query<{ oldest: Date | string | null }>(
        `select min(${qi(spec.timeColumn)}) as oldest from ${spec.table}
          where coalesce(${qi(spec.openRows.statusColumn)}, '') <> $1 and ${qi(spec.timeColumn)} >= $2::timestamptz`,
        [spec.openRows.doneStatus, new Date(now - OPEN_PART_MAX_AGE_MS).toISOString()]
      );
      if (open[0]?.oldest != null) floor = Math.min(floor, new Date(open[0].oldest).getTime() - LIST_MARGIN_MS);
    }
    return { floor, empty: false, newest };
  });
}

/**
 * Reads one list into its raw table. `wideMs` (the reconcile) reads at least
 * that far back. Never throws: failures are in the result.
 */
export async function syncList(
  source: OptiCloudSource,
  spec: ListSpec,
  options: {
    now: number;
    deep: boolean;
    deadline: number;
    memory: ListMemory;
    wideMs?: number;
    touched: Touched;
    maxPages?: number;
    /** The first local day read. Default BACKFILL_FROM_DAY. */
    backfillFrom?: string;
  }
): Promise<ListResult> {
  const { now, deadline, touched } = options;
  const maxPages = options.maxPages ?? LIST_MAX_PAGES;
  const result: ListResult = { status: "ok", pagesRead: 0, rowsRead: 0, inserted: 0, changed: 0 };
  let backfillPage = options.memory.backfillPage ?? null;
  if (spec.storedOrder) {
    // Kept as they were should the run fail.
    const m = options.memory;
    Object.assign(result, { sweepPage: m.sweepPage ?? null, sweptAt: m.sweptAt ?? null, dayPages: m.dayPages ?? null, failedPages: m.failedPages ?? null });
    backfillPage = null;
  }
  try {
    const tableId = await source.findTableId(spec.list);
    if (!tableId) return { ...result, status: "no_table", backfillPage: null };
    const load = (page: number) =>
      spec.storedOrder ? source.loadRowsPage(tableId, page) : source.loadRowsPage(tableId, page, { orderBy: spec.orderBy, ascending: false });
    const { floor, empty, newest } = await listFloor(spec, now, options.deep, options.wideMs ?? null);
    const backfillFloor = dayStart(options.backfillFrom ?? BACKFILL_FROM_DAY);

    let parsed = 0;
    let inversions = 0;
    let previous = Number.POSITIVE_INFINITY;
    let unordered = false;

    const take = async (rows: MasterDataRow[], watch: boolean) => {
      const raw: RawRow[] = [];
      let maxTime: number | null = null;
      let minTime: number | null = null;
      for (const row of rows) {
        const r = toRawListRow(spec, row);
        if (!r) continue;
        raw.push(r);
        const t = r[spec.timeColumn] == null ? null : Date.parse(String(r[spec.timeColumn]));
        if (t == null) continue;
        maxTime = maxTime == null ? t : Math.max(maxTime, t);
        minTime = minTime == null ? t : Math.min(minTime, t);
        if (watch) {
          parsed++;
          if (t > previous) inversions++;
          previous = t;
        }
      }
      if (watch && inversions > INVERSIONS_ALLOWED + Math.floor(parsed / 100)) unordered = true;
      result.rowsRead += raw.length;
      const outcome = await store(spec, raw, now);
      merge(touched, outcome.touched);
      result.inserted += outcome.inserted;
      result.changed += outcome.changed;
      return { fresh: outcome.inserted + outcome.changed, maxTime, minTime };
    };

    if (spec.storedOrder) {
      await readStoredList({
        spec,
        load,
        take: (rows) => take(rows, false),
        result,
        now,
        deadline,
        maxPages,
        wide: options.wideMs != null,
        newest,
      });
      return { ...result, backfillPage: null };
    }

    const walk = await walkPages({
      load,
      startPage: 1,
      maxPages,
      deadline,
      onPage: async (_page, rows) => {
        const page = await take(rows, true);
        if (unordered) return "stop";
        // A first read goes down to the backfill day, then the cursor takes over.
        if (empty) return page.minTime != null && page.minTime < backfillFloor ? "stop" : "continue";
        return page.fresh === 0 && page.maxTime != null && page.maxTime < floor ? "stop" : "continue";
      },
    });
    result.pagesRead = walk.pagesRead;

    if (unordered) {
      result.unordered = true;
      if (walk.totalPage != null) {
        // Stored order, newest last: from the last page backwards.
        let read = 0;
        for (let page = walk.totalPage; page > walk.pagesRead && result.pagesRead < maxPages && Date.now() < deadline; page--) {
          const { rows } = await load(page);
          result.pagesRead++;
          read++;
          const outcome = await take(rows, false);
          if (outcome.fresh === 0 && read >= 2 && options.wideMs == null) break;
        }
      }
      backfillPage = null;
    } else if (walk.reason === "budget") {
      // Not through: a later run goes on from here.
      backfillPage = backfillPage == null ? walk.nextPage : Math.min(backfillPage, walk.nextPage);
    }

    // Rows without a time sort last: a deep run reads the tail, backwards,
    // while its pages hold such rows.
    if (spec.nullableTime && options.deep && !unordered && walk.totalPage != null) {
      for (let page = walk.totalPage; page > walk.pagesRead && result.pagesRead < maxPages && Date.now() < deadline; page--) {
        const { rows } = await load(page);
        result.pagesRead++;
        const timeless = rows.some((row) => {
          const r = toRawListRow(spec, row);
          return r != null && r[spec.timeColumn] == null;
        });
        await take(rows, false);
        if (!timeless) break;
      }
    }

    // An unfinished first read goes on, one page before where it stopped.
    if (!unordered && backfillPage != null && walk.reason !== "budget" && Date.now() < deadline) {
      const rest = await walkPages({
        load,
        startPage: Math.max(1, backfillPage - 1),
        maxPages: Math.max(1, maxPages - result.pagesRead),
        deadline,
        onPage: async (_page, rows) => {
          const page = await take(rows, false);
          return page.minTime != null && page.minTime < backfillFloor ? "stop" : "continue";
        },
      });
      result.pagesRead += rest.pagesRead;
      backfillPage = rest.reason === "budget" ? rest.nextPage : null;
    }
  } catch (err) {
    result.status = failureStatus(err);
    result.error = errorText(err);
  }
  return { ...result, backfillPage };
}

// --- storedOrder lists (the buffer) ---

const DAY_MS = 86_400_000;

/** The date part of a US-format time as the gateway writes it: "12/10/2026" of "12/10/2026 1:05:00 PM". */
function usDayOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const day = raw.trim().split(/\s+/)[0];
  return /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(day) ? day : null;
}

/** The UTC day of `ms` as the gateway writes its date part ("1/1/2027"). */
export function usDay(ms: number): string {
  const t = new Date(ms);
  return `${t.getUTCMonth() + 1}/${t.getUTCDate()}/${t.getUTCFullYear()}`;
}

/**
 * The days a run looks for, today first: today, yesterday and every day back
 * to the newest stored row (at most STORED_SEARCH_DAYS). A stored row from
 * the future counts as today.
 */
export function storedSearchDays(now: number, newest: number | null): string[] {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  let from = newest == null ? today - DAY_MS : Math.floor(Math.min(newest, now) / DAY_MS) * DAY_MS;
  from = Math.min(Math.max(from, today - (STORED_SEARCH_DAYS - 1) * DAY_MS), today - DAY_MS);
  const days: string[] = [];
  for (let t = today; t >= from; t -= DAY_MS) days.push(usDay(t));
  return days;
}

/** Plain (ordinal) order of two date parts; they hold only digits and "/", which collations sort alike. */
const compareDay = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The lowest and highest date part on a page, null when no row has one. */
function dayRange(spec: ListSpec, rows: MasterDataRow[]): { min: string; max: string } | null {
  let min: string | null = null;
  let max: string | null = null;
  for (const row of rows) {
    const day = usDayOf(getValue(row.values ?? {}, spec.orderBy));
    if (day == null) continue;
    if (min == null || compareDay(day, min) < 0) min = day;
    if (max == null || compareDay(day, max) > 0) max = day;
  }
  return min == null || max == null ? null : { min, max };
}

/**
 * Finds the pages of one day in a list sorted by the text of its time and
 * reads them all (`read` stores each page it loads). Starts at `hint` (where
 * the day was last run), then searches by halves. Returns the first page of
 * the day, or where it would go when it has no rows yet; null when a page
 * without readable times stopped the search.
 */
async function findDay(
  spec: ListSpec,
  day: string,
  total: number,
  hint: number | null,
  read: (page: number) => Promise<MasterDataRow[]>,
  more: () => boolean
): Promise<number | null> {
  const range = async (page: number) => dayRange(spec, await read(page));
  let lo = 1;
  let hi = total;
  let probe = hint != null && hint >= 1 && hint <= total ? hint : Math.ceil((lo + hi) / 2);
  while (lo <= hi && more()) {
    const r = await range(probe);
    if (r == null) return null;
    if (compareDay(r.max, day) < 0) lo = probe + 1;
    else if (compareDay(r.min, day) > 0) hi = probe - 1;
    else {
      // The day may go on over the pages either side.
      let first = probe;
      let edge = r;
      for (let n = 0; n < STORED_DAY_SPREAD_PAGES && first > 1 && edge.min === day && more(); n++) {
        const next = await range(first - 1);
        if (next == null || compareDay(next.max, day) < 0) break;
        first--;
        edge = next;
      }
      let last = probe;
      edge = r;
      for (let n = 0; n < STORED_DAY_SPREAD_PAGES && last < total && edge.max === day && more(); n++) {
        const next = await range(++last);
        if (next == null) break;
        edge = next;
      }
      return first;
    }
    probe = Math.floor((lo + hi) / 2);
  }
  // Not there (yet): its rows would go in between pages hi and lo.
  for (const page of [hi, lo]) if (page >= 1 && page <= total && more()) await read(page);
  return Math.min(Math.max(lo, 1), total);
}

interface StoredContext {
  spec: ListSpec;
  load: (page: number) => Promise<SourcePage>;
  take: (rows: MasterDataRow[]) => Promise<unknown>;
  result: ListResult;
  now: number;
  deadline: number;
  maxPages: number;
  /** The reconcile: the sweep starts over from page 1. */
  wide: boolean;
  /** The newest stored row (ms), null when none. */
  newest: number | null;
}

/** Reads a storedOrder list: the day search every run, the sweep when due (head of this file). Fills `result`. */
async function readStoredList(c: StoredContext): Promise<void> {
  const { spec, result, now, deadline, maxPages } = c;
  const pages = new Map<number, MasterDataRow[]>();
  const warnings: string[] = [];
  const keep = async (page: number, rows: MasterDataRow[]) => {
    pages.set(page, rows);
    result.pagesRead++;
    await c.take(rows);
  };
  const read = async (page: number) => {
    const have = pages.get(page);
    if (have) return have;
    const { rows } = await c.load(page);
    await keep(page, rows);
    return rows;
  };
  /** A failure of OptiCloud as a whole fails the list; one of a single page is noted and passed by. */
  const passBy = (err: unknown, what: string) => {
    if (failureStatus(err) !== "error") throw err;
    warnings.push(`${spec.list}: ${what}: ${errorText(err)}`);
  };
  const more = () => result.pagesRead < maxPages && Date.now() < deadline;

  const first = await c.load(1);
  const total = first.totalPage;
  await keep(1, first.rows);

  // 1. The days new rows go to, every run.
  if (total != null && total > 1) {
    const dayPages: Record<string, number> = {};
    for (const day of storedSearchDays(now, c.newest)) {
      try {
        const at = await findDay(spec, day, total, result.dayPages?.[day] ?? null, read, more);
        if (at != null) dayPages[day] = at;
      } catch (err) {
        passBy(err, `looking for ${day}`);
      }
    }
    // Served in stored order instead, the newest rows would be last.
    if (more()) await read(total).catch((err) => passBy(err, `page ${total}`));
    result.dayPages = dayPages;
  } else {
    result.dayPages = null;
  }

  // 2. The sweep, a backstop.
  const sweptAt = Date.parse(result.sweptAt ?? "");
  const due = total == null || c.wide || result.sweepPage != null || Number.isNaN(sweptAt) || now - sweptAt >= STORED_SWEEP_INTERVAL_MS;
  if (due) {
    const full = c.wide || Number.isNaN(sweptAt);
    const limit = full ? Math.max(1, maxPages - result.pagesRead) : STORED_SWEEP_PAGES_PER_RUN;
    // A minute run leaves at least half its time left to the machine API.
    const until = full ? deadline : Date.now() + Math.max(0, deadline - Date.now()) / 2;
    const failed: Record<string, number> = { ...(result.failedPages ?? {}) };
    let page = c.wide ? 1 : Math.max(1, result.sweepPage ?? 1);
    let loaded = 0;
    let end = false;
    let retryFrom: number | null = null;
    while (loaded < limit && Date.now() < until && (total == null || page <= total)) {
      // Up to STORED_SWEEP_CONCURRENCY pages to load (pages read already this run come free).
      const batch: number[] = [];
      const room = Math.min(STORED_SWEEP_CONCURRENCY, limit - loaded);
      for (let p = page, n = 0; (total == null || p <= total) && n < room; p++) {
        batch.push(p);
        if (!pages.has(p)) n++;
      }
      const settled = await Promise.allSettled(batch.map((p) => (pages.has(p) ? Promise.resolve(null) : c.load(p))));
      for (let i = 0; i < batch.length; i++) {
        const p = batch[i];
        const s = settled[i];
        if (s.status === "fulfilled") {
          delete failed[p];
          let rows = pages.get(p) ?? [];
          if (s.value != null) {
            loaded++;
            rows = s.value.rows;
            await keep(p, rows);
          }
          if (rows.length === 0 || (total == null && rows.length < first.rows.length)) end = true;
          continue;
        }
        if (failureStatus(s.reason) !== "error") throw s.reason;
        const tries = (failed[p] ?? 0) + 1;
        if (tries >= STORED_PAGE_TRIES) {
          delete failed[p];
          warnings.push(`${spec.list}: page ${p} failed ${tries} times in a row and is skipped: ${errorText(s.reason)}`);
        } else {
          failed[p] = tries;
          retryFrom ??= p;
          warnings.push(`${spec.list}: page ${p} failed (try ${tries} of ${STORED_PAGE_TRIES}), read again next run: ${errorText(s.reason)}`);
        }
      }
      page = batch[batch.length - 1] + 1;
      if (retryFrom != null || end) break;
    }
    if (retryFrom != null) {
      result.sweepPage = retryFrom;
    } else if (end || (total != null && page > total)) {
      result.sweepPage = null;
      result.sweptAt = new Date(now).toISOString();
    } else {
      result.sweepPage = page;
    }
    result.failedPages = Object.keys(failed).length > 0 ? failed : null;
  }

  if (warnings.length > 0) {
    result.warning = warnings.join(" ");
    console.warn(`Machine sync: ${result.warning}`);
  }
}

// --- machines ---

export interface MachineStation {
  stationNo: number;
  name: string;
  kind: string;
  machineId: string;
}

/** The machines to read: config.stations of kind machine/buffer with an OptiCloud machine id. */
export async function machineStations(): Promise<MachineStation[]> {
  return withService(async (db) =>
    (
      await db.query<{ station_no: number; name: string; kind: string; opticloud_machine_id: string }>(
        `select station_no, name, kind, opticloud_machine_id from config.stations
          where kind in ('machine', 'buffer') and active
            and nullif(trim(opticloud_machine_id), '') is not null
          order by station_no`
      )
    ).map((r) => ({ stationNo: r.station_no, name: r.name, kind: r.kind, machineId: r.opticloud_machine_id.trim() }))
  );
}

export interface MachineMemory {
  /** ISO time of the last full read (today and yesterday). */
  fetchedAt?: string;
  /** ISO time of the last read of today (a today read or a full read). */
  todayAt?: string;
  /** The last local day the backfill has read (from BACKFILL_FROM_DAY). */
  backfillThrough?: string;
  counters?: string[];
  countersAt?: string;
  statesSource?: string;
  status?: JobStatus;
  error?: string | null;
  /** Per endpoint, the error of the last read where that call failed. */
  errors?: Partial<Record<MachineEndpoint, string>> | null;
}

/** The calls of one machine read, each stored or failed on its own. */
export type MachineEndpoint = "states" | "timeline" | "stops" | "runs" | "counters";

export interface MachineFetchResult {
  states: number;
  stops: number;
  counterHours: number;
  runs: number;
  inserted: number;
  changed: number;
  /** Rows deleted because OptiCloud no longer has them. */
  removed: number;
  statesSource: StatesSource;
  /** Per endpoint, the error of a call that failed. What the others brought is stored. */
  errors: Partial<Record<MachineEndpoint, string>>;
  /** The status of the failures, null when none. */
  failure: JobStatus | null;
  /** A failure that may pass by itself (unreachable, login, 5xx, 429): the days are read again. */
  transient: boolean;
}

/** How long the counter names of a machine are kept before they are asked again. */
const COUNTER_NAMES_TTL_MS = 3_600_000;
/** Counter calls (counters × days) in flight at once per machine. */
export const COUNTER_CONCURRENCY = 4;
/** An open state or stop is read again until it closes, at most this many days back (today included). */
export const OPEN_ROW_MAX_DAYS = 7;

/** A failure worth trying again soon; a 4xx or an error in the answer is not (it will not pass by itself). */
export function isTransient(err: unknown): boolean {
  if (failureStatus(err) !== "error") return true;
  const message = err instanceof Error ? err.message : String(err);
  return /failed: (5\d\d|408|429)\b|could not be reached|not JSON/i.test(message);
}

/** `fn` over `items`, at most `limit` at a time, each settled on its own, in the order of `items`. */
export async function mapSettled<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { status: "fulfilled", value: await fn(items[i]) };
      } catch (reason) {
        out[i] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const settle = <T>(p: Promise<T>): Promise<PromiseSettledResult<T>> =>
  p.then(
    (value) => ({ status: "fulfilled", value }) as const,
    (reason) => ({ status: "rejected", reason }) as const
  );

/** Deletes rows and adds the Copenhagen days of their start and end to `touched`. */
async function deleteMissing(
  db: Db,
  sql: string,
  params: unknown[],
  touched: Touched
): Promise<number> {
  const gone = await db.query<{ start_at: Date | string; end_at: Date | string | null }>(sql, params);
  for (const g of gone) {
    touched.localDays.add(dayKey(new Date(g.start_at).getTime()));
    if (g.end_at != null) touched.localDays.add(dayKey(new Date(g.end_at).getTime()));
  }
  return gone.length;
}

/**
 * Reads local days `from`..`to` of one machine and stores them. States and
 * stops are read from `openFrom` when it is earlier (an open row is read
 * again until it closes). Each call stands alone: a failed one is in
 * `errors` and what the others brought is stored. Rows OptiCloud no longer
 * has in a window it answered in full are deleted. Throws only when the
 * database does.
 */
export async function syncMachineDays(
  source: MachineApiSource,
  machineId: string,
  from: string,
  to: string,
  counters: string[],
  now: number,
  touched: Touched,
  options: { openFrom?: string; /** Read the order runs too. Default true. */ runs?: boolean } = {}
): Promise<MachineFetchResult> {
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const openFrom = options.openFrom != null && options.openFrom < from ? options.openFrom : from;
  const counterJobs = counters.flatMap((counter) => days.map((day) => ({ counter, day })));
  const [statesR, stopsR, runsR, counterR] = await Promise.all([
    settle(fetchStates(source, machineId, openFrom, to, now)),
    settle(fetchStops(source, machineId, openFrom, to)),
    options.runs === false ? null : settle(fetchRuns(source, machineId, from, to)),
    mapSettled(counterJobs, COUNTER_CONCURRENCY, (j) => fetchCounterDay(source, machineId, j.counter, j.day, now)),
  ]);

  const errors: Partial<Record<MachineEndpoint, string>> = {};
  const failed: unknown[] = [];
  const fail = (endpoint: MachineEndpoint, err: unknown, suffix = "") => {
    errors[endpoint] = `${errorText(err)}${suffix}`;
    failed.push(err);
  };
  if (statesR.status === "rejected") fail("states", statesR.reason);
  else if (statesR.value.timelineError !== undefined) fail("timeline", statesR.value.timelineError);
  if (stopsR.status === "rejected") fail("stops", stopsR.reason);
  if (runsR?.status === "rejected") fail("runs", runsR.reason);
  const counterFailures = counterR.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (counterFailures.length > 0) {
    fail("counters", counterFailures[0].reason, counterFailures.length > 1 ? ` (${counterFailures.length} of ${counterR.length} calls)` : "");
    failed.push(...counterFailures.slice(1).map((r) => r.reason));
  }

  const states = statesR.status === "fulfilled" ? statesR.value : null;
  const stops = stopsR.status === "fulfilled" ? stopsR.value : null;
  const runs = runsR?.status === "fulfilled" ? runsR.value : null;
  const hours = counterR.flatMap((r) => (r.status === "fulfilled" ? r.value : []));

  const outcome = await withService(async (db) => {
    const all = emptyTouched();
    let inserted = 0;
    let changed = 0;
    let removed = 0;
    if (states && states.exportDays.length > 0) {
      // On the days the export has, it is the truth: the timeline rows that
      // stood in go, and so do export rows it no longer has. Days it has
      // nothing for (it lags) are left alone.
      removed += await deleteMissing(
        db,
        `delete from raw.machine_states
          where machine_id = $1
            and (start_at at time zone 'Europe/Copenhagen')::date = any($2::date[])
            and (source = 'timeline' or not (start_at = any($3::timestamptz[])))
          returning start_at, end_at`,
        [machineId, states.exportDays, states.rows.filter((r) => r.source === "event_export").map((r) => r.start_at)],
        all
      );
    }
    if (stops && stops.complete) {
      const w = windowOf(openFrom, to);
      removed += await deleteMissing(
        db,
        `delete from raw.machine_stops
          where machine_id = $1 and start_at >= $2::timestamptz and start_at < $3::timestamptz
            and not (stop_id = any($4::text[]))
          returning start_at, end_at`,
        [machineId, new Date(w.start).toISOString(), new Date(w.end).toISOString(), stops.rows.map((r) => r.stop_id)],
        all
      );
    }
    if (runs) {
      const w = windowOf(from, to);
      removed += await deleteMissing(
        db,
        `delete from raw.machine_runs
          where machine_id = $1 and start_at >= $2::timestamptz and start_at < $3::timestamptz
            and not (run_key = any($4::text[]))
          returning start_at, end_at`,
        [machineId, new Date(w.start).toISOString(), new Date(w.end).toISOString(), runs.map((r) => r.run_key)],
        all
      );
    }
    for (const [spec, rows] of [
      [STATES_SPEC, states?.rows ?? []],
      [STOPS_SPEC, stops?.rows ?? []],
      [RUNS_SPEC, runs ?? []],
      [COUNTERS_SPEC, hours],
    ] as const) {
      const o = await upsertRows(db, spec, rows as unknown as RawRow[], now);
      merge(all, o.touched);
      inserted += o.inserted;
      changed += o.changed;
    }
    await queueTouched(db, all);
    return { all, inserted, changed, removed };
  });
  merge(touched, outcome.all);
  const statuses = failed.map(failureStatus);
  return {
    states: states?.rows.length ?? 0,
    stops: stops?.rows.length ?? 0,
    counterHours: hours.length,
    runs: runs?.length ?? 0,
    inserted: outcome.inserted,
    changed: outcome.changed + outcome.removed,
    removed: outcome.removed,
    statesSource: states?.source ?? "none",
    errors,
    failure: failed.length === 0 ? null : statuses.includes("error") ? "error" : statuses[0],
    transient: failed.some(isTransient),
  };
}

/**
 * The first local day of the oldest state (from the export) or stop of a
 * machine that is still open, at most OPEN_ROW_MAX_DAYS back. Null when none.
 */
export async function oldestOpenDay(machineId: string, now: number): Promise<string | null> {
  const floor = dayStart(addDays(dayKey(now), -(OPEN_ROW_MAX_DAYS - 1)));
  const rows = await withService((db) =>
    db.query<{ oldest: Date | string | null }>(
      `select min(start_at) as oldest from (
         select start_at from raw.machine_states
          where machine_id = $1 and source = 'event_export' and end_at is null and start_at >= $2::timestamptz
         union all
         select start_at from raw.machine_stops
          where machine_id = $1 and end_at is null and start_at >= $2::timestamptz
       ) open`,
      [machineId, new Date(floor).toISOString()]
    )
  );
  const oldest = rows[0]?.oldest;
  return oldest == null ? null : dayKey(new Date(oldest).getTime());
}

async function countersOf(source: MachineApiSource, machineId: string, memory: MachineMemory, now: number): Promise<string[]> {
  const at = Date.parse(memory.countersAt ?? "");
  if (memory.counters && memory.counters.length > 0 && !Number.isNaN(at) && now - at < COUNTER_NAMES_TTL_MS) {
    return memory.counters;
  }
  const names = await fetchCounterNames(source, machineId);
  memory.counters = names;
  memory.countersAt = new Date(now).toISOString();
  return names;
}

// --- the job ---

export interface MachineSyncOptions {
  now: number;
  access?: ServiceAccess;
  /** Date.now() after which nothing more is started. */
  deadline?: number;
  /** Read the machine API whatever the last read was. */
  force?: boolean;
  /** Force a deep list read (or an ordinary one). Default: deep every 5 minutes. */
  deep?: boolean;
  /** The reconcile: lists and machine API this many days back. */
  reconcileDays?: number;
  /** The first local day read. Default BACKFILL_FROM_DAY. */
  backfillFrom?: string;
}

export interface MachineSyncResult {
  status: JobStatus;
  lists: Record<string, ListResult>;
  machines: Record<
    string,
    { status: JobStatus | "skipped" | "not_supported"; error?: string; read?: MachineRead } & Partial<MachineFetchResult>
  >;
  inserted: number;
  changed: number;
  apply: MachineApplyOutcome;
  durationMs: number;
  error?: string;
}

export type MachineRead = "full" | "today";

/**
 * Which read a machine gets this run, or null for none. Plain rule: a full
 * read when its last one is MACHINE_INTERVAL_MS old (or `force`), else a
 * today read when the last read of today is MACHINE_TODAY_INTERVAL_MS old;
 * each only with its minimum time left, a full read that does not fit
 * becoming a today read.
 */
export function machineReadDue(
  mem: Pick<MachineMemory, "fetchedAt" | "todayAt">,
  now: number,
  timeLeftMs: number,
  force = false
): MachineRead | null {
  const fetchedAt = Date.parse(mem.fetchedAt ?? "");
  const lastToday = Date.parse(mem.todayAt ?? "");
  const todayAt = Number.isNaN(lastToday) ? fetchedAt : Number.isNaN(fetchedAt) ? lastToday : Math.max(fetchedAt, lastToday);
  const fullDue = force || Number.isNaN(fetchedAt) || now - fetchedAt >= MACHINE_INTERVAL_MS;
  const todayDue = fullDue || Number.isNaN(todayAt) || now - todayAt >= MACHINE_TODAY_INTERVAL_MS;
  if (fullDue && timeLeftMs >= MACHINE_FULL_MIN_MS) return "full";
  if (todayDue && timeLeftMs >= MACHINE_TODAY_MIN_MS) return "today";
  return null;
}

/**
 * The order the machines are read in this run, most overdue first, so a
 * short budget does not always leave the same machines last: first the
 * machines whose full read is due (MACHINE_INTERVAL_MS, or never made), the
 * oldest full read first; then the rest, the oldest read of today first.
 * A machine whose full read the budget turned into a today read keeps its
 * old fetchedAt, so it is first in the next run and gets its full read
 * there. Ties keep the given order.
 */
export function machineReadOrder<T extends { machineId: string }>(
  stations: readonly T[],
  memory: Readonly<Record<string, Pick<MachineMemory, "fetchedAt" | "todayAt"> | undefined>>,
  now: number
): T[] {
  const keyed = stations.map((station, index) => {
    const mem = memory[station.machineId] ?? {};
    const fetchedAt = Date.parse(mem.fetchedAt ?? "");
    const lastToday = Date.parse(mem.todayAt ?? "");
    const full = Number.isNaN(fetchedAt) ? Number.NEGATIVE_INFINITY : fetchedAt;
    const today = Math.max(full, Number.isNaN(lastToday) ? Number.NEGATIVE_INFINITY : lastToday);
    const fullDue = full === Number.NEGATIVE_INFINITY || now - full >= MACHINE_INTERVAL_MS;
    return { station, index, fullDue, key: fullDue ? full : today };
  });
  keyed.sort((a, b) => {
    if (a.fullDue !== b.fullDue) return a.fullDue ? -1 : 1;
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    return a.index - b.index;
  });
  return keyed.map((k) => k.station);
}

/**
 * One machine sync run: the lists every time, the machine API of each
 * machine (machineReadDue: a full read every MACHINE_INTERVAL_MS, a today
 * read every minute in between; machineReadOrder: most overdue first), then
 * the backfill with the time left, then
 * applyMachineChanges. Never throws: how it went is in the result and in
 * app.sync_state ("machines").
 */
export async function runMachineSync(options: MachineSyncOptions): Promise<MachineSyncResult> {
  const { now } = options;
  const started = Date.now();
  const deadline = Math.min(options.deadline ?? Number.POSITIVE_INFINITY, started + (options.reconcileDays ? 10 * MACHINE_SYNC_BUDGET_MS : MACHINE_SYNC_BUDGET_MS));
  const result: MachineSyncResult = {
    status: "ok",
    lists: {},
    machines: {},
    inserted: 0,
    changed: 0,
    apply: { status: "none" },
    durationMs: 0,
  };

  const access = options.access ?? (await getOptiCloud(now));
  if (access.status !== "ok") {
    await recordNoAccess(JOBS.machines, access, now);
    result.status = access.status;
    result.durationMs = Date.now() - started;
    return result;
  }
  const source = access.source;
  const before = await withService((db) => readState(db, JOBS.machines));
  const prev = before?.detail ?? {};
  const listMemory = { ...((prev.lists as Record<string, ListMemory> | undefined) ?? {}) };
  const machineMemory = { ...((prev.machines as Record<string, MachineMemory> | undefined) ?? {}) };
  const lastDeep = Date.parse(String(prev.lastDeepAt ?? ""));
  const deep = options.deep ?? (options.reconcileDays != null || Number.isNaN(lastDeep) || now - lastDeep >= LIST_DEEP_INTERVAL_MS);
  const wideMs = options.reconcileDays != null ? options.reconcileDays * 86_400_000 : undefined;
  const touched = emptyTouched();
  const backfillFrom = options.backfillFrom ?? BACKFILL_FROM_DAY;
  const errors: string[] = [];
  const failures: JobStatus[] = [];

  // Lists.
  for (const spec of MACHINE_LISTS) {
    const listResult = await syncList(source, spec, {
      now,
      deep,
      deadline,
      memory: listMemory[spec.list] ?? {},
      wideMs,
      touched,
      maxPages: options.reconcileDays != null ? LIST_MAX_PAGES * 5 : undefined,
      backfillFrom,
    });
    result.lists[spec.list] = listResult;
    listMemory[spec.list] = { ...listResult };
    result.inserted += listResult.inserted;
    result.changed += listResult.changed;
    if (listResult.error) {
      errors.push(`${spec.list}: ${listResult.error}`);
      failures.push(listResult.status);
    }
  }

  // Machine API.
  const stations = await machineStations().catch((err) => {
    errors.push(`config.stations: ${errorText(err)}`);
    failures.push("error");
    return [] as MachineStation[];
  });
  const today = dayKey(now);
  const yesterday = addDays(today, -1);
  /** Machines whose read this run failed in a way that may pass. */
  const transientNow = new Set<string>();
  for (const station of machineReadOrder(stations, machineMemory, now)) {
    const id = station.machineId;
    const mem: MachineMemory = { ...(machineMemory[id] ?? {}) };
    machineMemory[id] = mem;
    if (!hasMachineApi(source)) {
      result.machines[id] = { status: "not_supported" };
      mem.status = undefined;
      continue;
    }
    const read =
      options.reconcileDays != null
        ? Date.now() < deadline
          ? "full"
          : null
        : machineReadDue(mem, now, deadline - Date.now(), options.force);
    if (read == null) {
      result.machines[id] = { status: "skipped" };
      continue;
    }
    try {
      const counters = await countersOf(source, id, mem, now);
      const wanted = options.reconcileDays != null ? addDays(today, -(options.reconcileDays - 1)) : read === "full" ? yesterday : today;
      const from = wanted < backfillFrom ? backfillFrom : wanted;
      // A state or stop still open on an earlier day is read again until it
      // closes: by the full read as far back as it goes, by the today read
      // only from yesterday.
      const open = await oldestOpenDay(id, now);
      const openFloor = read === "today" ? (yesterday < backfillFrom ? backfillFrom : yesterday) : backfillFrom;
      const openFrom = open != null && open < from ? (open < openFloor ? openFloor : open) : undefined;
      const fetched = await syncMachineDays(source, id, from, today, counters, now, touched, { openFrom, runs: read === "full" });
      result.inserted += fetched.inserted;
      result.changed += fetched.changed;
      if (!fetched.transient) {
        if (read === "full") mem.fetchedAt = new Date(now).toISOString();
        mem.todayAt = new Date(now).toISOString();
      }
      if (fetched.transient) transientNow.add(id);
      mem.statesSource = fetched.statesSource;
      if (fetched.failure == null) {
        result.machines[id] = { status: "ok", read, ...fetched };
        mem.status = "ok";
        mem.error = null;
        mem.errors = null;
      } else {
        const text = Object.entries(fetched.errors)
          .map(([endpoint, e]) => `${endpoint}: ${e}`)
          .join("; ");
        result.machines[id] = { ...fetched, read, status: fetched.failure, error: text };
        mem.status = fetched.failure;
        mem.error = text;
        mem.errors = fetched.errors;
        errors.push(`${station.name}: ${text}`);
        failures.push(fetched.failure);
      }
    } catch (err) {
      const status = failureStatus(err);
      result.machines[id] = { status, error: errorText(err) };
      mem.status = status;
      mem.error = errorText(err);
      transientNow.add(id);
      errors.push(`${station.name}: ${errorText(err)}`);
      failures.push(status);
    }
  }

  // Backfill of the machine API, oldest days first, with the time left. A
  // machine whose read just failed in a way that may pass waits; a failure
  // that will not pass (a 404 of one call) does not hold the days up: what
  // the other calls bring is stored and the backfill goes on.
  if (hasMachineApi(source)) {
    for (const station of stations) {
      const id = station.machineId;
      const mem = machineMemory[id];
      if (!mem || mem.status === undefined || transientNow.has(id)) continue;
      const lastNeeded = addDays(yesterday, -1);
      const through = mem.backfillThrough ?? addDays(backfillFrom, -1);
      if (through >= lastNeeded || Date.now() >= deadline) continue;
      const from = addDays(through, 1);
      let to = addDays(from, BACKFILL_DAYS_PER_RUN - 1);
      if (to > lastNeeded) to = lastNeeded;
      try {
        const fetched = await syncMachineDays(source, id, from, to, mem.counters ?? [], now, touched);
        if (!fetched.transient) mem.backfillThrough = to;
        result.inserted += fetched.inserted;
        result.changed += fetched.changed;
        if (fetched.failure != null) {
          const text = Object.entries(fetched.errors)
            .map(([endpoint, e]) => `${endpoint}: ${e}`)
            .join("; ");
          errors.push(`${station.name} (backfill ${from}..${to}): ${text}`);
          failures.push(fetched.failure);
        }
      } catch (err) {
        errors.push(`${station.name} (backfill ${from}..${to}): ${errorText(err)}`);
        failures.push(failureStatus(err));
      }
    }
  }

  // Hand over everything queued (also what an earlier run could not).
  // At least a few seconds for the read model, so the queue always gets shorter.
  result.apply = await flushMachineChanges(now, Math.max(deadline, Date.now() + 5_000));

  if (failures.length > 0) {
    result.status = failures.find((s) => s !== "error") ?? "error";
    if (failures.includes("error")) result.status = "error";
    result.error = errors.join(" | ");
  }
  result.durationMs = Date.now() - started;

  const listsDone = Object.values(result.lists);
  const detail: Detail = {
    status: result.status,
    configured: true,
    lists: listMemory,
    machines: machineMemory,
    pagesRead: listsDone.reduce((s, l) => s + l.pagesRead, 0),
    rowsRead: listsDone.reduce((s, l) => s + l.rowsRead, 0),
    inserted: result.inserted,
    changed: result.changed,
    durationMs: result.durationMs,
    apply: result.apply,
    applyError: result.apply.status === "error" ? result.apply.error : null,
    lastDeepAt: deep && !listsDone.some((l) => l.error) ? new Date(now).toISOString() : undefined,
    lastReconcileAt: options.reconcileDays != null ? new Date(now).toISOString() : undefined,
    retryAt: null,
    missingEnv: null,
  };
  const lastError = [result.error, result.apply.status === "error" ? `Read model: ${result.apply.error}` : null]
    .filter((e): e is string => !!e)
    .join(" | ");
  await withService(async (db) => {
    const total = await db.query<{ n: number | string }>(
      `select (select count(*) from raw.schirmer_parts) + (select count(*) from raw.kmw_frames)
            + (select count(*) from raw.kmw_parts) + (select count(*) from raw.kmw_buffer) as n`
    );
    await writeState(db, JOBS.machines, {
      lastRunAt: now,
      lastSuccessAt: result.status === "ok" ? now : undefined,
      lastError: lastError.length > 0 ? lastError : null,
      rowsTotal: Number(total[0]?.n ?? 0),
      detail,
    });
  }).catch((err) => console.error("Machine sync: the status could not be written:", errorText(err)));
  if (result.status === "error") console.error("Machine sync failed:", result.error);
  return result;
}

/** The nightly wide read: lists 7 days deep, the machine API for the last 7 days. */
export function runMachineReconcile(options: Omit<MachineSyncOptions, "reconcileDays" | "force"> & { days?: number }): Promise<MachineSyncResult> {
  return runMachineSync({ ...options, reconcileDays: options.days ?? RECONCILE_MACHINE_DAYS });
}
