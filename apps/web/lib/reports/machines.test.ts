// The machines in the reports (docs/machine-data.md §3 and §6): rpt.today,
// one machine's day, stop reasons, the buffer and an order's part path, on
// core.machine_events rows shaped as lib/derive writes them.
//
// Monday 16 November 2026 (CET), NOW 12:00:
//   901 Schirmer   running 06:00-08:00, stopped 08:00-08:30, running 08:30 and still running.
//                  Stops: 08:00-08:30 Materialemangel (1800 s), 10:00-10:10 without a reason (600 s).
//                  Counters: snit 40 at 06, 55 at 07; lot 3 at 06.
//   902 KMW Svejser stopped 06:00-07:00, nothing since.
//   904 KMW Buffer fill 60 % at 11:50, 62.5 % at 11:55 (20 elements); parts in the buffer:
//                  order 50006 since 06:52 (one part) and order 50007 since Sunday 08:00 (28 h);
//                  order 2 (a test part) since 09:00, left out.
// Order 50004 (packed in October): labelled 23/10 08:00 and 08:02, welded 09:00-09:05,
// corner cleaned until 09:08, in the buffer 09:10-12:30, Station 10 at 13:00 (CEST).

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import {
  getBufferDay,
  getBufferNow,
  getMachineDay,
  getMachineStops,
  getManagementKpis,
  getMonthReport,
  getOrderDetail,
  getOrderRoute,
  getStationDay,
  getTodayStrip,
} from "./index";
import { bufferDay, clipMachineTimeline, counterTotals, groupStops, labelPartPaths, stateSeconds } from "./machines";
import type { OrderPosition } from "@/lib/orderdoc/types";
import type { OrderPartPath } from "./types";
import { counterHourSlots, dayAxis, runningOvertimeSeconds, type Span } from "@/lib/machines/shift-day";
import { DEFAULT_CALENDAR } from "@/lib/derive/calendar";
import { barcode, CET, IN_PROGRESS_ORDERS, local, NOW, seedConfig, seedOctober } from "./test-support";

const viewer = testClaims("viewer");
const ledelse = testClaims("ledelse");
const DAY = "2026-11-16";
const at = (hhmm: string, day = DAY, offset = CET) => new Date(local(day, hhmm, offset)).toISOString();

interface Ev {
  machine: string;
  stationNo: number | null;
  type: string;
  at: string;
  end?: string | null;
  orderNo?: number | null;
  barcode?: string | null;
  value?: number | null;
  payload?: object | null;
  duration?: number | null;
}

let seq = 0;

async function insertEvents(db: TestDb, events: Ev[]): Promise<void> {
  await db.withService(async (tx) => {
    for (const e of events) {
      await tx.query(
        `insert into core.machine_events
           (machine, station_no, event_type, event_at, ended_at, duration_seconds, order_no, barcode, value, source_id, payload)
         values ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6, $7, $8, $9, $10, $11::jsonb)`,
        [
          e.machine,
          e.stationNo,
          e.type,
          e.at,
          e.end ?? null,
          e.duration ?? null,
          e.orderNo ?? null,
          e.barcode ?? null,
          e.value ?? null,
          `test:${++seq}`,
          e.payload ? JSON.stringify(e.payload) : null,
        ]
      );
    }
  });
}

async function seedMachines(db: TestDb): Promise<void> {
  await db.withService((tx) =>
    tx.query(
      `insert into config.stations (station_no, name, kind, opticloud_machine_id, sort_order, active) values
         (901, 'Schirmer', 'machine', 'ef5f0f3c-baa6-45ec-aa00-08d85ecb2d4c', -30, true),
         (902, 'KMW Svejser', 'machine', '29ae359e-43bc-4ede-357d-08df4f7b5cd8', -20, true),
         (904, 'KMW Buffer', 'buffer', '14fb9a26-5ef7-4c73-12ad-08df4f8d3d27', -10, true)`
    )
  );
  const fill = (value: number, elements: number) => ({
    freeCompartments: 80,
    parts: 30,
    elements,
    orders: 6,
    oldestPartMinutes: 1680,
    oldestOrderNo: 50007,
    partsOver4h: 2,
    partsOver24h: 1,
  });
  await insertEvents(db, [
    { machine: "schirmer", stationNo: 901, type: "running", at: at("06:00"), end: at("08:00") },
    { machine: "schirmer", stationNo: 901, type: "stopped", at: at("08:00"), end: at("08:30") },
    { machine: "schirmer", stationNo: 901, type: "running", at: at("08:30"), end: null },
    {
      machine: "schirmer",
      stationNo: 901,
      type: "stop",
      at: at("08:00"),
      end: at("08:30"),
      value: 1800,
      payload: { reason: "Materialemangel", category: "Materiale", planned: false },
    },
    { machine: "schirmer", stationNo: 901, type: "stop", at: at("10:00"), end: at("10:10"), value: 600, payload: { reason: "" } },
    { machine: "schirmer", stationNo: 901, type: "counter_hour", at: at("06:00"), end: at("07:00"), value: 40, payload: { counter: "snit", rejected: 1 } },
    { machine: "schirmer", stationNo: 901, type: "counter_hour", at: at("07:00"), end: at("08:00"), value: 55, payload: { counter: "snit", rejected: 0 } },
    { machine: "schirmer", stationNo: 901, type: "counter_hour", at: at("06:00"), end: at("07:00"), value: 3, payload: { counter: "lot", rejected: 0 } },
    { machine: "kmw_welding", stationNo: 902, type: "stopped", at: at("06:00"), end: at("07:00") },
    { machine: "buffer", stationNo: 904, type: "fill_level", at: at("11:50"), value: 60, payload: fill(60, 19) },
    { machine: "buffer", stationNo: 904, type: "fill_level", at: at("11:55"), value: 62.5, payload: fill(62.5, 20) },
    { machine: "buffer", stationNo: 904, type: "run", at: at("06:52"), orderNo: 50006, barcode: barcode(50006, 1) },
    { machine: "buffer", stationNo: 904, type: "run", at: at("08:00", "2026-11-15"), orderNo: 50007, barcode: barcode(50007, 1) },
    { machine: "buffer", stationNo: 904, type: "run", at: at("09:00"), orderNo: 2, barcode: "test" },
    // Order 50004's part path, in October (CEST).
    ...[
      ["08:00", 1],
      ["08:02", 2],
    ].map(([t, partNo]) => ({
      machine: "schirmer",
      stationNo: 901,
      type: "part",
      at: at(t as string, "2026-10-23", "+02:00"),
      orderNo: 50004,
      barcode: barcode(50004),
      value: 1200,
      payload: { lot: "L1", barNo: 1, partNo },
    })),
    {
      machine: "kmw_welding",
      stationNo: 902,
      type: "run",
      at: at("09:00", "2026-10-23", "+02:00"),
      end: at("09:05", "2026-10-23", "+02:00"),
      orderNo: 50004,
      barcode: barcode(50004),
      value: 300,
    },
    {
      machine: "kmw_corner_cleaning",
      stationNo: 902,
      type: "run",
      at: at("09:05", "2026-10-23", "+02:00"),
      end: at("09:08", "2026-10-23", "+02:00"),
      orderNo: 50004,
      barcode: barcode(50004),
      value: 180,
    },
    {
      machine: "buffer",
      stationNo: 904,
      type: "run",
      at: at("09:10", "2026-10-23", "+02:00"),
      end: at("12:30", "2026-10-23", "+02:00"),
      orderNo: 50004,
      barcode: barcode(50004),
      value: 200,
    },
    // A stop in October for the month report.
    {
      machine: "kmw_welding",
      stationNo: 902,
      type: "stop",
      at: at("10:00", "2026-10-23", "+02:00"),
      end: at("10:20", "2026-10-23", "+02:00"),
      value: 1200,
      payload: { reason: "Værktøjsskift", category: "Omstilling", planned: true },
    },
  ]);
  // Schirmer's station day: 95 parts, 0 standstill gaps.
  await db.withService((tx) =>
    tx.query(
      `insert into core.station_day_facts (station_no, local_day, station, station_kind, count_through, elements_through,
         rework_passes, missing_scan_out_count, open_count, time_per_piece_seconds, time_per_piece_working_seconds,
         mean_piece_seconds, pass_seconds_total, available_seconds, observed_seconds, busy_seconds, busy_in_shift_seconds,
         idle_seconds, longest_gap_seconds, gaps, first_scan_at, last_scan_at, by_element_type, is_complete, computed_at)
       values (901, $1::date, 'Schirmer', 'machine', 95, 40, 0, 0, 0, 120, 120, 120, 0, 28800, 21600, 19800, 19800,
         1800, 0, '[]'::jsonb, $2::timestamptz, $3::timestamptz, '[]'::jsonb, false, $3::timestamptz),
         (904, $1::date, 'KMW Buffer', 'buffer', 12, 10, 0, 0, 0, 5400, 5400, 6000, 0, 28800, 21600, 0, 0,
         21600, 0, '[]'::jsonb, $2::timestamptz, $3::timestamptz, '[]'::jsonb, false, $3::timestamptz)`,
      [DAY, at("06:00"), at("12:00")]
    )
  );
}

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await db.reset();
  await seedConfig(db);
  await seedOctober(db, IN_PROGRESS_ORDERS);
  await seedMachines(db);
});
afterAll(() => db.close());

describe("rpt.today", () => {
  it("counts the machines running now apart from the scan stations", async () => {
    const today = await getTodayStrip(viewer, { now: NOW });
    expect(today).toMatchObject({ stationsTotal: 3, machinesRunning: 1, machinesTotal: 3 });
  });

  it("an open running period stops counting once a later period started", async () => {
    // KMW Svejser: running from 10:00, never closed, stopped since 11:00.
    await insertEvents(db, [
      { machine: "kmw_welding", stationNo: 902, type: "running", at: at("10:00"), end: null },
      { machine: "kmw_welding", stationNo: 902, type: "stopped", at: at("11:00"), end: null },
    ]);
    expect((await getTodayStrip(viewer, { now: NOW })).machinesRunning).toBe(1);
    // Before 11:00 it ran.
    expect((await getTodayStrip(viewer, { now: Date.parse(at("10:30")) })).machinesRunning).toBe(2);
  });

  it("an open running period older than a day does not count", async () => {
    const today = await getTodayStrip(viewer, { now: NOW + 2 * 86_400_000 });
    expect(today.machinesRunning).toBe(0);
  });
});

describe("Stationer", () => {
  it("shows the machine rows with their facts, the buffer's time per piece is its dwell", async () => {
    const day = await getStationDay(viewer, { day: DAY });
    const byNo = new Map(day.rows.map((r) => [r.stationNo, r]));
    expect(day.rows.slice(0, 3).map((r) => r.stationNo)).toEqual([901, 902, 904]);
    expect(byNo.get(901)).toMatchObject({ hasData: true, countThrough: 95, kind: "machine", kindLabel: "Maskine" });
    expect(byNo.get(902)).toMatchObject({ hasData: false, status: "no_data" });
    expect(byNo.get(904)).toMatchObject({ hasData: true, kind: "buffer", timePerPiece: { seconds: 5400 } });
  });
});

describe("getMachineDay", () => {
  it("gives the state timeline clipped to now, the stops with reasons and the counters", async () => {
    const d = await getMachineDay(viewer, { stationNo: 901, day: DAY, now: NOW });
    expect(d.station).toMatchObject({ name: "Schirmer", countThrough: 95 });
    expect(d.states.map((s) => [s.state, s.startAt, s.endAt, s.open, s.seconds])).toEqual([
      ["running", at("06:00"), at("08:00"), false, 7200],
      ["stopped", at("08:00"), at("08:30"), false, 1800],
      ["running", at("08:30"), at("12:00"), true, 12600],
    ]);
    expect(d.runningSeconds).toBe(19800);
    expect(d.stoppedSeconds).toBe(1800);
    // The seeded calendar: Monday 06:00 to 14:00. All the running is inside it.
    expect(d.shifts).toEqual([{ startAt: at("06:00"), endAt: at("14:00") }]);
    expect(d.overtimeSeconds).toBe(0);
    expect(d.stops.map((s) => [s.reason, s.seconds, s.category, s.planned])).toEqual([
      ["Materialemangel", 1800, "Materiale", false],
      ["Ikke registreret", 600, null, false],
    ]);
    expect(d.stopReasons.map((r) => [r.reason, r.stops, r.seconds])).toEqual([
      ["Materialemangel", 1, 1800],
      ["Ikke registreret", 1, 600],
    ]);
    expect(d.mainCounter).toBe("snit");
    expect(d.counterTotals).toEqual([
      { counter: "snit", label: "Dele skåret", produced: 95, rejected: 1 },
      { counter: "lot", label: "Stænger", produced: 3, rejected: 0 },
    ]);
    expect(d.counters).toHaveLength(3);
    expect(d.buffer).toBeNull();
  });

  it("an open period the gateway never closed ends where the next one starts, also on a later day", async () => {
    // KMW Svejser: running from Saturday 06:00, never closed; stopped Saturday 10:00 to 11:00.
    await insertEvents(db, [
      { machine: "kmw_welding", stationNo: 902, type: "running", at: at("06:00", "2026-11-14"), end: null },
      { machine: "kmw_welding", stationNo: 902, type: "stopped", at: at("10:00", "2026-11-14"), end: at("11:00", "2026-11-14") },
    ]);
    const d = await getMachineDay(viewer, { stationNo: 902, day: DAY, now: NOW });
    expect(d.states.map((s) => [s.state, s.startAt, s.endAt])).toEqual([["stopped", at("06:00"), at("07:00")]]);
    expect(d.runningSeconds).toBe(0);
    const sat = await getMachineDay(viewer, { stationNo: 902, day: "2026-11-14", now: NOW });
    expect(sat.states.map((s) => [s.state, s.startAt, s.endAt, s.open])).toEqual([
      ["running", at("06:00", "2026-11-14"), at("10:00", "2026-11-14"), false],
      ["stopped", at("10:00", "2026-11-14"), at("11:00", "2026-11-14"), false],
    ]);
    // Saturday has no shift: the four hours of running are overtime.
    expect(sat.shifts).toEqual([]);
    expect(sat.overtimeSeconds).toBe(4 * 3600);
  });

  it("a past day ends an open period at midnight, still open", async () => {
    const d = await getMachineDay(viewer, { stationNo: 901, day: DAY, now: NOW + 3 * 86_400_000 });
    expect(d.states.at(-1)).toMatchObject({ endAt: new Date(local("2026-11-17", "00:00", CET)).toISOString(), open: true });
  });

  it("the buffer gets its fill level over the day against the capacity", async () => {
    const d = await getMachineDay(viewer, { stationNo: 904, day: DAY, now: NOW });
    expect(d.buffer).toMatchObject({ capacity: 40, peakElements: 20, peakPercent: 62.5, averagePercent: 61.3 });
    expect(d.buffer?.fill.map((f) => f.percentOccupied)).toEqual([60, 62.5]);
  });

  it("a machine without data is a day of nulls", async () => {
    const d = await getMachineDay(viewer, { stationNo: 902, day: "2026-11-10", now: NOW });
    expect(d).toMatchObject({ states: [], stops: [], counters: [], runningSeconds: null, overtimeSeconds: null, mainCounter: null });
  });
});

describe("getMachineStops", () => {
  it("sums the stops per machine and reason over a period", async () => {
    const r = await getMachineStops(viewer, { from: "2026-10-01", to: DAY });
    expect(r.stops).toBe(3);
    expect(r.seconds).toBe(3600);
    expect(r.stations.map((s) => [s.name, s.stops, s.seconds])).toEqual([
      ["Schirmer", 2, 2400],
      ["KMW Svejser", 1, 1200],
    ]);
    expect(r.stations[1].reasons[0]).toMatchObject({ reason: "Værktøjsskift", planned: true, longestSeconds: 1200 });
  });

  it("one machine, or none in a period without stops", async () => {
    expect((await getMachineStops(viewer, { from: DAY, to: DAY, stationNo: 902 })).stations).toEqual([]);
    expect((await getMachineStops(viewer, { from: DAY, to: DAY, stationNo: 901 })).stops).toBe(2);
  });
});

describe("the buffer", () => {
  it("getBufferNow: the newest fill level, capacity and the orders waiting longest", async () => {
    const b = await getBufferNow(viewer, { now: NOW });
    expect(b).toMatchObject({
      hasData: true,
      stationNo: 904,
      stationName: "KMW Buffer",
      capacity: 40,
      at: at("11:55"),
      percentOccupied: 62.5,
      elements: 20,
      capacityPercent: 50,
      partsOver4h: 2,
      partsOver24h: 1,
      oldestOrderNo: 50007,
      waitingTotal: 2,
    });
    // Order 2 is a test part and is left out.
    expect(b.waiting.map((o) => [o.orderNo, o.customer, o.parts, o.waitingSeconds, o.partsOver4h, o.partsOver24h])).toEqual([
      [50007, "Jensen Tømrer", 1, 28 * 3600, 1, 1],
      [50006, "Hansen Byg", 1, 5 * 3600 + 8 * 60, 1, 0],
    ]);
  });

  it("before any data: hasData false and nulls", async () => {
    const b = await getBufferNow(viewer, { now: local("2026-10-01", "12:00") });
    expect(b).toMatchObject({ hasData: false, at: null, percentOccupied: null, capacity: 40, waiting: [], waitingTotal: 0 });
  });

  it("getBufferDay: the slots of one day", async () => {
    expect((await getBufferDay(viewer, { day: DAY })).fill).toHaveLength(2);
    expect(await getBufferDay(viewer, { day: "2026-11-15" })).toMatchObject({ fill: [], peakPercent: null });
  });
});

describe("the order's part path", () => {
  it("follows each element from the Schirmer label to the first station", async () => {
    const detail = await getOrderDetail(viewer, { orderNo: 50004, now: NOW });
    expect(detail?.partPaths).toEqual([
      expect.objectContaining({
        barcode: barcode(50004),
        position: 1,
        schirmerParts: 2,
        labelledFirstAt: at("08:00", "2026-10-23", "+02:00"),
        labelledLastAt: at("08:02", "2026-10-23", "+02:00"),
        weldStartAt: at("09:00", "2026-10-23", "+02:00"),
        weldEndAt: at("09:05", "2026-10-23", "+02:00"),
        weldSeconds: 300,
        cleanedAt: at("09:08", "2026-10-23", "+02:00"),
        bufferInAt: at("09:10", "2026-10-23", "+02:00"),
        bufferOutAt: at("12:30", "2026-10-23", "+02:00"),
        bufferSeconds: 12000,
        bufferOpen: 0,
        stationAt: at("13:00", "2026-10-23", "+02:00"),
        stationNo: 1,
        stationName: "Station 10",
      }),
    ]);
    expect((await getOrderRoute(viewer, { orderNo: 50004, now: NOW }))?.partPaths).toHaveLength(1);
  });

  it("gives a measured Schirmer step its labels and the stretches its parts were cut in", async () => {
    const before = await getOrderDetail(viewer, { orderNo: 50004, now: NOW });
    // Not measured by the machine in core.order_steps: one piece, no labels read.
    expect(before?.steps.every((s) => s.labels == null)).toBe(true);
    expect(before?.steps.find((s) => s.step === "schirmer")?.workSpans).toBeNull();

    await db.withService((tx) =>
      tx.query("update core.order_steps set source = 'machine' where order_no = 50004 and step = 'schirmer'")
    );
    // Another order's label one minute before 50004's first: the cut is counted back to it.
    await insertEvents(db, [
      { machine: "schirmer", stationNo: 901, type: "part", at: at("07:59", "2026-10-23", "+02:00"), orderNo: 50001, barcode: barcode(50001) },
    ]);
    const detail = await getOrderDetail(viewer, { orderNo: 50004, now: NOW });
    const schirmer = detail?.steps.find((s) => s.step === "schirmer");
    expect(schirmer?.labels).toEqual({
      firstAt: at("08:00", "2026-10-23", "+02:00"),
      lastAt: at("08:02", "2026-10-23", "+02:00"),
      count: 2,
    });
    // 07:59 to 08:00 and 08:00 to 08:02 touch: one stretch of three minutes.
    expect(schirmer?.workSpans).toEqual([
      { startAt: at("07:59", "2026-10-23", "+02:00"), endAt: at("08:02", "2026-10-23", "+02:00") },
    ]);
    // Only Schirmer has labels. Montage and Pakning are drawn from the passes at the stations.
    expect(detail?.steps.filter((s) => s.step !== "schirmer").every((s) => s.labels == null)).toBe(true);
    expect(detail?.steps.filter((s) => s.workSpans != null && s.step !== "schirmer").every((s) => s.step === "assembly" || s.step === "packing")).toBe(true);
    const route = await getOrderRoute(viewer, { orderNo: 50004, now: NOW });
    expect(route?.steps.find((s) => s.step === "schirmer")?.workSpans).toHaveLength(1);
  });

  it("a part still in the buffer has no exit and its time runs to now", async () => {
    const detail = await getOrderDetail(viewer, { orderNo: 50006, now: NOW });
    expect(detail?.partPaths[0]).toMatchObject({ bufferOutAt: null, bufferOpen: 1, bufferSeconds: 5 * 3600 + 8 * 60 });
  });

  it("an element not yet scanned at a station is named from its barcode", async () => {
    // Piece 3 of order 50006 has left the Schirmer and has no row in core.elements.
    await insertEvents(db, [
      { machine: "schirmer", stationNo: 901, type: "part", at: at("09:00"), orderNo: 50006, barcode: barcode(50006, 3) },
    ]);
    const detail = await getOrderDetail(viewer, { orderNo: 50006, now: NOW });
    expect(detail?.partPaths.find((p) => p.barcode === barcode(50006, 3))).toMatchObject({
      position: 1,
      subPosition: 1,
      piece: 3,
      stationAt: null,
    });
    const route = await getOrderRoute(viewer, { orderNo: 50006, now: NOW });
    expect(route?.partPaths.find((p) => p.barcode === barcode(50006, 3))).toMatchObject({ position: 1, piece: 3 });
  });

  it("labelPartPaths: position from the barcode, type from the 3E list, scanned rows kept", () => {
    const path = (code: string, over: Partial<OrderPartPath> = {}): OrderPartPath => ({
      barcode: code,
      position: null,
      subPosition: null,
      piece: null,
      elementTypeName: null,
      schirmerParts: 1,
      labelledFirstAt: null,
      labelledLastAt: null,
      weldStartAt: null,
      weldEndAt: null,
      weldSeconds: null,
      cleanedAt: null,
      bufferInAt: null,
      bufferOutAt: null,
      bufferParts: 0,
      bufferOpen: 0,
      bufferSeconds: null,
      stationAt: null,
      stationNo: null,
      stationName: null,
      ...over,
    });
    const line = (number: number, opening: string) =>
      ({ number, subNumber: null, fields: [{ opening }] }) as unknown as OrderPosition;
    const types = [
      { id: "terrassedoer", name: "Terrassedør", recognition: { anyOpeningContains: ["terrassedør"] }, active: true },
      { id: "vindue", name: "Vindue", recognition: { minFields: 1 }, active: true },
    ];
    const out = labelPartPaths(
      [
        path("058987020101", { position: 2, subPosition: 1, piece: 1, elementTypeName: "Terrassedør" }),
        path("058987010102"),
        path("058987010101"),
        path("058987030101"),
        path("058111010101"),
        path("ABC"),
      ],
      58987,
      [line(1, "Dreje/kip"), line(2, "Terrassedør")],
      types
    );
    expect(out.map((p) => [p.barcode, p.position, p.subPosition, p.piece, p.elementTypeName])).toEqual([
      ["058987010101", 1, 1, 1, "Vindue"],
      ["058987010102", 1, 1, 2, "Vindue"],
      ["058987020101", 2, 1, 1, "Terrassedør"],
      // On no list: the position is still the barcode's.
      ["058987030101", 3, 1, 1, null],
      // Another order's barcode, and no barcode: as they came.
      ["058111010101", null, null, null, null],
      ["ABC", null, null, null, null],
    ]);
  });

  it("labelPartPaths: a coupled position's part is named by the line printed with its sub-position", () => {
    const path = (code: string) =>
      ({ barcode: code, position: null, subPosition: null, piece: null, elementTypeName: null }) as unknown as OrderPartPath;
    const line = (number: number, subNumber: number | null, opening: string) =>
      ({ number, subNumber, fields: [{ opening }] }) as unknown as OrderPosition;
    const types = [
      { id: "terrassedoer", name: "Terrassedør", recognition: { anyOpeningContains: ["terrassedør"] }, active: true },
      { id: "vindue", name: "Vindue", recognition: { minFields: 1 }, active: true },
    ];
    const out = labelPartPaths(
      ["059013010101", "059013010201", "059013010301"].map(path),
      59013,
      [line(1, 1, "Terrassedør"), line(1, 2, "Dreje/kip")],
      types
    );
    expect(out.map((p) => [p.barcode, p.position, p.subPosition, p.piece, p.elementTypeName])).toEqual([
      ["059013010101", 1, 1, 1, "Terrassedør"],
      ["059013010201", 1, 2, 1, "Vindue"],
      // 01.03 is on no line of a position printed with sub-numbers.
      ["059013010301", 1, 3, 1, null],
    ]);
  });

  it("labelPartPaths: a position-first Schirmer barcode (order 58986) is named like the rest", () => {
    const path = (code: string) =>
      ({ barcode: code, position: null, subPosition: null, piece: null, elementTypeName: null }) as unknown as OrderPartPath;
    const line = (number: number, opening: string) =>
      ({ number, subNumber: null, fields: [{ opening }] }) as unknown as OrderPosition;
    const types = [{ id: "terrassedoer", name: "Terrassedør", recognition: { anyOpeningContains: ["terrassedør"] }, active: true }];
    const out = labelPartPaths(
      ["250589860101", "240589860101", "120589860101", "230589860101"].map(path),
      58986,
      [line(12, "Terrassedør"), line(23, "Terrassedør"), line(24, "Terrassedør"), line(25, "Terrassedør")],
      types
    );
    expect(out.map((p) => [p.barcode, p.position, p.subPosition, p.piece, p.elementTypeName])).toEqual([
      ["120589860101", 12, 1, 1, "Terrassedør"],
      ["230589860101", 23, 1, 1, "Terrassedør"],
      ["240589860101", 24, 1, 1, "Terrassedør"],
      ["250589860101", 25, 1, 1, "Terrassedør"],
    ]);
  });

  it("an order without machine events has no path", async () => {
    expect((await getOrderDetail(viewer, { orderNo: 50001, now: NOW }))?.partPaths).toEqual([]);
  });
});

describe("the month report", () => {
  it("carries the stop reasons per machine of the month", async () => {
    const { report } = await getMonthReport(ledelse, { month: "2026-10", now: NOW, live: true });
    expect(report.machineStops?.stations.map((s) => [s.name, s.stops, s.seconds])).toEqual([["KMW Svejser", 1, 1200]]);
    // The KPIs are untouched by machine events.
    expect((await getManagementKpis(ledelse, { month: "2026-10" })).current.ordersPacked).toBe(
      report.kpis.current.ordersPacked
    );
  });
});

describe("pure pieces", () => {
  const from = local(DAY, "00:00", CET);
  const to = local("2026-11-17", "00:00", CET);

  it("clipMachineTimeline clips to the day and drops what lies outside", () => {
    const { states, stops } = clipMachineTimeline(
      [
        { eventType: "running", startAt: at("22:00", "2026-11-15"), endAt: at("01:00"), seconds: null, reason: null, category: null, planned: null },
        { eventType: "stopped", startAt: at("20:00", "2026-11-15"), endAt: at("21:00", "2026-11-15"), seconds: null, reason: null, category: null, planned: null },
        { eventType: "stop", startAt: at("11:00"), endAt: null, seconds: null, reason: "Fejl", category: null, planned: false },
      ],
      from,
      to,
      NOW
    );
    expect(states).toEqual([{ state: "running", startAt: at("00:00"), endAt: at("01:00"), open: false, seconds: 3600 }]);
    expect(stops).toEqual([
      { startAt: at("11:00"), endAt: at("12:00"), open: true, seconds: null, reason: "Fejl", category: null, planned: false },
    ]);
    expect(stateSeconds([], "running")).toBeNull();
    // An open period ends where the next starts, also one outside the day; never after now.
    const next = clipMachineTimeline(
      [
        { eventType: "running", startAt: at("06:00"), endAt: null, seconds: null, reason: null, category: null, planned: null },
        { eventType: "stopped", startAt: at("09:00"), endAt: null, seconds: null, reason: null, category: null, planned: null },
        { eventType: "running", startAt: at("13:00"), endAt: null, seconds: null, reason: null, category: null, planned: null },
      ],
      from,
      to,
      NOW
    );
    expect(next.states.map((s) => [s.state, s.startAt, s.endAt, s.open])).toEqual([
      ["running", at("06:00"), at("09:00"), false],
      ["stopped", at("09:00"), at("12:00"), false],
    ]);
    expect(stateSeconds(states, "stopped")).toBe(0);
  });

  it("counterTotals picks the main counter of each machine", () => {
    const hour = (counter: string, produced: number) => ({ counter, label: counter, hourStart: at("06:00"), produced, rejected: 0 });
    expect(counterTotals([hour("ind", 4), hour("ud", 3), hour("element", 1)]).main).toBe("ud");
    expect(counterTotals([hour("welds", 9), hour("welded", 2)]).main).toBe("welded");
    expect(counterTotals([hour("zeta", 1), hour("alpha", 1)]).main).toBe("alpha");
    expect(counterTotals([]).main).toBeNull();
  });

  it("groupStops sorts each machine's reasons longest first", () => {
    const raw = (reason: string, seconds: number) => ({
      stationNo: 901, name: "Schirmer", kind: "machine", sortOrder: -30, reason, category: null, planned: false,
      stops: 1, seconds, longestSeconds: seconds,
    });
    const r = groupStops({ from: DAY, to: DAY }, [raw("A", 60), raw("B", 600)]);
    expect(r.stations[0].reasons.map((x) => x.reason)).toEqual(["B", "A"]);
    expect(r).toMatchObject({ stops: 2, seconds: 660 });
  });

  it("bufferDay with no slots is nulls", () => {
    expect(bufferDay(DAY, 40, [])).toEqual({ day: DAY, capacity: 40, fill: [], peakElements: null, peakPercent: null, averagePercent: null });
  });
});

describe("the machine day against the shifts", () => {
  const ms = (hhmm: string) => local(DAY, hhmm, CET);
  const shifts: Span[] = [[ms("06:00"), ms("14:00")]];
  const span = (state: "running" | "stopped", a: string, b: string) => ({ state, startAt: at(a), endAt: at(b) });

  it("counts running outside the shift as overtime, not stopped", () => {
    const states = [span("running", "05:15", "07:00"), span("stopped", "13:00", "15:00"), span("running", "15:00", "15:30")];
    expect(runningOvertimeSeconds(states, DEFAULT_CALENDAR)).toBe(45 * 60 + 30 * 60);
    expect(runningOvertimeSeconds([], DEFAULT_CALENDAR)).toBeNull();
  });

  it("the axis runs from shift start to shift end in whole hours, wider for activity outside", () => {
    expect(dayAxis(shifts, [[ms("08:00"), ms("09:00")]])).toEqual([ms("06:00"), ms("14:00")]);
    expect(dayAxis(shifts, [[ms("05:20"), ms("14:10")]])).toEqual([ms("05:00"), ms("15:00")]);
    expect(dayAxis([[ms("06:30"), ms("13:45")]], [])).toEqual([ms("06:00"), ms("14:00")]);
    expect(dayAxis([], [[ms("05:20"), ms("06:00")]])).toBeNull();
  });

  it("the counter hours: every shift hour, and the busy hours outside it as overtime", () => {
    const slots = counterHourSlots([ms("05:00"), ms("09:00")], shifts);
    expect(slots).toHaveLength(9);
    expect(slots[0]).toEqual({ start: ms("05:00"), overtime: true });
    expect(slots.slice(1).every((s) => !s.overtime)).toBe(true);
    expect(slots.at(-1)?.start).toBe(ms("13:00"));
    // Without a shift: the busy range, all overtime.
    expect(counterHourSlots([ms("07:00"), ms("08:00")], [])).toEqual([
      { start: ms("07:00"), overtime: true },
      { start: ms("08:00"), overtime: true },
    ]);
    expect(counterHourSlots([], [])).toEqual([]);
  });
});
