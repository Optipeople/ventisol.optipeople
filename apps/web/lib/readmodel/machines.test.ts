// Machine data through the writer against a real Postgres (PGlite): raw.*
// machine rows in, core.machine_events, steps 1 to 4 and the machine station
// days out (docs/machine-data.md §3 to §5).

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import { at } from "@/lib/test-helpers";
import { seedMachineStations } from "./fixture-seed";
import { applyScanChanges, MACHINES_STATE, rebuildAll, type ChangedScan } from "./index";
import { applyMachineChanges } from "./machines";

const SCHIRMER_ID = "ef5f0f3c-baa6-45ec-aa00-08d85ecb2d4c";
const WELDER_ID = "29ae359e-43bc-4ede-357d-08df4f7b5cd8";
const BUFFER_ID = "14fb9a26-5ef7-4c73-12ad-08df4f8d3d27";

/** Wednesday 2026-10-21, 12:00 in Copenhagen: the day shift is running. */
const NOW = at("12:00");
const DAY = "2026-10-21";
const SCANNED = 58600;
const MACHINE_ONLY = 58601;
const TEST_ORDER = 2;
const el = (order: number, piece: number) => `0${order}0501${String(piece).padStart(2, "0")}`;
const iso = (ms: number) => new Date(ms).toISOString();

let db: TestDb;
const query = <T>(sql: string, params: unknown[] = []) => db.withService((q) => q.query<T>(sql, params));

async function insert(table: string, rows: Record<string, unknown>[]) {
  if (rows.length === 0) return;
  const columns = Object.keys(rows[0]);
  await query(
    `insert into ${table} (${columns.join(", ")})
     select ${columns.join(", ")} from jsonb_populate_recordset(null::${table}, $1::jsonb)`,
    [JSON.stringify(rows)]
  );
}

const scan = (id: string, order: number, piece: number, station: number, direction: "In" | "Out", time: number) => ({
  scan_id: id,
  barcode: el(order, piece),
  order_no: order,
  position: 5,
  sub_position: 1,
  piece,
  station: station === 7 ? "Pakning" : "Station 10",
  station_no: station,
  station_kind: station === 7 ? "Packing" : "Assembly",
  direction,
  scan_time: iso(time),
  duration_sec: null,
  device: "PC",
});

/** Order SCANNED went Schirmer, KMW, buffer, assembly and packing; MACHINE_ONLY is in the buffer now. */
async function seedRaw() {
  await insert("raw.scans", [
    scan("a1", SCANNED, 1, 1, "In", at("08:00")),
    scan("a2", SCANNED, 1, 1, "Out", at("09:00")),
    scan("a3", SCANNED, 1, 7, "In", at("09:30")),
    scan("a4", SCANNED, 1, 7, "Out", at("09:40")),
  ]);
  await insert("raw.schirmer_parts", [
    { part_id: "P1", element_barcode: el(SCANNED, 1), order_no: SCANNED, lot: "L1", length_mm: 1188, label_time: iso(at("06:00")) },
    { part_id: "P2", element_barcode: el(SCANNED, 1), order_no: SCANNED, lot: "L1", length_mm: 1188, label_time: iso(at("06:20")) },
    { part_id: "P3", element_barcode: el(MACHINE_ONLY, 1), order_no: MACHINE_ONLY, lot: "L2", length_mm: 900, label_time: iso(at("07:00")) },
    { part_id: "P0", element_barcode: null, order_no: TEST_ORDER, lot: null, length_mm: null, label_time: iso(at("07:05")) },
  ]);
  await insert("raw.kmw_frames", [
    { frame_key: "F1", element_barcode: el(SCANNED, 1), order_no: SCANNED, weld_start: iso(at("06:30")), left_welder: iso(at("06:35")), buffer_infeed: iso(at("06:45")), cleaner_sec: 300, total_sec: 280, machine_id: WELDER_ID },
    { frame_key: "F2", element_barcode: el(MACHINE_ONLY, 1), order_no: MACHINE_ONLY, weld_start: iso(at("07:30")), left_welder: iso(at("07:34")), total_sec: 230, machine_id: WELDER_ID },
  ]);
  await insert("raw.kmw_parts", [
    { part_key: "K1", element_barcode: el(SCANNED, 1), order_no: SCANNED, entered_buffer: iso(at("06:45")), left_buffer: iso(at("08:00")), buffer_minutes: 75, machine_id: BUFFER_ID },
    { part_key: "K2", element_barcode: el(MACHINE_ONLY, 1), order_no: MACHINE_ONLY, entered_buffer: iso(at("07:40")), left_buffer: null, machine_id: BUFFER_ID },
    { part_key: "K0", element_barcode: null, order_no: TEST_ORDER, entered_buffer: iso(at("07:10")), left_buffer: iso(at("07:20")), buffer_minutes: 10, machine_id: BUFFER_ID },
  ]);
  await insert("raw.kmw_buffer", [
    { slot_time: iso(at("08:00")), percent_occupied: 40, parts: 12, elements: 5, orders: 2, machine_id: BUFFER_ID },
    { slot_time: iso(at("08:05")), percent_occupied: 41, parts: 13, elements: 5, orders: 2, machine_id: BUFFER_ID },
  ]);
  await insert("raw.machine_states", [
    { machine_id: SCHIRMER_ID, start_at: iso(at("06:00")), end_at: iso(at("07:00")), state: "running", source: "event_export" },
    { machine_id: SCHIRMER_ID, start_at: iso(at("07:00")), end_at: iso(at("07:30")), state: "stopped", source: "event_export" },
    { machine_id: SCHIRMER_ID, start_at: iso(at("07:30")), end_at: null, state: "running", source: "event_export" },
    { machine_id: "not-a-station", start_at: iso(at("06:00")), end_at: null, state: "running", source: "event_export" },
  ]);
  await insert("raw.machine_stops", [
    { stop_id: "S1", machine_id: SCHIRMER_ID, start_at: iso(at("07:00")), end_at: iso(at("07:30")), reason: "Materiale", category_name: "Mangler", is_planned: false, duration_seconds: 1800 },
  ]);
  await insert("raw.machine_counter_hours", [
    { machine_id: SCHIRMER_ID, counter: "snit", hour_start: iso(at("06:00")), produced: 2, rejected: 0 },
  ]);
  await insert("raw.machine_runs", [
    { run_key: `${SCHIRMER_ID}:1:1:${iso(at("06:00"))}`, machine_id: SCHIRMER_ID, order_number: "L1", start_at: iso(at("06:00")), end_at: iso(at("06:30")), counters: [{ name: "snit", produced: 2, rejected: 0 }] },
  ]);
}

const changed = (): ChangedScan[] =>
  ["a1", "a2", "a3", "a4"].map((id, i) => ({
    scanId: id,
    orderNo: SCANNED,
    stationNo: i < 2 ? 1 : 7,
    barcode: el(SCANNED, 1),
    scanTime: [at("08:00"), at("09:00"), at("09:30"), at("09:40")][i],
  }));

const steps = (order: number) =>
  query<{ step: string; source: string; start_at: Date | null; end_at: Date | null; duration_seconds: number | null; counts_in_lead: boolean; is_open: boolean }>(
    "select step, source, start_at, end_at, duration_seconds, counts_in_lead, is_open from core.order_steps where order_no = $1 order by seq",
    [order]
  );
const orderRow = async (order: number) =>
  (await query<Record<string, unknown>>("select * from core.orders where order_no = $1", [order]))[0];

/** core.machine_events, core.orders, core.order_steps and core.station_day_facts, without synced and computed times. */
async function snapshot() {
  const tables: [string, string, string[]][] = [
    ["core.machine_events", "source_id", ["id", "synced_at"]],
    ["core.orders", "order_no", ["computed_at"]],
    ["core.order_steps", "order_no, step", []],
    ["core.station_day_facts", "station_no, local_day", ["computed_at"]],
  ];
  const out: Record<string, unknown[]> = {};
  for (const [table, key, drop] of tables) {
    const rows = await query<{ row: Record<string, unknown> }>(`select to_jsonb(t) as row from ${table} t order by ${key}`);
    out[table] = rows.map((r) => {
      for (const d of drop) delete r.row[d];
      return r.row;
    });
  }
  return out;
}

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);

beforeEach(async () => {
  await db.reset();
  await seedMachineStations(db);
  await seedRaw();
});

afterAll(() => db.close());

describe("applyMachineChanges", () => {
  it("counts a Schirmer cut back to the previous label on the machine, whatever its order", async () => {
    // A test part is labelled 06:58, two minutes before MACHINE_ONLY's only part.
    await insert("raw.schirmer_parts", [
      { part_id: "P9", element_barcode: null, order_no: TEST_ORDER, lot: null, length_mm: null, label_time: iso(at("06:58")) },
    ]);
    await applyMachineChanges({ orderNos: [SCANNED, MACHINE_ONLY, TEST_ORDER], localDays: [DAY] }, NOW);
    const work = (order: number) =>
      query<{ start_at: Date; end_at: Date; work_seconds: number; wait_seconds: number }>(
        "select start_at, end_at, work_seconds, wait_seconds from core.order_steps where order_no = $1 and step = 'schirmer'",
        [order]
      );
    const [only] = await work(MACHINE_ONLY);
    expect(only.start_at.toISOString()).toBe(iso(at("06:58")));
    expect(only).toMatchObject({ work_seconds: 120, wait_seconds: 0 });
    // SCANNED: the machine's first label (the cap), then 20 minutes to its second (the cap again).
    const [scanned] = await work(SCANNED);
    expect(scanned.start_at.toISOString()).toBe(iso(at("05:55")));
    expect(scanned.end_at.toISOString()).toBe(iso(at("06:20")));
    expect(scanned).toMatchObject({ work_seconds: 600, wait_seconds: 900 });
    // The order's work: assembly, packing, the KMW runs and the two cuts, not the wait between them.
    expect(await orderRow(SCANNED)).toMatchObject({ work_seconds: 3600 + 600 + 900 + 600 });
  });

  it("writes the machine events, the orders' steps 1 to 4 and the machine station days", async () => {
    await applyScanChanges(changed(), NOW);
    const result = await applyMachineChanges({ orderNos: [SCANNED, MACHINE_ONLY, TEST_ORDER], localDays: [DAY] }, NOW);
    expect(result.orders).toBe(2);

    const events = await query<{ source_id: string; station_no: number | null; order_no: number | null }>(
      "select source_id, station_no, order_no from core.machine_events order by source_id"
    );
    expect(events.map((e) => e.source_id)).toEqual(
      [
        `ch:${SCHIRMER_ID}:snit:${iso(at("06:00"))}`,
        "kb:" + iso(at("08:00")),
        "kb:" + iso(at("08:05")),
        "kc:F1",
        "kf:F1",
        "kf:F2",
        "kp:K0",
        "kp:K1",
        "kp:K2",
        `ms:${SCHIRMER_ID}:${iso(at("06:00"))}`,
        `ms:${SCHIRMER_ID}:${iso(at("07:00"))}`,
        `ms:${SCHIRMER_ID}:${iso(at("07:30"))}`,
        `run:${SCHIRMER_ID}:1:1:${iso(at("06:00"))}`,
        "sp:P0",
        "sp:P1",
        "sp:P2",
        "sp:P3",
        "st:S1",
      ].sort()
    );
    expect(events.every((e) => e.station_no != null)).toBe(true);

    // The scanned order: start where its first part's cut began (5 minutes
    // before the machine's first label), the four steps measured, the sum kept.
    const scanned = await orderRow(SCANNED);
    // No document: packed only after 12 quiet hours, so in progress at noon.
    expect(scanned).toMatchObject({ status: "in_progress", start_source: "machine", elapsed_seconds: (NOW - at("05:55")) / 1000 });
    expect((scanned.start_at as Date).toISOString()).toBe(iso(at("05:55")));
    const route = await steps(SCANNED);
    expect(route.map((s) => [s.step, s.source, s.duration_seconds])).toEqual([
      // Labels 06:00 and 06:20: two cuts of 5 minutes and the 15 minutes between them.
      ["schirmer", "machine", 1500],
      ["wait_kmw", "machine", 600],
      ["kmw", "machine", 900],
      ["buffer", "machine", 4500],
      ["assembly", "scans", 3600],
      ["wait_packing", "scans", 1800 + 8400],
      ["packing", "scans", 600],
    ]);
    expect(route.filter((s) => s.counts_in_lead).reduce((t, s) => t + (s.duration_seconds ?? 0), 0)).toBe(scanned.elapsed_seconds);

    // The order with machine events only: in progress, in the buffer.
    const machineOnly = await orderRow(MACHINE_ONLY);
    expect(machineOnly).toMatchObject({ status: "in_progress", start_source: "machine", current_step: "buffer", elements_seen: 0 });
    // Its label is 07:00, 40 minutes after the previous one on the machine: cut from 06:55.
    expect((machineOnly.first_scan_at as Date).toISOString()).toBe(iso(at("06:55")));
    expect((await steps(MACHINE_ONLY)).find((s) => s.step === "buffer")).toMatchObject({ source: "machine", is_open: true, end_at: null });

    // A test order keeps its events but gets no order.
    expect(await orderRow(TEST_ORDER)).toBeUndefined();

    // Station days of the three machines.
    const facts = await query<Record<string, unknown>>(
      "select station_no, station_kind, count_through, time_per_piece_seconds, busy_seconds, gaps from core.station_day_facts where station_no > 900 order by station_no"
    );
    expect(facts).toEqual([
      // Schirmer: four labels (a test one too), running 06:00 to 07:00 and 07:30 to now.
      { station_no: 901, station_kind: "machine", count_through: 4, time_per_piece_seconds: (3600 + 4.5 * 3600) / 4, busy_seconds: 5.5 * 3600, gaps: [{ startAt: iso(at("07:00")), endAt: iso(at("07:30")), seconds: 1800 }] },
      { station_no: 902, station_kind: "machine", count_through: 2, time_per_piece_seconds: 255, busy_seconds: 0, gaps: [] },
      { station_no: 904, station_kind: "buffer", count_through: 2, time_per_piece_seconds: (75 * 60 + 10 * 60) / 2, busy_seconds: 0, gaps: [] },
    ]);

    const state = await query<{ detail: Record<string, unknown> }>("select detail from app.sync_state where name = $1", [MACHINES_STATE]);
    expect(state[0].detail).toMatchObject({ status: "ok", orders: 2 });
  });

  it("with nothing changed, only refreshes today's machine station days", async () => {
    await applyMachineChanges({ orderNos: [], localDays: [DAY] }, NOW);
    const before = await snapshot();
    const later = NOW + 30 * 60_000;
    const result = await applyMachineChanges({ orderNos: [], localDays: [] }, later);
    expect(result.orders).toBe(0);
    expect(result.stationDays).toBe(3);
    const after = await snapshot();
    expect(after["core.machine_events"]).toEqual(before["core.machine_events"]);
    expect(after["core.orders"]).toEqual(before["core.orders"]);
    const schirmer = await query<{ busy_seconds: number; computed_at: Date }>(
      "select busy_seconds, computed_at from core.station_day_facts where station_no = 901"
    );
    expect(schirmer[0].busy_seconds).toBe(6 * 3600);
    expect(schirmer[0].computed_at.getTime()).toBe(later);
  });

  it("finds the orders whose events changed from the days alone, and follows a part leaving the buffer", async () => {
    await applyMachineChanges({ orderNos: [], localDays: [DAY] }, NOW);
    expect(await orderRow(MACHINE_ONLY)).toMatchObject({ current_step: "buffer" });

    await query("update raw.kmw_parts set left_buffer = $1, buffer_minutes = 50 where part_key = 'K2'", [iso(at("08:30"))]);
    const result = await applyMachineChanges({ orderNos: [], localDays: [DAY] }, NOW);
    expect(result.orders).toBe(1);
    const buffer = (await steps(MACHINE_ONLY)).find((s) => s.step === "buffer");
    expect(buffer?.end_at?.toISOString()).toBe(iso(at("08:30")));
  });

  it("removes the events of a raw row that vanished, and the order with nothing left", async () => {
    await applyMachineChanges({ orderNos: [MACHINE_ONLY], localDays: [DAY] }, NOW);
    expect(await orderRow(MACHINE_ONLY)).toBeDefined();
    await query("delete from raw.schirmer_parts where order_no = $1", [MACHINE_ONLY]);
    await query("delete from raw.kmw_frames where order_no = $1", [MACHINE_ONLY]);
    await query("delete from raw.kmw_parts where order_no = $1", [MACHINE_ONLY]);
    await applyMachineChanges({ orderNos: [MACHINE_ONLY], localDays: [] }, NOW);
    expect(await query("select 1 from core.machine_events where order_no = $1", [MACHINE_ONLY])).toEqual([]);
    expect(await orderRow(MACHINE_ONLY)).toBeUndefined();
  });

  it("a scan-driven rebuild keeps the machine steps", async () => {
    await applyMachineChanges({ orderNos: [SCANNED], localDays: [DAY] }, NOW);
    await applyScanChanges(changed(), NOW);
    expect(await orderRow(SCANNED)).toMatchObject({ start_source: "machine" });
    expect((await steps(SCANNED)).filter((s) => s.source === "machine").map((s) => s.step)).toEqual(["schirmer", "wait_kmw", "kmw", "buffer"]);
    // And the scan run keeps the machine station days (they have no passes).
    expect(await query("select station_no from core.station_day_facts where station_no > 900 order by 1")).toHaveLength(3);
  });

  it("rebuildAll gives what the incremental runs gave, from raw.* alone", async () => {
    await applyScanChanges(changed(), NOW);
    await applyMachineChanges({ orderNos: [SCANNED, MACHINE_ONLY], localDays: [DAY] }, NOW);
    const incremental = await snapshot();
    await query("delete from core.machine_events");
    await query("delete from core.orders");
    await query("delete from core.station_day_facts");
    const rebuilt = await rebuildAll(NOW, { restart: true });
    expect(rebuilt.complete).toBe(true);
    const full = await snapshot();
    expect(full["core.machine_events"]).toEqual(incremental["core.machine_events"]);
    expect(full["core.orders"]).toEqual(incremental["core.orders"]);
    expect(full["core.order_steps"]).toEqual(incremental["core.order_steps"]);
    expect(full["core.station_day_facts"]).toEqual(incremental["core.station_day_facts"]);
  });

  it("with a deadline, hands back what it did not get to, and the next call finishes it", async () => {
    await applyScanChanges(changed(), NOW);
    const all = { orderNos: [SCANNED, MACHINE_ONLY], localDays: ["2026-10-19", DAY] };
    await applyMachineChanges(all, NOW);
    expect((await applyMachineChanges(all, NOW)).remaining).toEqual({ orderNos: [], localDays: [] });
    const once = await snapshot();
    await query("delete from core.machine_events");
    await query("delete from core.station_day_facts where station_no > 900");

    // A deadline already past: one piece of work (the first window of days), the rest handed back.
    const first = await applyMachineChanges(all, NOW, { deadline: 0 });
    expect(first.remaining.orderNos).toEqual([SCANNED, MACHINE_ONLY]);
    expect(first.remaining.localDays).toEqual([DAY]);
    // Then the day, then the orders: each call gets on.
    const second = await applyMachineChanges(first.remaining, NOW, { deadline: 0 });
    expect(second.remaining).toEqual({ orderNos: [SCANNED, MACHINE_ONLY], localDays: [] });
    const third = await applyMachineChanges(second.remaining, NOW, { deadline: 0 });
    expect(third.remaining).toEqual({ orderNos: [], localDays: [] });
    const after = await snapshot();
    expect(after["core.machine_events"]).toEqual(once["core.machine_events"]);
    expect(after["core.orders"]).toEqual(once["core.orders"]);
    expect(after["core.order_steps"]).toEqual(once["core.order_steps"]);
    expect(after["core.station_day_facts"]).toEqual(once["core.station_day_facts"]);
  });

  it("rebuildAll rebuilds the machine events a window at a time, resumable, and drops what no raw row gives", async () => {
    await applyScanChanges(changed(), NOW);
    await applyMachineChanges({ orderNos: [SCANNED, MACHINE_ONLY], localDays: [DAY] }, NOW);
    const incremental = await snapshot();
    await query(
      `insert into core.machine_events (machine, station_no, event_type, event_at, source_id)
       values ('schirmer', 901, 'part', '2025-01-01T08:00:00Z', 'sp:gone')`
    );
    const stopped = await rebuildAll(NOW, { restart: true, budgetMs: 0 });
    expect(stopped.complete).toBe(false);
    const progress = await query<{ detail: { machineCursor?: string } }>(
      "select detail from app.sync_state where name = 'readmodel_rebuild'"
    );
    expect(progress[0].detail.machineCursor).toBe("2026-10-22");
    const done = await rebuildAll(NOW);
    expect(done.complete).toBe(true);
    const full = await snapshot();
    expect(full["core.machine_events"]).toEqual(incremental["core.machine_events"]);
    expect(full["core.order_steps"]).toEqual(incremental["core.order_steps"]);
  });

  it("the reports read an order with machine events and no scans", async () => {
    await applyMachineChanges({ orderNos: [MACHINE_ONLY], localDays: [DAY] }, NOW);
    const viewer = testClaims("viewer");
    const detail = await db.withUser(viewer, (tx) =>
      tx.query<{ d: Record<string, unknown> }>("select rpt.order_detail($1) as d", [MACHINE_ONLY])
    );
    expect(detail[0].d).not.toBeNull();
    const list = await db.withUser(viewer, (tx) =>
      tx.query<{ order_no: number }>("select order_no from rpt.orders_in_progress($1::timestamptz)", [iso(NOW)])
    );
    expect(list.map((r) => r.order_no)).toContain(MACHINE_ONLY);
    const all = await db.withUser(viewer, (tx) => tx.query<{ order_no: number }>("select order_no from rpt.orders_all()"));
    expect(all.map((r) => r.order_no)).toContain(MACHINE_ONLY);
    await db.withUser(viewer, (tx) => tx.query("select * from rpt.step_times($1::date, $2::date)", [DAY, DAY]));
  });
});
