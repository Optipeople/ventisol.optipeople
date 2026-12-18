// The read model writer: keeps core.* in step with raw.*.
//
// lib/sync calls these after its own transaction has committed. Each function
// opens its own service transactions (withService cannot be nested), so never
// call them from inside withUser or withService.
//
// The recipe is docs/read-model.md §9. How it is cut into transactions:
//
//   - Orders are replaced a chunk at a time: one transaction reads the chunk's
//     whole scan history and its documents, derives, deletes the chunk's rows
//     from core.orders (cascades) and inserts the new ones. Readers see the
//     old rows or the new ones, never a gap, and core.* is never emptied.
//   - Orders that can hold an open In (scanned within staleOpenSeconds, 36
//     hours) are always derived together in one transaction, so "at most Max
//     i gang elements per station" sees every open In. All other orders are
//     independent of each other and go in chunks of ORDER_CHUNK.
//   - Station days are recomputed after the orders, a stretch of at most 31
//     days per transaction.
//   - Every writing transaction takes one advisory lock (lockWriter), so a
//     rebuild and the minute sync can run at the same time.
//
// Progress and the last error are in app.sync_state under "readmodel" (the
// incremental runs) and "readmodel_rebuild" (rebuildAll). The rebuild row
// names the call that owns it (runId): a rebuild that another one took over
// stops at its next transaction instead of writing over the other's progress.

import { randomUUID } from "node:crypto";
import { withService, type Db } from "@/lib/db";
import {
  affectedBy,
  mergeStationDays,
  MIN_REAL_ORDER_NO,
  needsClockRefresh,
  type DeriveParams,
  type MachineStation,
  type StationDay,
  type TypicalTimes,
  type WorkCalendar,
} from "@/lib/derive";
import type { Scan } from "@/lib/scans";
import { addDays, dayEnd, dayKey, dayStart, MS_PER_DAY } from "@/lib/time";
import {
  DERIVE_TIME_SETTINGS,
  loadCalendar,
  loadConfig,
  loadMachineStations,
  loadTypical,
  paramsFromSettings,
  type ReadModelConfig,
} from "./config";
import {
  firstMachineDay,
  machineOrderNos,
  machineRebuildWindows,
  removeMachineEventsOutside,
  replaceMachineEventsWindow,
  replaceMachineStationDays,
  replaceOrderMachineEvents,
} from "./machine-write";
import { manualOrderNos } from "./manual-events";
import {
  clockStationDays,
  dayWindows,
  ensureStations,
  lockWriter,
  readStateDetail,
  replaceOrders,
  replaceStationDays,
  saveState,
} from "./write";

export { DERIVE_TIME_SETTINGS, TYPICAL_WINDOW_DAYS } from "./config";
export { orderInfoFromDocument, rulesFromConfig, type SeenElement } from "./orderinfo";

/** One scan that was inserted or changed in raw.scans by a sync run. */
export interface ChangedScan {
  scanId: string;
  orderNo: number;
  stationNo: number | null;
  barcode: string;
  /** Scan time, epoch milliseconds (UTC). */
  scanTime: number;
}

export interface ApplyResult {
  /** Orders whose derived rows were recomputed. */
  orders: number;
  /** (station, day) pairs whose facts were recomputed. */
  stationDays: number;
}

export interface RebuildResult extends ApplyResult {
  /** False when the time budget ran out: call rebuildAll (or continueRebuild) again to go on. */
  complete: boolean;
  /** True when another rebuild took over the progress row: this one stopped and wrote nothing more. */
  superseded?: boolean;
}

export interface RebuildOptions {
  /** Start from the beginning even when an earlier rebuild was left unfinished. */
  restart?: boolean;
  /** Orders per transaction. Default ORDER_CHUNK. */
  chunkSize?: number;
  /** Stop after this many milliseconds and leave the rest for the next call. Default: no limit. */
  budgetMs?: number;
  /** Called between two transactions, with what is done so far. For progress, and for tests. */
  onChunk?: (progress: { phase: "orders" | "days"; orders: number; stationDays: number }) => void | Promise<void>;
}

/**
 * Orders per transaction. Measured on PGlite with the fixture history (363
 * orders, 29 300 scans, 80 scans an order): rebuildAll takes about 3 seconds,
 * about 8 ms an order, so a chunk of 150 is a little over a second. A chunk
 * is eleven statements whatever its size (four reads, one delete, four
 * multi-row inserts, the lock, the progress row), so on the hosted database
 * (5 to 20 ms a round trip) the round trips add 0.1 to 0.3 seconds a chunk.
 * One incremental run with a handful of scans: 60 to 100 ms on PGlite, about
 * 35 statements in six transactions.
 */
export const ORDER_CHUNK = 150;

/** The writer's rows in app.sync_state. */
export const READMODEL_STATE = "readmodel";
export const REBUILD_STATE = "readmodel_rebuild";

/**
 * The version of the derive rules. A change to how core.* is computed from
 * the same raw rows (not only new columns) bumps it: the first sync run that
 * finds a rebuild of another version starts a full rebuild from the start
 * (continueRebuild), so a deploy brings every past figure in line.
 *
 * 2026-11-30: pieces counted by visit, pause time (docs/plan-scan-commands.md §8.3).
 * 2026-11-30: check-outs at Pakning (is_checkout, checked_out_at, elements_checked_out,
 * packed_source checklist, the Pakning span; docs/plan-packing-checklist.md §7).
 * 2026-11-30: an order with a standing check-out and nothing at assembly is at Pakning (current_step).
 * 2026-11-30: review fixes: a Pause Out before a Resume In in the same second, a late
 * Pause Out stays paused, a pause the element left ends there (paused_seconds),
 * check-outs count pieces 1 to Antal only, typical times per visit (forecast).
 * 2026-12-01: machine data (docs/machine-data.md): core.machine_events from raw.*, steps 1 to 4,
 * start at the first machine event, orders with machine events only, machine station days.
 * 2026-12-01: machine review fixes: a machine with no list rows that day is counted by its main
 * counter, no row for a station derive cannot name, list rows without a known id go to the
 * station the list's other rows name.
 * 2026-12-18: Schirmer work is the time the order's own parts were cut (each part counted back
 * from its label to the previous label on the machine, at most 5 minutes); the rest of the
 * span from the first cut to the last label is waiting, and the order starts at its first cut
 * (docs/machine-data.md §4).
 * 2026-12-18: a list position printed "5.1" is barcode sub-position 01, not 02, so a coupled
 * order no longer expects one element too many (lib/readmodel/orderinfo.ts).
 * 2026-12-18: the KMW welder's main counter is welds, not welded (MAIN_COUNTERS in
 * lib/derive/machine.ts), so a welder day without frame rows counts its welds.
 */
export const DERIVE_VERSION = "2026-12-18-welder-welds";

/** An unfinished rebuild older than this is not resumed: it starts over. */
const RESUME_MAX_AGE_MS = 24 * 3_600_000;

const uniqueSorted = (values: Iterable<number>) => [...new Set(values)].sort((a, b) => a - b);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 2000);

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += Math.max(1, size)) out.push(list.slice(i, i + Math.max(1, size)));
  return out;
}

/** Orders with a scan inside the stale window: the only ones that can hold an open In. */
async function liveOrders(db: Db, now: number, staleOpenSeconds: number): Promise<number[]> {
  const rows = await db.query<{ order_no: number }>(
    "select distinct order_no from raw.scans where scan_time > $1::timestamptz and order_no is not null",
    [new Date(now - staleOpenSeconds * 1000).toISOString()]
  );
  return rows.map((r) => r.order_no);
}

/**
 * Orders whose rows move with the clock: the ones in progress
 * (needsClockRefresh in lib/derive), and any order, packed or not, with a
 * pass that has gone stale since the order was last computed. An open In
 * turns into a missing scan-out after staleOpenSeconds (a pause simply ends), and one that was
 * superseded by another station's In is then called stale (pairHistory).
 */
async function clockOrders(db: Db, now: number, staleOpenSeconds: number): Promise<number[]> {
  const rows = await db.query<{ order_no: number; last_scan_at: Date }>(
    `select order_no, last_scan_at from core.orders
      where status = 'in_progress' and last_scan_at >= $1::timestamptz`,
    [new Date(now - 15 * MS_PER_DAY).toISOString()]
  );
  const stale = await db.query<{ order_no: number }>(
    `select distinct i.order_no
       from core.station_intervals i
       join core.orders o on o.order_no = i.order_no
      where i.status <> 'done'
        and i.start_at < $1::timestamptz
        and (i.status in ('open', 'paused')
             or (i.missing_reason = 'superseded' and o.computed_at <= i.start_at + make_interval(secs => $2::int)))`,
    [new Date(now - staleOpenSeconds * 1000).toISOString(), staleOpenSeconds]
  );
  return uniqueSorted([
    ...rows
      .filter((r) => needsClockRefresh({ status: "in_progress", lastScanAt: r.last_scan_at.toISOString() }, now))
      .map((r) => r.order_no),
    ...stale.map((r) => r.order_no),
  ]);
}

/**
 * Called first in a writing transaction. Throws when the transaction must not
 * write (see RebuildSuperseded).
 */
type Guard = (db: Db) => Promise<void>;

interface Tally {
  orders: number;
  days: StationDay[];
}

/**
 * Replaces these orders. A set that fits one chunk goes in one transaction.
 * A larger one: the orders outside the stale window in chunks, then the ones
 * inside it together.
 */
async function rebuildOrders(
  orderNos: number[],
  config: ReadModelConfig,
  now: number,
  chunkSize: number,
  guard?: Guard
): Promise<Tally> {
  const tally: Tally = { orders: 0, days: [] };
  const run = async (list: number[]) => {
    if (list.length === 0) return;
    const result = await withService(async (db) => {
      await guard?.(db);
      await lockWriter(db);
      return replaceOrders(db, list, config, now);
    });
    tally.orders += result.orders;
    tally.days = mergeStationDays(tally.days, result.days);
  };

  if (orderNos.length <= chunkSize) {
    await run(orderNos);
    return tally;
  }
  const live = new Set(await withService((db) => liveOrders(db, now, config.params.staleOpenSeconds)));
  for (const chunk of chunks(orderNos.filter((no) => !live.has(no)), chunkSize)) await run(chunk);
  await run(orderNos.filter((no) => live.has(no)));
  return tally;
}

/** Recomputes station days, a stretch of at most 31 days per transaction. */
async function rebuildStationDays(
  days: StationDay[],
  config: ReadModelConfig,
  now: number,
  between?: (window: StationDay[]) => void | Promise<void | boolean>,
  guard?: Guard
): Promise<number> {
  let count = 0;
  for (const window of dayWindows(days)) {
    count += await withService(async (db) => {
      await guard?.(db);
      await lockWriter(db);
      return replaceStationDays(db, window, config, now);
    });
    if ((await between?.(window)) === false) break;
  }
  return count;
}

const sameTypical = (a: TypicalTimes | null, b: TypicalTimes | null) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The typical times come from core.station_intervals, which this run may
 * just have changed (a late scan on an earlier day, a rebuild). When they
 * moved, the orders in progress are derived once more so their forecast
 * rests on the final figures. That makes a run repeatable: the same raw data
 * gives the same core.* whatever was there before.
 */
async function settleForecasts(
  config: ReadModelConfig,
  now: number,
  chunkSize: number,
  every: boolean,
  guard?: Guard
): Promise<Tally> {
  const next = await withService(async (db) => {
    const typical = await loadTypical(db, now);
    if (sameTypical(typical, config.typical)) return null;
    const orders = every
      ? (await db.query<{ order_no: number }>("select order_no from core.orders where status = 'in_progress'")).map(
          (r) => r.order_no
        )
      : await clockOrders(db, now, config.params.staleOpenSeconds);
    return { typical, orders };
  });
  if (!next) return { orders: 0, days: [] };
  config.typical = next.typical;
  return rebuildOrders(uniqueSorted(next.orders), config, now, chunkSize, guard);
}

async function recordFailure(name: string, now: number, error: unknown, detail: Record<string, unknown>) {
  try {
    await withService((db) =>
      saveState(db, name, now, { lastError: errorText(error), detail: { ...detail, status: "error" } })
    );
  } catch {
    // The state row is bookkeeping: the original error is the one to report.
  }
}

async function apply(
  kind: "scans" | "documents",
  changed: ChangedScan[],
  documentOrders: number[],
  now: number
): Promise<ApplyResult> {
  const started = performance.now();
  try {
    // affectedBy only needs the order, the station and the time of a scan.
    const plan = affectedBy(
      changed.map(
        (c): Scan => ({
          id: c.scanId,
          barcode: c.barcode,
          orderNo: c.orderNo,
          position: null,
          subPosition: null,
          piece: null,
          station: "",
          stationNo: c.stationNo,
          stationKind: "Assembly",
          direction: "In",
          time: c.scanTime,
          durationSec: null,
          device: null,
        })
      )
    );
    const stationNos = uniqueSorted(changed.map((c) => c.stationNo).filter((no): no is number => no != null));

    const { config, refresh } = await withService(async (db) => {
      await ensureStations(db, stationNos);
      const config = await loadConfig(db, now);
      return { config, refresh: await clockOrders(db, now, config.params.staleOpenSeconds) };
    });

    const orderNos = uniqueSorted([...plan.orderNos, ...documentOrders, ...refresh]);
    const first = await rebuildOrders(orderNos, config, now, ORDER_CHUNK);
    const second = await settleForecasts(config, now, ORDER_CHUNK, false);

    const today = dayKey(now);
    const clockDays = await withService((db) => clockStationDays(db, today));
    const stationDays = await rebuildStationDays(
      mergeStationDays(plan.stationDays, first.days, second.days, clockDays),
      config,
      now
    );

    const result: ApplyResult = { orders: orderNos.length, stationDays };
    await withService(async (db) => {
      const total = await db.query<{ n: number }>("select count(*) as n from core.orders");
      await saveState(db, READMODEL_STATE, now, {
        lastSuccessAt: now,
        lastError: null,
        rowsTotal: Number(total[0]?.n ?? 0),
        detail: {
          status: "ok",
          kind,
          changedScans: changed.length,
          changedDocuments: documentOrders.length,
          orders: result.orders,
          stationDays: result.stationDays,
          forecastsSettled: second.orders,
          ms: Math.round(performance.now() - started),
        },
      });
    });
    return result;
  } catch (error) {
    await recordFailure(READMODEL_STATE, now, error, { kind });
    throw error;
  }
}

/**
 * Recompute what new or late scans touch: their orders and station days.
 * Also refreshes what moves with the clock (orders in progress, today's
 * station days), so call it on every sync run, with an empty list when no
 * scan arrived.
 */
export async function applyScanChanges(changed: ChangedScan[], now: number): Promise<ApplyResult> {
  return apply("scans", changed, [], now);
}

/** Recompute orders whose 3E document arrived or changed (customer, delivery week, expected elements, element types). */
export async function applyDocumentChanges(orderNos: number[], now: number): Promise<ApplyResult> {
  return apply("documents", [], uniqueSorted(orderNos), now);
}

/**
 * Recompute orders whose manual events (app.order_manual_events) were set or
 * undone. Call after the write has committed, never inside a transaction.
 *
 * Runs while the user waits (a button on the order page), so it does only
 * what the mark changes: those orders, and the station days their old and new
 * passes lie on. What moves with the clock (every order in progress, today's
 * station days, the forecasts when the typical times moved) is left to the
 * minute sync (applyScanChanges), which does it on every run anyway. Going
 * through `apply` here re-derived every order in progress and every station's
 * day on each click. No row in app.sync_state: that is the sync's own record.
 */
export async function applyManualEventChanges(orderNos: number[], now: number): Promise<ApplyResult> {
  const list = uniqueSorted(orderNos.filter((no) => Number.isInteger(no)));
  if (list.length === 0) return { orders: 0, stationDays: 0 };
  const config = await withService((db) => loadConfig(db, now));
  const { days } = await rebuildOrders(list, config, now, ORDER_CHUNK);
  const stationDays = await rebuildStationDays(days, config, now);
  return { orders: list.length, stationDays };
}

/** The machine writer's row in app.sync_state. */
export const MACHINES_STATE = "readmodel_machines";

/** Longest stretch of days whose machine events are rebuilt in one read. */
const MACHINE_WINDOW_DAYS = 7;

/** Days, sorted and unique, cut into runs of consecutive days of at most MACHINE_WINDOW_DAYS. */
function dayRuns(days: string[]): { from: string; to: string }[] {
  const sorted = [...new Set(days)].sort();
  const runs: { from: string; to: string }[] = [];
  for (const day of sorted) {
    const last = runs[runs.length - 1];
    if (last && addDays(last.to, 1) === day && addDays(last.from, MACHINE_WINDOW_DAYS - 1) >= day) last.to = day;
    else runs.push({ from: day, to: day });
  }
  return runs;
}

/** Orders whose route events are re-derived from raw.* in one transaction. */
const MACHINE_ORDER_CHUNK = ORDER_CHUNK;

/** What applyMachine did not get to before its deadline. */
export interface MachineRemaining {
  /** Order numbers to hand over again on the next call. */
  orderNos: number[];
  /** Copenhagen days (yyyy-mm-dd) to hand over again on the next call. */
  localDays: string[];
}

export interface MachineApplyResult extends ApplyResult {
  /**
   * What is left when the deadline came first: keep it queued and hand it to
   * the next call (with whatever was queued meanwhile). Empty lists when all
   * was done. Today's machine station days are always refreshed.
   */
  remaining: MachineRemaining;
}

export interface MachineApplyOptions {
  /**
   * Epoch ms (Date.now()): no new piece of the input (a window of days, a
   * chunk of orders) starts after it. At least one piece is always done, with
   * all that follows from it (its orders and station days), so every call
   * gets on. Default: no limit.
   */
  deadline?: number;
}

/**
 * Machine data into core.* (docs/machine-data.md §3 to §5). The sync calls it
 * after every run through lib/readmodel/machines.ts, with the orders and
 * Copenhagen days whose raw machine rows were inserted or changed (empty
 * lists when nothing changed):
 *
 *   1. core.machine_events of those days (by event_at, at most
 *      MACHINE_WINDOW_DAYS a transaction) and of those orders (their route
 *      events, whatever their time, MACHINE_ORDER_CHUNK a transaction);
 *   2. every real order whose route events changed, plus the orders named,
 *      through the order rebuild (steps 5 to 7 stay right, and the station
 *      days of their passes follow);
 *   3. the machine station days of those days, of the days the changed events
 *      lie on, and today (it moves with the clock), for every machine station.
 *
 * With `deadline` a piece of the input (a window of days, a chunk of named
 * orders) starts only before it; what follows from the pieces done (the
 * orders they touched, their station days) is always finished, and so are
 * today's machine station days. The pieces not started come back in
 * `remaining`. Handing them over again is safe: every step is a replace.
 *
 * With nothing changed only step 3 for today runs: two short transactions.
 */
export async function applyMachine(
  changes: { orderNos: number[]; localDays: string[] },
  now: number,
  options: MachineApplyOptions = {}
): Promise<MachineApplyResult> {
  const started = performance.now();
  const today = dayKey(now);
  const localDays = [...new Set(changes.localDays.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
  const allNamed = uniqueSorted(changes.orderNos.filter((no) => Number.isInteger(no)));
  const deadline = options.deadline ?? Infinity;
  let worked = false;
  /** True once the deadline passed, but never before the first piece of work. */
  const over = () => worked && Date.now() >= deadline;
  const leftDays = new Set<string>();
  const leftOrders = new Set<number>();
  try {
    let orders = 0;
    let events = 0;
    let days: StationDay[] = [];
    let config: { calendar: WorkCalendar; params: DeriveParams; machines: MachineStation[] };
    const doneDays: string[] = [];

    if (localDays.length === 0 && allNamed.length === 0) {
      config = await withService(async (db) => ({
        calendar: await loadCalendar(db),
        params: paramsFromSettings(await db.query<{ key: string; value: unknown }>("select key, value from config.settings")),
        machines: await loadMachineStations(db),
      }));
    } else {
      const full = await withService((db) => loadConfig(db, now));
      config = full;
      const touched = new Set<number>(allNamed.filter((no) => no >= MIN_REAL_ORDER_NO));
      let touchedDays: StationDay[] = [];

      // 1. Events: a window of days, or a chunk of orders, per transaction.
      for (const run of dayRuns(localDays)) {
        const runDays: string[] = [];
        for (let d = run.from; d <= run.to; d = addDays(d, 1)) runDays.push(d);
        if (over()) {
          runDays.forEach((d) => leftDays.add(d));
          continue;
        }
        const result = await withService(async (db) => {
          await lockWriter(db);
          return replaceMachineEventsWindow(db, dayStart(run.from), dayEnd(run.to), full.machines, now);
        });
        worked = true;
        events += result.events;
        result.orderNos.forEach((no) => touched.add(no));
        touchedDays = mergeStationDays(touchedDays, result.days);
        doneDays.push(...runDays);
      }
      for (const chunk of chunks(allNamed, MACHINE_ORDER_CHUNK)) {
        if (over()) {
          for (const no of chunk) {
            leftOrders.add(no);
            touched.delete(no);
          }
          continue;
        }
        const byOrder = await withService(async (db) => {
          await lockWriter(db);
          return replaceOrderMachineEvents(db, chunk, full.machines, now);
        });
        worked = true;
        events += byOrder.events;
        byOrder.orderNos.forEach((no) => touched.add(no));
        touchedDays = mergeStationDays(touchedDays, byOrder.days);
      }

      // 2. The orders whose route events changed, and the ones named.
      const rebuilt = await rebuildOrders(uniqueSorted(touched), full, now, ORDER_CHUNK);
      orders = rebuilt.orders;
      // The scan stations' days of the rebuilt orders' passes (unchanged as a
      // rule, but an order rebuild may move an open pass).
      days = mergeStationDays(rebuilt.days, touchedDays);
      const scanDays = rebuilt.days.filter((d) => !full.machines.some((m) => m.stationNo === d.stationNo));
      if (scanDays.length > 0) await rebuildStationDays(scanDays, full, now);
    }

    // 3. Machine station days: the days done, the days the changed events lie
    //    on, and today.
    const isMachine = (d: StationDay) => config.machines.some((m) => m.stationNo === d.stationNo);
    const machineDays = mergeStationDays(
      days.filter(isMachine),
      config.machines.flatMap((m) => doneDays.map((localDay) => ({ stationNo: m.stationNo, localDay })))
    ).filter((d) => d.localDay < today);
    let stationDays = 0;
    for (const window of dayWindows(machineDays)) {
      stationDays += await withService(async (db) => {
        await lockWriter(db);
        return replaceMachineStationDays(db, window, config, now);
      });
    }
    const todays = config.machines.map((m) => ({ stationNo: m.stationNo, localDay: today }));
    if (todays.length > 0) {
      stationDays += await withService(async (db) => {
        await lockWriter(db);
        return replaceMachineStationDays(db, todays, config, now);
      });
    }

    const remaining: MachineRemaining = { orderNos: uniqueSorted(leftOrders), localDays: [...leftDays].sort() };
    const result: MachineApplyResult = { orders, stationDays, remaining };
    await withService((db) =>
      saveState(db, MACHINES_STATE, now, {
        lastSuccessAt: now,
        lastError: null,
        detail: {
          status: "ok",
          localDays: localDays.length,
          namedOrders: allNamed.length,
          events,
          orders,
          stationDays,
          remainingOrders: remaining.orderNos.length,
          remainingDays: remaining.localDays.length,
          ms: Math.round(performance.now() - started),
        },
      })
    );
    return result;
  } catch (error) {
    await recordFailure(MACHINES_STATE, now, error, { localDays, orderNos: allNamed.length });
    throw error;
  }
}

interface RebuildProgress {
  status: "running" | "done" | "error";
  /**
   * Who owns the row: every call of rebuildAll takes a new id, also when it
   * resumes. A call only writes while the row still holds its id.
   */
  runId: string;
  startedAt: string;
  phase: "orders" | "days";
  /** Phase orders: the last order number of the last finished chunk. */
  orderCursor: number | null;
  /** Phase days: the last day finished. */
  dayCursor: string | null;
  /**
   * Phase orders, step 0 (core.machine_events from raw.*): the last day of the
   * last window finished, "done" once the step is through. Missing: not begun.
   */
  machineCursor?: string | null;
  orders: number;
  stationDays: number;
  /** DERIVE_VERSION of the code that ran it. Missing on rebuilds before it existed. */
  deriveVersion?: string;
}

/** Thrown inside a rebuild's transaction once another rebuild owns the progress row. */
class RebuildSuperseded extends Error {
  constructor() {
    super("Another rebuild took over.");
  }
}

/** Locks the progress row and checks it still names `runId`. */
async function assertOwner(db: Db, runId: string): Promise<void> {
  const rows = await db.query<{ run_id: string | null }>(
    "select detail->>'runId' as run_id from app.sync_state where name = $1 for update",
    [REBUILD_STATE]
  );
  if (rows[0]?.run_id !== runId) throw new RebuildSuperseded();
}

function resumable(detail: Record<string, unknown> | null, now: number): RebuildProgress | null {
  if (!detail || (detail.status !== "running" && detail.status !== "error")) return null;
  if (detail.phase !== "orders" && detail.phase !== "days") return null;
  const startedAt = typeof detail.startedAt === "string" ? Date.parse(detail.startedAt) : NaN;
  if (!Number.isFinite(startedAt) || now - startedAt > RESUME_MAX_AGE_MS || startedAt > now) return null;
  return detail as unknown as RebuildProgress;
}

/**
 * Throw away core.* and build it again from raw.*. Safe to run at any time,
 * also while the minute sync runs: orders are replaced chunk by chunk, each
 * in its own transaction, and nothing is truncated, so readers always see a
 * full core.*. Rows of orders that raw.scans no longer holds are removed, and
 * so are station days nothing touches any more.
 *
 * Resumable: progress is kept in app.sync_state ("readmodel_rebuild"). A call
 * that finds an unfinished rebuild less than a day old goes on where it
 * stopped, unless `restart` is set. With `budgetMs` it stops in time and
 * returns `complete: false`.
 *
 * One at a time: each call claims the progress row with its own id, and
 * every writing transaction first checks (under a row lock) that the row
 * still holds it. A call that finds another call's id has been overtaken:
 * it stops without writing and returns `complete: false, superseded: true`.
 */
export async function rebuildAll(now: number, options: RebuildOptions = {}): Promise<RebuildResult> {
  const chunkSize = options.chunkSize ?? ORDER_CHUNK;
  const deadline = options.budgetMs != null ? performance.now() + options.budgetMs : Infinity;
  const started = performance.now();
  const runId = randomUUID();
  const guard: Guard = (db) => assertOwner(db, runId);
  let progress: RebuildProgress = {
    status: "running",
    runId,
    startedAt: new Date(now).toISOString(),
    phase: "orders",
    orderCursor: null,
    dayCursor: null,
    orders: 0,
    stationDays: 0,
    deriveVersion: DERIVE_VERSION,
  };
  const result: RebuildResult = { orders: 0, stationDays: 0, complete: false };
  const save = async (db: Db) => {
    await guard(db);
    await saveState(db, REBUILD_STATE, now, { lastError: null, detail: { ...progress } });
  };
  const report = () =>
    options.onChunk?.({ phase: progress.phase, orders: progress.orders, stationDays: progress.stationDays });

  try {
    const { config, live } = await withService(async (db) => {
      // The claim. The row lock makes a rebuild that is writing finish its
      // transaction first; its next one then sees this id and stops.
      await db.query("select 1 from app.sync_state where name = $1 for update", [REBUILD_STATE]);
      const prior = options.restart ? null : resumable(await readStateDetail(db, REBUILD_STATE), now);
      if (prior?.deriveVersion === DERIVE_VERSION) progress = { ...prior, status: "running", runId };
      await ensureStations(db, null);
      const config = await loadConfig(db, now);
      const live = await liveOrders(db, now, config.params.staleOpenSeconds);
      await saveState(db, REBUILD_STATE, now, { lastError: null, detail: { ...progress } });
      return { config, live: new Set(live) };
    });

    // 0. core.machine_events from raw.* (docs/machine-data.md §3), before the
    //    orders that read it: a window of days per transaction (one read of
    //    the raw rows each), resumable, then what lies outside every window
    //    goes. Readers see the old events or the new ones, never none.
    if (progress.phase === "orders" && progress.orderCursor == null && progress.machineCursor !== "done") {
      const windows = await withService((db) => machineRebuildWindows(db));
      for (const w of windows) {
        if (progress.machineCursor != null && w.to <= progress.machineCursor) continue;
        await withService(async (db) => {
          await guard(db);
          await lockWriter(db);
          await replaceMachineEventsWindow(db, dayStart(w.from), dayEnd(w.to), config.machines, now);
          progress.machineCursor = w.to;
          await save(db);
        });
        if (performance.now() > deadline) return result;
      }
      await withService(async (db) => {
        await guard(db);
        await lockWriter(db);
        await removeMachineEventsOutside(
          db,
          windows.length > 0 ? { from: windows[0].from, to: windows[windows.length - 1].to } : null
        );
        progress.machineCursor = "done";
        await save(db);
      });
    }

    // Then every order: scanned, with machine events, or with manual events.
    const all = await withService(async (db) => {
      const scanned = await db.query<{ order_no: number }>(
        "select distinct order_no from raw.scans where order_no is not null order by order_no"
      );
      return uniqueSorted([
        ...scanned.map((r) => r.order_no),
        ...(await machineOrderNos(db)),
        ...(await manualOrderNos(db)),
      ]);
    });

    if (progress.phase === "orders") {
      // 1. Every order that cannot hold an open In, by order number, resumable.
      const cursor = progress.orderCursor;
      const rest = all.filter((no) => !live.has(no) && (cursor == null || no > cursor));
      for (const chunk of chunks(rest, chunkSize)) {
        await withService(async (db) => {
          await lockWriter(db);
          const done = await replaceOrders(db, chunk, config, now);
          progress.orders += done.orders;
          progress.orderCursor = chunk[chunk.length - 1];
          await save(db);
        });
        result.orders += chunk.length;
        await report();
        if (performance.now() > deadline) return result;
      }

      // 2. The orders that can: together.
      const liveList = all.filter((no) => live.has(no));
      if (liveList.length > 0) {
        await withService(async (db) => {
          await guard(db);
          await lockWriter(db);
          await replaceOrders(db, liveList, config, now);
        });
        progress.orders += liveList.length;
        result.orders += liveList.length;
        await report();
      }

      // 3. Orders that neither raw.scans nor core.machine_events holds any
      //    more. Checked against the tables themselves, not the list read
      //    above: an order that arrived since then must stay.
      await withService(async (db) => {
        await guard(db);
        await lockWriter(db);
        await db.query(
          `delete from core.orders o
            where not exists (select 1 from raw.scans s where s.order_no = o.order_no)
              and not exists (
                select 1 from core.machine_events e
                 where e.order_no = o.order_no
                   and ((e.machine = 'schirmer' and e.event_type = 'part')
                        or (e.event_type = 'run' and e.machine in ('kmw_welding', 'kmw_corner_cleaning', 'buffer'))))`
        );
      });

      // 4. The forecasts, on the typical times of the rebuilt history.
      await settleForecasts(config, now, chunkSize, true, guard);

      progress.phase = "days";
      progress.dayCursor = null;
      await withService(save);
      await report();
    }

    // 5. Every station day from the first pass (or the first stored row) to today.
    const today = dayKey(now);
    const range = await withService(async (db) => {
      const first = await db.query<{ first_start: Date | null; first_day: string | null }>(
        `select (select min(start_at) from core.station_intervals) as first_start,
                (select min(local_day) from core.station_day_facts) as first_day`
      );
      const stations = await db.query<{ station_no: number }>(
        `select station_no from core.station_intervals
         union
         select station_no from core.station_day_facts
         union
         select distinct station_no from core.machine_events where station_no is not null
         order by station_no`
      );
      return { ...first[0], firstMachine: await firstMachineDay(db), stations: stations.map((s) => s.station_no) };
    });
    const candidates = [
      range.first_start ? dayKey(range.first_start.getTime()) : null,
      range.first_day,
      range.firstMachine,
    ].filter((d): d is string => d != null);
    const days: StationDay[] = [];
    if (candidates.length > 0) {
      let day = candidates.sort()[0];
      if (progress.dayCursor != null && progress.dayCursor >= day) day = addDays(progress.dayCursor, 1);
      for (; day <= today; day = addDays(day, 1)) {
        for (const stationNo of range.stations) days.push({ stationNo, localDay: day });
      }
    }
    let stopped = false;
    await rebuildStationDays(days, config, now, async (window) => {
      progress.dayCursor = window[window.length - 1].localDay;
      progress.stationDays += window.length;
      result.stationDays += window.length;
      await withService(save);
      await report();
      stopped = performance.now() > deadline && progress.dayCursor < today;
      return !stopped;
    }, guard);
    if (stopped) return result;

    progress.status = "done";
    await withService(async (db) => {
      await guard(db);
      const total = await db.query<{ n: number }>("select count(*) as n from core.orders");
      await saveState(db, REBUILD_STATE, now, {
        lastSuccessAt: now,
        lastError: null,
        rowsTotal: Number(total[0]?.n ?? 0),
        detail: { ...progress, ms: Math.round(performance.now() - started) },
      });
    });
    result.complete = true;
    return result;
  } catch (error) {
    if (error instanceof RebuildSuperseded) return { ...result, complete: false, superseded: true };
    // Filed only while the row is still ours: never over another rebuild's progress.
    try {
      await withService(async (db) => {
        await guard(db);
        await saveState(db, REBUILD_STATE, now, {
          lastError: errorText(error),
          detail: { ...progress, status: "error" },
        });
      });
    } catch {
      // Bookkeeping: the original error is the one to report.
    }
    throw error;
  }
}

/**
 * Goes on with a rebuild that was left unfinished (a time budget ran out, or
 * the process died). Does nothing when there is none. For the cron run.
 *
 * Starts a full rebuild instead when the last one (finished or not) was made
 * by other derive rules than these (DERIVE_VERSION), or there never was one:
 * the first run after a deploy that changed the rules rebuilds everything.
 */
export async function continueRebuild(now: number, options: Omit<RebuildOptions, "restart"> = {}): Promise<RebuildResult> {
  const { pending, outdated } = await withService(async (db) => {
    const detail = await readStateDetail(db, REBUILD_STATE);
    return { pending: resumable(detail, now), outdated: detail?.deriveVersion !== DERIVE_VERSION };
  });
  if (outdated) return rebuildAll(now, { ...options, restart: true });
  if (!pending) return { orders: 0, stationDays: 0, complete: true };
  return rebuildAll(now, options);
}

// ---------------------------------------------------------------------------
// When configuration changes
// ---------------------------------------------------------------------------

/**
 * Call after a commit that changed config.calendar_shifts or
 * config.calendar_closed_days. Every *_working_seconds column, the station
 * days' shift figures and the forecasts rest on the calendar, so everything
 * is rebuilt, from the start.
 */
export function onCalendarChanged(now: number, options: Omit<RebuildOptions, "restart"> = {}): Promise<RebuildResult> {
  return rebuildAll(now, { ...options, restart: true });
}

/**
 * Call after a commit that changed config.stations.max_open ("Max i gang").
 * Which open Ins are in progress and which are missing scan-outs rests on it
 * (pairHistory), and with them every time and the split time, so everything
 * is rebuilt, from the start.
 */
export function onMaxOpenChanged(now: number, options: Omit<RebuildOptions, "restart"> = {}): Promise<RebuildResult> {
  return rebuildAll(now, { ...options, restart: true });
}

/**
 * Call after a commit that changed config.calculated_times. Split time is
 * weighed by them (parallel_split "calculated"), so the split columns and
 * the touch times on them are rebuilt, from the start. Nothing is done while
 * the split is equal or no station has "Max i gang" above 1: a station that
 * works one element at a time has (nearly) no time to share, and the next
 * rebuild catches up the rest.
 */
export async function onCalculatedTimesChanged(
  now: number,
  options: Omit<RebuildOptions, "restart"> = {}
): Promise<RebuildResult> {
  const needed = await withService(async (db) => {
    const rows = await db.query<{ needed: boolean }>(
      `select exists (select 1 from config.stations where max_open > 1)
              and coalesce((select value #>> '{}' from config.settings where key = 'parallel_split'), 'calculated')
                  <> 'equal' as needed`
    );
    return rows[0]?.needed === true;
  });
  if (!needed) return { orders: 0, stationDays: 0, complete: true };
  return rebuildAll(now, { ...options, restart: true });
}

/**
 * Call after a commit that changed rows of config.settings, with the keys
 * that changed. Only the keys in DERIVE_TIME_SETTINGS are stored in core.*
 * and need a rebuild. Every other key (deduct_off_shift and the thresholds)
 * is applied when a report is read: nothing is done for them.
 */
export async function onSettingsChanged(
  keys: string[],
  now: number,
  options: Omit<RebuildOptions, "restart"> = {}
): Promise<RebuildResult> {
  const stored: readonly string[] = DERIVE_TIME_SETTINGS;
  if (!keys.some((key) => stored.includes(key))) return { orders: 0, stationDays: 0, complete: true };
  return rebuildAll(now, { ...options, restart: true });
}

/**
 * Call after a commit that changed config.element_types (a recognition rule,
 * the sort order, active). The element type of every element of an order
 * with a document is worked out again.
 */
export async function onElementTypesChanged(now: number): Promise<ApplyResult> {
  const orders = await withService((db) =>
    db.query<{ order_no: number }>(
      `select distinct d.order_no from raw.order_documents d
        where d.order_no is not null and jsonb_typeof(d.parsed) = 'object'
          and exists (select 1 from core.orders o where o.order_no = d.order_no)`
    )
  );
  return applyDocumentChanges(orders.map((o) => o.order_no), now);
}
