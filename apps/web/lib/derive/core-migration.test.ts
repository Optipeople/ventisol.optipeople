// Applies every migration (PGlite, through lib/db/testing) and writes one
// derived order into core.*, to prove that the row types of lib/derive and
// the columns of 20261116110000_core.sql are the same thing, and that the
// access rules hold: every role reads, nobody but service writes.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import type { Scan } from "@/lib/scans";
import { at, pass, PACKING, scan } from "@/lib/test-helpers";
import { loadTypical } from "@/lib/readmodel/config";
import { DEFAULT_CALENDAR } from "./calendar";
import { deriveOrder } from "./order";
import { CORE_TABLES, insertSql, toSnake, type CoreTable } from "./rows";
import { deriveStationDay, stationStatus } from "./station";
import type { DerivedOrder, MachineEventRow, OrderInfo, StationDayFactsRow } from "./types";

const el = (piece: number): Partial<Scan> => ({ barcode: `0585560501${String(piece).padStart(2, "0")}`, position: 5, piece });

const info: OrderInfo = {
  orderNo: 58556,
  customer: "Hansen Byg",
  caseName: "Skolevej 12",
  deliveryAddress: "Skolevej 12, 8000 Aarhus",
  deliveryWeek: 43,
  deliveryYear: 2026,
  expectedElements: [{ position: 5, quantity: 3, elementTypeId: "vindue_1_fag", system: "Rationel", widthMm: 1188, heightMm: 1188 }],
};

// Two elements packed, one never scanned out at assembly (listed), the third still missing.
const scans = [
  ...pass(at("07:00"), at("07:30"), el(1)),
  ...pass(at("07:10"), at("08:00"), { ...el(2), station: "Station 20", stationNo: 2 }),
  scan("In", at("07:00", "2026-10-19"), el(3)),
  ...pass(at("08:30"), at("08:40"), { ...el(1), ...PACKING }),
  ...pass(at("09:20"), at("09:30"), { ...el(2), ...PACKING }),
];
const now = at("12:00");
const ctx = {
  now,
  calendar: DEFAULT_CALENDAR,
  typical: {
    stations: [
      { stationNo: 1, kind: "assembly" as const, seconds: 600 },
      { stationNo: 7, kind: "packing" as const, seconds: 120 },
    ],
    waitBeforePackingSeconds: 300,
  },
};
const derived = deriveOrder(scans, info, ctx) as DerivedOrder;
const packingDay = deriveStationDay(7, "2026-10-21", derived.intervals, ctx) as StationDayFactsRow;
const machineEvent: MachineEventRow = {
  machine: "kmw_welding",
  stationNo: 902,
  eventType: "run",
  eventAt: new Date(at("06:10")).toISOString(),
  endedAt: new Date(at("06:12")).toISOString(),
  durationSeconds: 120,
  orderNo: 58556,
  barcode: "058556050101",
  batchId: null,
  value: 118.5,
  sourceId: "kf:frame-1",
  payload: { result: "OK", welded: true },
};

/** Columns the table fills itself, not in the row type. */
const TABLE_ONLY: Partial<Record<CoreTable, string[]>> = { machineEvents: ["id", "synced_at"] };

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
  await db.withService(async (tx) => {
    const insert = async (table: CoreTable, row: object) => {
      const { sql, values } = insertSql(table, row);
      await tx.query(sql, values);
    };
    await insert("orders", derived.order);
    for (const row of derived.elements) await insert("elements", row);
    for (const row of derived.intervals) await insert("stationIntervals", row);
    for (const row of derived.steps) await insert("orderSteps", row);
    await insert("stationDayFacts", packingDay);
    await insert("machineEvents", machineEvent);
  });
});

afterAll(() => db.close());

describe("core migration", () => {
  const samples: Record<CoreTable, object> = {
    orders: derived.order,
    elements: derived.elements[0],
    stationIntervals: derived.intervals[0],
    orderSteps: derived.steps[0],
    stationDayFacts: packingDay,
    machineEvents: machineEvent,
  };

  it.each(Object.keys(samples) as CoreTable[])("the %s row type has exactly the table's columns", async (table) => {
    const [schema, name] = CORE_TABLES[table].split(".");
    const columns = await db.withService((tx) =>
      tx.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_schema = $1 and table_name = $2",
        [schema, name]
      )
    );
    const own = TABLE_ONLY[table] ?? [];
    expect(Object.keys(samples[table]).map(toSnake).sort()).toEqual(
      columns.map((c) => c.column_name).filter((c) => !own.includes(c)).sort()
    );
  });

  it("stores the order as derived", async () => {
    const [row] = await db.withUser(testClaims("viewer"), (tx) =>
      tx.query<Record<string, unknown>>(
        `select order_no, customer, status, elements_expected, elements_packed, missing_scan_out_count,
                current_step, current_station_nos, missing_elements, forecast_basis,
                elapsed_seconds, lead_seconds, due_at, packed_at
           from core.orders where order_no = $1`,
        [58556]
      )
    );
    expect(row).toMatchObject({
      order_no: 58556,
      customer: "Hansen Byg",
      status: "in_progress",
      elements_expected: 3,
      elements_packed: 2,
      missing_scan_out_count: 1,
      current_step: "assembly",
      current_station_nos: [],
      missing_elements: [{ position: 5, subPosition: 1, expected: 3, seen: 3, packed: 2 }],
      forecast_basis: "document",
      elapsed_seconds: derived.order.elapsedSeconds,
      lead_seconds: null,
      packed_at: null,
    });
    expect(new Date(row.due_at as string).toISOString()).toBe(derived.order.dueAt);
  });

  it("the steps in the table add up to the order's elapsed time", async () => {
    const [row] = await db.withUser(testClaims("planner"), (tx) =>
      tx.query<{ steps: number; working: number; elapsed: number; elapsed_working: number; n: number }>(
        `select sum(s.duration_seconds)::int as steps, sum(s.duration_working_seconds)::int as working,
                max(o.elapsed_seconds) as elapsed, max(o.elapsed_working_seconds) as elapsed_working,
                (select count(*)::int from core.order_steps) as n
           from core.order_steps s join core.orders o using (order_no)
          where s.counts_in_lead`
      )
    );
    expect(row.n).toBe(7);
    expect(row.steps).toBe(row.elapsed);
    expect(row.working).toBe(row.elapsed_working);
  });

  it("stores elements, intervals and station day facts with arrays and jsonb intact", async () => {
    const result = await db.withUser(testClaims("ledelse"), async (tx) => ({
      elements: await tx.query<Record<string, unknown>>(
        "select barcode, station_path, element_type_id, width_mm, in_progress from core.elements order by barcode"
      ),
      intervals: await tx.query<Record<string, unknown>>(
        "select station_no, status, missing_reason, duration_seconds, local_day::text as local_day from core.station_intervals order by start_at"
      ),
      facts: await tx.query<Record<string, unknown>>(
        "select count_through, time_per_piece_seconds, gaps, by_element_type from core.station_day_facts where station_no = 7"
      ),
    }));
    expect(result.elements).toEqual([
      { barcode: "058556050101", station_path: [1, 7], element_type_id: "vindue_1_fag", width_mm: 1188, in_progress: false },
      { barcode: "058556050102", station_path: [2, 7], element_type_id: "vindue_1_fag", width_mm: 1188, in_progress: false },
      { barcode: "058556050103", station_path: [], element_type_id: "vindue_1_fag", width_mm: 1188, in_progress: false },
    ]);
    expect(result.intervals[0]).toEqual({ station_no: 1, status: "missing_out", missing_reason: "stale", duration_seconds: null, local_day: "2026-10-19" });
    expect(result.intervals).toHaveLength(5);
    expect(result.facts[0]).toMatchObject({ count_through: 2, time_per_piece_seconds: 600, gaps: packingDay.gaps, by_element_type: packingDay.byElementType });
    // The read-time status works straight off the stored row.
    const stored = result.facts[0] as unknown as StationDayFactsRow;
    expect(stationStatus({ ...packingDay, gaps: stored.gaps }, 600).status).toBe("stood_still");
  });

  it("stores a paused row and how a pass started, and refuses an unknown status", async () => {
    const paused = deriveOrder(
      [
        scan("In", at("07:00"), { ...el(1), orderNo: 58557, barcode: "058557050101" }),
        scan("Out", at("07:30"), { ...el(1), orderNo: 58557, barcode: "058557050101", event: "Pause", durationSec: 1800 }),
        scan("In", at("07:00"), { ...el(2), orderNo: 58557, barcode: "058557050102", event: "Resume" }),
      ],
      null,
      ctx
    ) as DerivedOrder;
    await db.withService(async (tx) => {
      for (const [table, rows] of [["orders", [paused.order]], ["elements", paused.elements], ["stationIntervals", paused.intervals]] as const) {
        for (const row of rows) {
          const { sql, values } = insertSql(table, row);
          await tx.query(sql, values);
        }
      }
    });
    const rows = await db.withService((tx) =>
      tx.query<Record<string, unknown>>(
        `select barcode, status, start_event, end_event, end_at is null as no_end
           from core.station_intervals where order_no = 58557 order by barcode, start_at`
      )
    );
    expect(rows).toEqual([
      { barcode: "058557050101", status: "done", start_event: null, end_event: "pause", no_end: false },
      { barcode: "058557050101", status: "paused", start_event: "pause", end_event: null, no_end: true },
      { barcode: "058557050102", status: "open", start_event: "resume", end_event: null, no_end: true },
    ]);
    await expect(
      db.withService((tx) => tx.query("update core.station_intervals set status = 'sleeping' where order_no = 58557"))
    ).rejects.toThrow(/check/i);
    await db.withService((tx) => tx.query("delete from core.orders where order_no = 58557"));
  });

  it("stores a checklist order: is_checkout, checked_out_at, elements_checked_out, packed_source checklist", async () => {
    const order = 58558;
    const piece = (n: number): Partial<Scan> => ({ ...el(n), orderNo: order, barcode: `05855805010${n}` });
    const checkOut = (time: number, n: number) =>
      scan("Out", time, { ...piece(n), ...PACKING, event: "CheckedOut", durationSec: 0 });
    const checklist = deriveOrder(
      [...pass(at("07:00"), at("07:20"), piece(1)), ...pass(at("07:20"), at("07:40"), piece(2)), checkOut(at("09:00"), 1), checkOut(at("09:10"), 2)],
      { ...info, orderNo: order, expectedElements: [{ position: 5, quantity: 2, elementTypeId: "vindue_1_fag" }] },
      ctx
    ) as DerivedOrder;
    await db.withService(async (tx) => {
      for (const [table, rows] of [["orders", [checklist.order]], ["elements", checklist.elements], ["stationIntervals", checklist.intervals]] as const) {
        for (const row of rows) {
          const { sql, values } = insertSql(table, row);
          await tx.query(sql, values);
        }
      }
    });
    const read = await db.withUser(testClaims("viewer"), async (tx) => ({
      order: await tx.query<Record<string, unknown>>(
        "select status, packed_source, elements_checked_out, missing_elements from core.orders where order_no = $1",
        [order]
      ),
      elements: await tx.query<{ checked_out_at: Date | null }>(
        "select checked_out_at from core.elements where order_no = $1 order by barcode",
        [order]
      ),
      intervals: await tx.query<Record<string, unknown>>(
        "select station_no, is_checkout, end_event from core.station_intervals where order_no = $1 order by start_at",
        [order]
      ),
      // Time per piece at packing leaves the check-outs out; they still count through.
      performance: await tx.query<Record<string, unknown>>(
        "select count_through, time_per_piece_seconds, by_element_type from rpt.station_performance('2026-10-21', '2026-10-21', 7, 'all')"
      ),
    }));
    expect(read.order).toEqual([{ status: "packed", packed_source: "checklist", elements_checked_out: 2, missing_elements: [] }]);
    expect(read.elements.map((e) => e.checked_out_at?.toISOString())).toEqual([
      new Date(at("09:00")).toISOString(),
      new Date(at("09:10")).toISOString(),
    ]);
    expect(read.intervals).toEqual([
      { station_no: 1, is_checkout: false, end_event: null },
      { station_no: 1, is_checkout: false, end_event: null },
      { station_no: 7, is_checkout: true, end_event: "checked_out" },
      { station_no: 7, is_checkout: true, end_event: "checked_out" },
    ]);
    // Order 58556's two packing passes of 10 minutes, and the two check-outs.
    expect(read.performance).toEqual([{ count_through: 4, time_per_piece_seconds: 600, by_element_type: expect.any(Array) }]);
    expect((read.performance[0].by_element_type as { count: number }[]).reduce((n, t) => n + t.count, 0)).toBe(2);
    await expect(
      db.withService((tx) => tx.query("update core.orders set packed_source = 'pallet' where order_no = $1", [order]))
    ).rejects.toThrow(/check/i);
    await db.withService((tx) => tx.query("delete from core.orders where order_no = $1", [order]));
  });

  it("a period counts pieces by visit, as the day does: the same count and time per piece", async () => {
    const order = 58559;
    const day = "2026-10-22";
    const S50 = { station: "Station 50", stationNo: 5 };
    const piece = (n: number): Partial<Scan> => ({ ...el(n), ...S50, orderNo: order, barcode: `05855905010${n}` });
    const t = (hhmm: string) => at(hhmm, day);
    const scans = [
      // Session: work, PAUSE, START, done: one piece of 50 minutes.
      scan("In", t("07:00"), piece(1)),
      scan("Out", t("07:30"), { ...piece(1), event: "Pause", durationSec: 1800 }),
      scan("In", t("08:00"), { ...piece(1), event: "Resume" }),
      scan("Out", t("08:20"), { ...piece(1), durationSec: 1200 }),
      // Old rows: out 10:00, back in 10:30 (a short break): one piece of 70 minutes.
      ...pass(t("09:00"), t("10:00"), piece(2)),
      ...pass(t("10:30"), t("10:40"), piece(2)),
      ...pass(t("11:00"), t("11:20"), piece(3)),
    ];
    const now = at("12:00", "2026-10-23");
    const sessionCtx = { ...ctx, now };
    const derivedSession = deriveOrder(scans, null, sessionCtx) as DerivedOrder;
    const dayFacts = deriveStationDay(5, day, derivedSession.intervals, sessionCtx) as StationDayFactsRow;
    expect(dayFacts).toMatchObject({ countThrough: 3, elementsThrough: 3, timePerPieceSeconds: 50 * 60 });
    await db.withService(async (tx) => {
      const rows = [
        ["orders", [derivedSession.order]],
        ["elements", derivedSession.elements],
        ["stationIntervals", derivedSession.intervals],
        ["stationDayFacts", [dayFacts]],
      ] as const;
      for (const [table, list] of rows) {
        for (const row of list) {
          const { sql, values } = insertSql(table, row);
          await tx.query(sql, values);
        }
      }
      await tx.query("insert into config.stations (station_no, name, kind, sort_order) values (5, 'Station 50', 'assembly', 50)");
    });
    try {
      for (const bucket of ["all", "day", "week"]) {
        const [period] = await db.withUser(testClaims("ledelse"), (tx) =>
          tx.query<Record<string, unknown>>(
            `select count_through, elements_through, time_per_piece_seconds, time_per_piece_working_seconds,
                    mean_piece_seconds, pass_seconds_total, by_element_type
               from rpt.station_performance($1, $1, 5, $2)`,
            [day, bucket]
          )
        );
        expect(period).toEqual({
          count_through: dayFacts.countThrough,
          elements_through: dayFacts.elementsThrough,
          time_per_piece_seconds: dayFacts.timePerPieceSeconds,
          time_per_piece_working_seconds: dayFacts.timePerPieceWorkingSeconds,
          mean_piece_seconds: dayFacts.meanPieceSeconds,
          pass_seconds_total: dayFacts.passSecondsTotal,
          by_element_type: [expect.objectContaining({ count: 3, medianSeconds: dayFacts.byElementType[0].medianSeconds })],
        });
      }
      // The forecast's typical time at the station is a piece too.
      const typical = await db.withService((tx) => loadTypical(tx, now));
      expect(typical?.stations.find((s) => s.stationNo === 5)?.seconds).toBe(50 * 60);
    } finally {
      await db.withService(async (tx) => {
        await tx.query("delete from config.stations where station_no = 5");
        await tx.query("delete from core.station_day_facts where station_no = 5");
        await tx.query("delete from core.orders where order_no = $1", [order]);
      });
    }
  });

  it("every role reads, a user of another account reads nothing", async () => {
    for (const role of ["admin", "ledelse", "planner", "viewer"] as const) {
      const [{ n }] = await db.withUser(testClaims(role), (tx) => tx.query<{ n: number }>("select count(*)::int as n from core.orders"));
      expect(n).toBe(1);
    }
    const stranger = { ...testClaims("admin"), accountId: "00000000-0000-4000-8000-00000000ffff" };
    for (const table of [...Object.values(CORE_TABLES), "core.batches", "core.batch_elements"]) {
      const [{ n }] = await db.withUser(stranger, (tx) => tx.query<{ n: number }>(`select count(*)::int as n from ${table}`));
      expect(n).toBe(0);
    }
  });

  it("no user can write, not even an admin", async () => {
    const admin = testClaims("admin");
    await expect(db.withUser(admin, (tx) => tx.query("delete from core.orders"))).rejects.toThrow(/permission denied/i);
    await expect(db.withUser(admin, (tx) => tx.query("update core.station_intervals set station = 'x'"))).rejects.toThrow(/permission denied/i);
    await expect(
      db.withUser(admin, (tx) => tx.query("insert into core.machine_events (machine, event_type, event_at) values ('schirmer', 'start', now())"))
    ).rejects.toThrow(/permission denied/i);
  });

  it("every core table has row level security on and a select policy only", async () => {
    const tables = await db.withService((tx) =>
      tx.query<{ relname: string; relrowsecurity: boolean; policies: string[] }>(
        `select c.relname, c.relrowsecurity,
                array(select p.cmd::text from pg_policies p where p.schemaname = 'core' and p.tablename = c.relname) as policies
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'core' and c.relkind = 'r' order by 1`
      )
    );
    expect(tables.map((t) => t.relname)).toEqual([
      "batch_elements", "batches", "elements", "machine_events", "order_steps", "orders", "station_day_facts", "station_intervals",
    ]);
    for (const t of tables) {
      expect(t.relrowsecurity).toBe(true);
      expect(t.policies).toEqual(["SELECT"]);
    }
    const grants = await db.withService((tx) =>
      tx.query<{ grantee: string; privilege_type: string }>(
        "select distinct grantee, privilege_type from information_schema.role_table_grants where table_schema = 'core' and grantee in ('anon', 'authenticated')"
      )
    );
    expect(grants).toEqual([{ grantee: "authenticated", privilege_type: "SELECT" }]);
  });

  it("deleting an order takes its elements, intervals and steps with it (the writer's replace)", async () => {
    await db.withService((tx) => tx.query("delete from core.orders where order_no = $1", [58556]));
    const [row] = await db.withService((tx) =>
      tx.query<{ e: number; i: number; s: number }>(
        `select (select count(*)::int from core.elements) as e,
                (select count(*)::int from core.station_intervals) as i,
                (select count(*)::int from core.order_steps) as s`
      )
    );
    expect(row).toEqual({ e: 0, i: 0, s: 0 });
  });
});
