// Fastlåste ordrer: orders not packed that have sat at one station or machine
// for longer than a threshold (default 24 h). For the station app's widget
// (GET /api/station/stuck-orders) and the portal.
//
// Where an element is: its latest pass in core.station_intervals. It is still
// at that station while the pass is open, paused (a paused row, or a done
// pass that ended in pause, hold or shift_end), or a missing scan-out that
// went stale. Not current_station_nos or open passes alone: an open pass older
// than staleOpenSeconds (36 h) is written as missing_out/stale and drops out
// of current_station_nos. A pass that was scanned out (or superseded by a
// later In at the station) means the element left: "waiting" after that
// station, listed only with includeWaiting. A done pass at packing is packed.
//
// Stuck: the order's newest activity at that station (any In, Out or pause of
// any of its elements there) is older than the threshold. One row per order
// and station; `since` is that activity, `arrivedAt` the earliest pass start
// of the elements still there.
//
// Machines: an order with no element at a station whose open route step is a
// machine step (schirmer, wait_kmw, kmw, buffer in core.order_steps) is at that
// machine since the later of the step's start and the order's last scan.
//
// Wall clock: a weekend counts. Names come from config.stations, as
// rpt.stations() gives them to the portal.

import { z } from "zod";
import { withService, withUser, type Claims, type Db } from "@/lib/db";
import { nowSchema, rows } from "@/lib/reports/shared";

export type StuckStationKind = "assembly" | "packing" | "machine" | "buffer";

/** in_progress: open pass. paused: pause, hold or shift end. no_scan_out: an In never scanned Out. waiting: scanned Out, next station not yet. machine: an open machine step. */
export type StuckState = "in_progress" | "paused" | "no_scan_out" | "waiting" | "machine";

export interface StuckOrderRow {
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  /** Null for a machine step with no station set up for it. */
  stationNo: number | null;
  stationName: string;
  kind: StuckStationKind;
  state: StuckState;
  /** ISO: the order's newest activity at this station or machine. */
  since: string;
  /** ISO: when the elements still here came in. */
  arrivedAt: string;
  /** Since `since`, one decimal. */
  hoursStuck: number;
  /** Elements of the order at this station; null at a machine. */
  elements: number | null;
}

export const stuckOrdersParams = z.object({
  now: nowSchema.optional(),
  /** Hours with no activity at the station before an order counts as stuck. */
  thresholdHours: z.number().finite().min(0).max(24 * 365).default(24),
  /** Also list elements scanned Out and not yet In at the next station. */
  includeWaiting: z.boolean().default(false),
  limit: z.number().int().min(1).max(1000).default(200),
});

/** Machine route steps and the config.stations row of each (docs/machine-data.md). */
const MACHINE_STEPS: Record<string, { stationNo: number; name: string; kind: StuckStationKind }> = {
  schirmer: { stationNo: 901, name: "Schirmer", kind: "machine" },
  wait_kmw: { stationNo: 902, name: "KMW Svejser", kind: "machine" },
  kmw: { stationNo: 902, name: "KMW Svejser", kind: "machine" },
  buffer: { stationNo: 904, name: "KMW Buffer", kind: "buffer" },
};

interface StationRaw {
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  stationNo: number;
  stationName: string | null;
  configKind: StuckStationKind | null;
  intervalKind: "assembly" | "packing";
  states: string[];
  arrivedAt: string;
  since: string;
  elements: number;
}

interface MachineRaw {
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  step: string;
  stepStartAt: string | null;
  since: string;
}

// $1 now, $2 cutoff (now - threshold), $3 include waiting.
const STATION_SQL = `
  with latest as (
    select distinct on (i.barcode)
           i.barcode, i.order_no, i.station_no, i.station_kind, i.status, i.missing_reason, i.end_event, i.start_at
      from core.station_intervals i
      join core.orders o on o.order_no = i.order_no and o.status = 'in_progress'
      join core.elements e on e.barcode = i.barcode and e.packed_at is null
     where i.start_at <= $1::timestamptz
     order by i.barcode, i.start_at desc, (i.status = 'paused') desc
  ),
  located as (
    select l.*,
           case
             when l.status = 'open' then 'in_progress'
             when l.status = 'paused' or (l.status = 'done' and l.end_event in ('pause', 'hold', 'shift_end')) then 'paused'
             when l.status = 'missing_out' and l.missing_reason = 'stale' then 'no_scan_out'
             else 'waiting'
           end as state
      from latest l
     where l.station_no <> 0
  ),
  held as (
    select * from located
     where not (state = 'waiting' and (station_kind = 'packing' or not $3::boolean))
  ),
  grp as (
    select order_no, station_no, min(station_kind) as interval_kind,
           array_agg(distinct state) as states, min(start_at) as arrived_at, count(*)::integer as elements
      from held
     group by order_no, station_no
  ),
  activity as (
    select i.order_no, i.station_no, max(greatest(i.start_at, coalesce(i.end_at, i.start_at))) as since
      from core.station_intervals i
      join grp g on g.order_no = i.order_no and g.station_no = i.station_no
     where i.start_at <= $1::timestamptz
     group by i.order_no, i.station_no
  )
  select g.order_no, nullif(btrim(o.customer), '') as customer, nullif(btrim(o.case_name), '') as case_name,
         g.station_no, c.name as station_name, c.kind as config_kind, g.interval_kind,
         g.states, g.arrived_at, a.since, g.elements
    from grp g
    join activity a on a.order_no = g.order_no and a.station_no = g.station_no
    join core.orders o on o.order_no = g.order_no
    left join config.stations c on c.station_no = g.station_no
   where a.since <= $2::timestamptz`;

// In progress, no element at a station, the open step a machine step.
const MACHINE_SQL = `
  select o.order_no, nullif(btrim(o.customer), '') as customer, nullif(btrim(o.case_name), '') as case_name,
         s.step, s.start_at as step_start_at, greatest(s.start_at, o.last_scan_at) as since
    from core.orders o
    join core.order_steps s on s.order_no = o.order_no and s.step = o.current_step and s.is_open
   where o.status = 'in_progress'
     and o.current_step in ('schirmer', 'wait_kmw', 'kmw', 'buffer')
     and greatest(s.start_at, o.last_scan_at) <= $1::timestamptz
     and not exists (select 1 from core.station_intervals i where i.order_no = o.order_no and i.station_no <> 0)`;

const STATE_RANK: StuckState[] = ["in_progress", "paused", "no_scan_out", "waiting"];

const hoursBetween = (now: number, iso: string) => Math.round((now - Date.parse(iso)) / 360_000) / 10;

/** The stuck orders on an open transaction: longest stuck first. */
export async function stuckOrdersOn(db: Db, params: z.input<typeof stuckOrdersParams> = {}): Promise<StuckOrderRow[]> {
  const p = stuckOrdersParams.parse(params);
  const now = p.now ?? Date.now();
  const cutoff = new Date(now - p.thresholdHours * 3_600_000);

  const stationRaw = await rows<StationRaw>(db, STATION_SQL, [new Date(now), cutoff, p.includeWaiting]);
  const machineRaw = await rows<MachineRaw>(db, MACHINE_SQL, [cutoff]);
  const machineNames = new Map(
    (await rows<{ stationNo: number; name: string }>(db, "select station_no, name from config.stations where station_no in (901, 902, 904)")).map(
      (s) => [s.stationNo, s.name]
    )
  );

  const out: StuckOrderRow[] = stationRaw.map((r) => ({
    orderNo: r.orderNo,
    customer: r.customer,
    caseName: r.caseName,
    stationNo: r.stationNo,
    stationName: r.stationName ?? `Station nr. ${r.stationNo}`,
    kind: r.configKind ?? r.intervalKind,
    state: STATE_RANK.find((s) => r.states.includes(s)) ?? "waiting",
    since: r.since,
    arrivedAt: r.arrivedAt,
    hoursStuck: hoursBetween(now, r.since),
    elements: r.elements,
  }));
  for (const r of machineRaw) {
    const m = MACHINE_STEPS[r.step];
    if (!m) continue;
    out.push({
      orderNo: r.orderNo,
      customer: r.customer,
      caseName: r.caseName,
      stationNo: m.stationNo,
      stationName: machineNames.get(m.stationNo) ?? m.name,
      kind: m.kind,
      state: "machine",
      since: r.since,
      arrivedAt: r.stepStartAt ?? r.since,
      hoursStuck: hoursBetween(now, r.since),
      elements: null,
    });
  }

  out.sort(
    (a, b) =>
      Date.parse(a.since) - Date.parse(b.since) || a.orderNo - b.orderNo || (a.stationNo ?? 0) - (b.stationNo ?? 0)
  );
  return out.slice(0, p.limit);
}

/** Portal: as the signed-in user (RLS: any portal role). */
export function listStuckOrders(claims: Claims, params: z.input<typeof stuckOrdersParams> = {}): Promise<StuckOrderRow[]> {
  return withUser(claims, (db) => stuckOrdersOn(db, params));
}

/** Station app: no portal login, so as service (core tables only, no rpt role check). */
export function getStuckOrders(params: z.input<typeof stuckOrdersParams> = {}): Promise<StuckOrderRow[]> {
  return withService((db) => stuckOrdersOn(db, params));
}
