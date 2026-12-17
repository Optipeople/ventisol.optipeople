// The lists behind the chat questions: missing scan outs, packed orders with
// missing elements, the baseline suggestion, and the two questions the portal
// has no data for yet (capacity plan, staffing).

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import type { Scan } from "@/lib/scans";
import { PACKING, pass, scan } from "@/lib/test-helpers";
import {
  getBaselineSuggestion,
  getCapacityPlan,
  getCapacityWeeks,
  getStaffingAnalysis,
  getStationDay,
  getStationDetail,
  listIncompletePackedOrders,
  listMissingScanOuts,
  ReportAccessError,
} from "./index";
import { CET, element, IN_PROGRESS_ORDERS, local, NOW, seedConfig, seedOctober, TYPE_A } from "./test-support";

const viewer = testClaims("viewer");
const OCTOBER = { from: "2026-10-01", to: "2026-10-31" };

/** 50009: two elements expected, one assembled and packed on Thursday 12 November, the other never seen. */
const HALF_PACKED = {
  scans: [
    ...pass(local("2026-11-12", "07:00", CET), local("2026-11-12", "07:30", CET), element(50009, 1)),
    ...pass(local("2026-11-12", "08:00", CET), local("2026-11-12", "08:10", CET), { ...element(50009, 1), ...PACKING }),
  ],
  info: {
    orderNo: 50009,
    customer: "Madsen Vinduer",
    caseName: "Engvej 7",
    deliveryWeek: 47,
    deliveryYear: 2026,
    expectedElements: [{ position: 1, quantity: 2, elementTypeId: TYPE_A }],
  },
};

/**
 * 50010: scanned In on Station 10 on Friday 13 November at 13:20 and never
 * Out; the station stopped it at the shift end, 14:00 (an Out with Event
 * ShiftEnd). Back the next Monday at 07:00 for half an hour.
 */
const AUTO_STOPPED = {
  scans: [
    scan("In", local("2026-11-13", "13:20", CET), element(50010, 1)),
    scan("Out", local("2026-11-13", "14:00", CET), { ...element(50010, 1), event: "ShiftEnd", durationSec: 2400 }),
    ...pass(local("2026-11-16", "07:00", CET), local("2026-11-16", "07:30", CET), element(50010, 1)),
  ],
  info: null,
};

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await db.reset();
  await seedConfig(db);
  await seedOctober(db, [...IN_PROGRESS_ORDERS, HALF_PACKED]);
});
afterAll(() => db.close());

describe("listMissingScanOuts", () => {
  it("lists passes scanned In and never Out, with the reason", async () => {
    const list = await listMissingScanOuts(viewer);
    expect(list).toMatchObject({ total: 1, page: 1, pageSize: 50 });
    expect(list.rows[0]).toMatchObject({
      orderNo: 50008,
      customer: null,
      barcode: "050008010101",
      stationNo: 1,
      stationName: "Station 10",
      startAt: "2026-11-10T06:00:00.000Z",
      localDay: "2026-11-10",
      missingReason: "stale",
      reasonLabel: "Ingen ud-scanning i 36 timer",
      orderStatus: "in_progress",
    });
  });

  it("a period is on the local day of the In scan", async () => {
    expect((await listMissingScanOuts(viewer, { from: "2026-11-10", to: "2026-11-10" })).total).toBe(1);
    expect((await listMissingScanOuts(viewer, { from: "2026-11-11", to: "2026-11-30" })).total).toBe(0);
    expect((await listMissingScanOuts(viewer, OCTOBER)).rows).toEqual([]);
    // The open pass of 50006 on Station 20 is an hour old: open, not missing.
    expect((await listMissingScanOuts(viewer)).rows.map((r) => r.orderNo)).not.toContain(50006);
  });
});

describe("listMissingScanOuts with auto-stops", () => {
  beforeEach(async () => {
    await db.reset();
    await seedConfig(db);
    await seedOctober(db, [...IN_PROGRESS_ORDERS, AUTO_STOPPED]);
  });

  it("lists a pass stopped at shift end as its own kind, with the stop", async () => {
    const list = await listMissingScanOuts(viewer);
    expect(list.total).toBe(2);
    expect(list.rows.map((r) => [r.orderNo, r.kind])).toEqual([
      [50010, "auto_stopped"],
      [50008, "missing"],
    ]);
    expect(list.rows[0]).toMatchObject({
      startAt: "2026-11-13T12:20:00.000Z",
      endAt: "2026-11-13T13:00:00.000Z",
      localDay: "2026-11-13",
      missingReason: null,
      reasonLabel: "Stoppet ved vagtskifte 14:00",
    });
    expect(list.rows[1]).toMatchObject({ kind: "missing", endAt: null, reasonLabel: "Ingen ud-scanning i 36 timer" });
    expect((await listMissingScanOuts(viewer, { from: "2026-11-13", to: "2026-11-13" })).rows.map((r) => r.orderNo)).toEqual([
      50010,
    ]);
  });

  it("counts the auto-stop on its station day, and the pass in time", async () => {
    const day = await getStationDay(viewer, { day: "2026-11-13" });
    // The piece is counted on Monday, when its visit ends (pieces by visit).
    expect(day.rows.find((r) => r.stationNo === 1)).toMatchObject({ autoStoppedCount: 1, countThrough: 0, missingScanOutCount: 0 });
    const mondayDay = await getStationDay(viewer, { day: "2026-11-16" });
    expect(mondayDay.rows.find((r) => r.stationNo === 1)).toMatchObject({ countThrough: 3, autoStoppedCount: 0 });
    const detail = await getStationDetail(viewer, { stationNo: 1, day: "2026-11-13", clock: "wall" });
    expect(detail.timeline.map((t) => [t.orderNo, t.autoStopped, t.endEvent, t.duration.seconds])).toEqual([
      [50010, true, "shift_end", 2400],
    ]);
    // Monday's pass continues the visit: the same work going on, not rework.
    const monday = await getStationDetail(viewer, { stationNo: 1, day: "2026-11-16", clock: "wall" });
    expect(monday.timeline.find((t) => t.orderNo === 50010)).toMatchObject({ autoStopped: false, isRework: false, visit: 1 });
  });
});

describe("listIncompletePackedOrders", () => {
  it("lists orders with something packed and a position not fully packed", async () => {
    const list = await listIncompletePackedOrders(viewer, { now: NOW });
    expect(list.total).toBe(1);
    expect(list.rows[0]).toMatchObject({
      orderNo: 50009,
      customer: "Madsen Vinduer",
      caseName: "Engvej 7",
      deliveryWeek: 47,
      elementsExpected: 2,
      elementsSeen: 1,
      elementsPacked: 1,
      missingElements: [{ position: 1, subPosition: 1, expected: 2, seen: 1, packed: 1 }],
      lastScanAt: "2026-11-12T07:10:00.000Z",
    });
  });

  it("only after the quiet hours", async () => {
    // Thursday 08:10 to Monday 12:00 is 99 h 50 min.
    expect((await listIncompletePackedOrders(viewer, { now: NOW, quietHours: 99 })).total).toBe(1);
    expect((await listIncompletePackedOrders(viewer, { now: NOW, quietHours: 100 })).total).toBe(0);
    expect((await listIncompletePackedOrders(viewer, { now: local("2026-11-12", "12:00", CET) })).total).toBe(0);
  });
});

describe("getBaselineSuggestion", () => {
  it("suggests the measured median per station and element type", async () => {
    const b = await getBaselineSuggestion(viewer, { ...OCTOBER, minSamples: 1 });
    expect(b.period).toEqual(OCTOBER);
    expect(b.weeks).toBe(4.4);
    expect(b.rows).toHaveLength(2);
    // Station 10: 1200, 1800, 1800, 3600. Quartiles 1650 and 2250.
    expect(b.rows[0]).toMatchObject({
      stationNo: 1,
      elementTypeId: "vindue_1_fag",
      samples: 4,
      meanSeconds: 2100,
      p25Seconds: 1650,
      p75Seconds: 2250,
      currentSeconds: 1500,
      currentSource: "manual",
      suggestedSeconds: 1800,
    });
    expect(b.rows[1]).toMatchObject({ stationNo: 7, samples: 3, suggestedSeconds: 600, currentSeconds: 600 });
  });

  it("leaves out pairs with fewer samples than asked for", async () => {
    expect((await getBaselineSuggestion(viewer, { ...OCTOBER, minSamples: 4 })).rows.map((r) => r.stationNo)).toEqual([1]);
    // The default is five samples.
    expect((await getBaselineSuggestion(viewer, OCTOBER)).rows).toEqual([]);
  });
});

/**
 * 50011: three elements expected, assembled on Thursday 12 November and two
 * of them checked out at Pakning (Arbejdsform Pakning), the third not yet.
 * 50012: three check-outs in October, at the packing station's time per piece.
 */
const checkOut = (time: number, over: Partial<Scan>): Scan =>
  scan("Out", time, { ...over, ...PACKING, event: "CheckedOut", durationSec: 0 });
const HALF_CHECKED_OUT = {
  scans: [
    ...[1, 2, 3].flatMap((piece) =>
      pass(local("2026-11-12", "07:00", CET), local("2026-11-12", "07:20", CET), element(50011, piece))
    ),
    checkOut(local("2026-11-12", "09:00", CET), element(50011, 1)),
    checkOut(local("2026-11-12", "09:05", CET), element(50011, 2)),
  ],
  info: {
    orderNo: 50011,
    customer: "Holm Byg",
    caseName: "Søvej 3",
    deliveryWeek: 47,
    deliveryYear: 2026,
    expectedElements: [{ position: 1, quantity: 3, elementTypeId: TYPE_A }],
  },
};
const OCTOBER_CHECKOUTS = {
  scans: [1, 2, 3].map((piece) => checkOut(local("2026-10-22", `09:0${piece}`), element(50012, piece))),
  info: {
    orderNo: 50012,
    customer: "Holm Byg",
    caseName: "Søvej 5",
    deliveryWeek: 44,
    deliveryYear: 2026,
    expectedElements: [{ position: 1, quantity: 3, elementTypeId: TYPE_A }],
  },
};

describe("check-outs at Pakning in the lists", () => {
  beforeEach(async () => {
    await db.reset();
    await seedConfig(db);
    await seedOctober(db, [...IN_PROGRESS_ORDERS, HALF_PACKED, HALF_CHECKED_OUT, OCTOBER_CHECKOUTS]);
  });

  it("an order half checked out is listed after the quiet hours, with what is checked out", async () => {
    const list = await listIncompletePackedOrders(viewer, { now: NOW });
    expect(list.rows.map((r) => r.orderNo)).toEqual([50011, 50009]);
    expect(list.rows[0]).toMatchObject({
      status: "in_progress",
      elementsExpected: 3,
      elementsPacked: 2,
      elementsCheckedOut: 2,
      missingElements: [{ position: 1, subPosition: 1, expected: 3, seen: 3, packed: 2, checkedOut: 2 }],
    });
    expect(list.rows[1].elementsCheckedOut).toBe(0);
    expect((await listIncompletePackedOrders(viewer, { now: local("2026-11-12", "12:00", CET) })).total).toBe(0);
  });

  it("check-outs are no samples for a normal time", async () => {
    const b = await getBaselineSuggestion(viewer, { ...OCTOBER, minSamples: 1 });
    expect(b.rows.find((r) => r.stationNo === 7)).toMatchObject({ samples: 3, suggestedSeconds: 600 });
  });
});

describe("getCapacityPlan", () => {
  it("says there is no data and shows the calendar of the week", async () => {
    await db.withService((tx) =>
      tx.query("insert into config.calendar_closed_days (day, name) values (date '2026-11-18', 'Lukket')")
    );
    const plan = await getCapacityPlan(viewer, { day: "2026-11-18" });
    expect(plan).toMatchObject({
      available: false,
      reason: "no_planned_orders",
      weekStart: "2026-11-16",
      isoWeek: 47,
      assemblyStations: 2,
      // 50009 is in progress with delivery week 47.
      openOrdersDue: 1,
    });
    expect(plan.message).toContain("Ingen data endnu");
    expect(plan.days.map((d) => [d.day, d.weekday, d.closed, d.shiftSeconds])).toEqual([
      ["2026-11-16", 1, false, 28800],
      ["2026-11-17", 2, false, 28800],
      ["2026-11-18", 3, true, 0],
      ["2026-11-19", 4, false, 28800],
      ["2026-11-20", 5, false, 28800],
      ["2026-11-21", 6, false, 0],
      ["2026-11-22", 7, false, 0],
    ]);
    expect(plan.days[2].closedName).toBe("Lukket");
    expect(plan.days.every((d) => d.plannedOrders === null && d.plannedLoadSeconds === null)).toBe(true);
  });
});

describe("getCapacityWeeks", () => {
  type Pos = {
    quantity: number;
    /** The openings of its fields. */
    fields: string[];
    /** The fields (1-based) with a sash; null for a position without a cutting list. Default: every field. */
    sashes?: number[] | null;
  };

  /** A production list: header customer, positions with a quantity, their fields and their cutting list. */
  const list = (orderNo: number, week: number, printDate: string, positions: Pos[]) => ({
    file_name: `${orderNo}.pdf`,
    order_no: orderNo,
    print_date: printDate,
    parsed: {
      header: { customer: [`Kunde ${orderNo}`, "Vej 1"], deliveryWeek: String(week) },
      positions: positions.map((p, i) => {
        const sashes = p.sashes === undefined ? p.fields.map((_, n) => n + 1) : p.sashes;
        return {
          number: i + 1,
          subNumber: null,
          quantity: p.quantity,
          fields: p.fields.map((opening) => ({ opening })),
          ...(sashes === null
            ? {}
            : {
                cutting: [
                  ...["Ne", "Øv", "Ve", "Hø"].map((side) => ({ section: "Karm", field: null, side })),
                  ...sashes.flatMap((n) => ["Ne", "Øv"].map((side) => ({ section: "Ramme", field: String(n), side }))),
                  { section: "Sprosse", field: "1", side: "Lod." },
                ],
              }),
        };
      }),
    },
  });

  /** A KMW frame: one pass of a part (scan id = element barcode + part) through the welder. */
  const frame = (key: string, at: number, part: string | null, welded = true) => ({
    frame_key: key,
    welded,
    scan_id: part,
    element_barcode: part?.slice(0, 12) ?? null,
    order_no: part ? Number(part.slice(0, 6)) : null,
    weld_start: welded ? new Date(at).toISOString() : null,
    left_welder: new Date(at + 120_000).toISOString(),
  });

  beforeEach(async () => {
    const window = { quantity: 2, fields: ["Drej Kip V.I."] }; // karm + ramme: 2 welds each
    const docs = [
      list(50006, 45, "2026-10-20", [window]), // started, overdue, 1 of 2 assembled
      list(50007, 48, "2026-11-02", [{ quantity: 1, fields: ["Drej Kip V.I."] }]), // started, its one element assembled
      list(50009, 47, "2026-11-02", [window]), // started, 1 of 2 assembled
      // Not scanned, on KMW now. The position without fields is no element.
      list(60001, 48, "2026-11-10", [
        window,
        { quantity: 1, fields: ["Terrassedør stå.", "Terrassedør H.U."] }, // karm + 2 rammer
        { quantity: 5, fields: [] },
      ]),
      list(60002, 44, "2026-10-01", [{ quantity: 4, fields: ["Fast karm"], sashes: [] }]), // not scanned and past due: left out
      // No cutting list: estimated from the fields, the fixed one has no sash.
      list(60004, 49, "2026-11-10", [{ quantity: 2, fields: ["Fast karm", "Drej Kip H.I."], sashes: null }]),
    ];
    const frames = [
      // 60001 position 1, piece 1: karm and ramme welded in week 46.
      frame("f1", local("2026-11-10", "08:00", CET), "06000101010102"),
      frame("f2", local("2026-11-10", "08:05", CET), "06000101010112"),
      // Piece 2: the karm welded late Sunday (week 46) and again just after midnight (week 47); the ramme
      // went through without a weld cycle.
      frame("f3", local("2026-11-15", "23:30", CET), "06000101010202"),
      frame("f4", local("2026-11-16", "00:30", CET), "06000101010202"),
      frame("f5", local("2026-11-16", "08:00", CET), "06000101010212", false),
      // Welded and taken out before the buffer: no order, still a weld made.
      frame("f6", local("2026-11-16", "09:00", CET), null),
    ];
    await db.withService(async (tx) => {
      await tx.query(
        `insert into raw.order_documents (file_name, order_no, print_date, parsed)
         select file_name, order_no, print_date, parsed
           from jsonb_to_recordset($1::jsonb) as d(file_name text, order_no integer, print_date date, parsed jsonb)`,
        [JSON.stringify(docs)]
      );
      await tx.query(
        `insert into raw.kmw_frames (frame_key, welded, scan_id, element_barcode, order_no, weld_start, left_welder)
         select frame_key, welded, scan_id, element_barcode, order_no, weld_start, left_welder
           from jsonb_to_recordset($1::jsonb) as f(frame_key text, welded boolean, scan_id text, element_barcode text,
                                                   order_no integer, weld_start timestamptz, left_welder timestamptz)`,
        [JSON.stringify(frames)]
      );
    });
  });

  it("puts the welds still to make in their delivery week, overdue ones in the first", async () => {
    const c = await getCapacityWeeks(viewer, { day: "2026-11-18", weeks: 3, now: NOW });
    expect(c.from).toBe("2026-11-16");
    // KMW Weld: at most 120 and planned 90 welds a working day, 5 working days a week (Mon-Fri 06-14).
    expect(c.maxWeldsPerDay).toBe(120);
    expect(c.plannedWeldsPerDay).toBe(90);
    expect(
      c.weeks.map((w) => [
        w.weekStart,
        w.isoWeek,
        w.shiftSeconds,
        w.workingDays,
        w.maxWelds,
        w.plannedWelds,
        w.loadWelds,
        w.loadElements,
        w.orders,
      ])
    ).toEqual([
      ["2026-11-16", 47, 144000, 5, 600, 450, 4, 2, 2],
      ["2026-11-23", 48, 144000, 5, 600, 450, 4, 2, 2],
      ["2026-11-30", 49, 144000, 5, 600, 450, 4, 2, 1],
    ]);
    expect(c.orders).toEqual([
      // No KMW data: the scanned element counts, and half of the order's 4 welds remain.
      {
        weekStart: "2026-11-16",
        orderNo: "50006",
        name: "Hansen Byg",
        deliveryDate: "2026-11-02",
        elements: 2,
        finishedElements: 1,
        finishedSource: "scan",
        remainingElements: 1,
        welds: 4,
        weldedWelds: 0,
        weldedElements: 0,
        remainingWelds: 2,
        weldsEstimated: false,
        started: true,
        overdue: true,
      },
      expect.objectContaining({
        orderNo: "50009",
        weekStart: "2026-11-16",
        remainingElements: 1,
        remainingWelds: 2,
        overdue: false,
      }),
      expect.objectContaining({
        orderNo: "50007",
        weekStart: "2026-11-23",
        welds: 2,
        remainingWelds: 0,
        finishedSource: "scan",
        started: true,
      }),
      // Welded on KMW and never scanned: piece 1 is done (2 welds), piece 2 has its karm (the second weld of
      // the same part and the pass without a weld cycle add nothing). 7 welds, 3 made.
      {
        weekStart: "2026-11-23",
        orderNo: "60001",
        name: "Kunde 60001",
        deliveryDate: "2026-11-23",
        elements: 3,
        finishedElements: 1,
        finishedSource: "weld",
        remainingElements: 2,
        welds: 7,
        weldedWelds: 3,
        weldedElements: 1,
        remainingWelds: 4,
        weldsEstimated: false,
        started: false,
        overdue: false,
      },
      expect.objectContaining({
        orderNo: "60004",
        weekStart: "2026-11-30",
        elements: 2,
        finishedElements: 0,
        finishedSource: null,
        welds: 4,
        remainingWelds: 4,
        weldsEstimated: true,
      }),
    ]);
  });

  it("gives the welds made per production week, and no figure before KMW sent data", async () => {
    const c = await getCapacityWeeks(viewer, { day: "2026-11-18", weeks: 1, now: NOW });
    expect(c.dataFrom).toBe(new Date(local("2026-11-10", "08:00", CET)).toISOString());
    // Six weeks up to this one. Weeks are Copenhagen weeks: Sunday 23:30 is week 46, Monday 00:30 week 47.
    expect(
      c.produced.map((w) => [w.weekStart, w.isoWeek, w.workingDays, w.maxWelds, w.plannedWelds, w.welds, w.elements])
    ).toEqual([
      ["2026-10-12", 42, 5, 600, 450, null, null],
      ["2026-10-19", 43, 5, 600, 450, null, null],
      ["2026-10-26", 44, 5, 600, 450, null, null],
      ["2026-11-02", 45, 5, 600, 450, null, null],
      ["2026-11-09", 46, 5, 600, 450, 3, 2],
      ["2026-11-16", 47, 5, 600, 450, 2, 1],
    ]);
  });

  it("leaves a cancelled order out, and takes a packed one as finished", async () => {
    await db.withService(async (tx) => {
      await tx.query("update core.orders set status = 'cancelled' where order_no = 50007");
      await tx.query("update core.orders set status = 'packed', packed_at = now() where order_no = 50009");
    });
    const c = await getCapacityWeeks(viewer, { day: "2026-11-18", weeks: 2, now: NOW });
    expect(c.orders.map((o) => o.orderNo)).toEqual(["50006", "50009", "60001"]);
    expect(c.orders[1]).toMatchObject({
      elements: 2,
      finishedElements: 2,
      finishedSource: "packed",
      welds: 4,
      remainingWelds: 0,
    });
    expect(c.weeks.map((w) => [w.isoWeek, w.loadWelds, w.loadElements, w.orders])).toEqual([
      [47, 2, 1, 2],
      [48, 4, 2, 1],
    ]);
  });

  it("places a week 53 printed in the next ISO year in the year before", async () => {
    await db.withService((tx) =>
      tx.query(
        `insert into raw.order_documents (file_name, order_no, print_date, parsed)
         values ('60003.pdf', 60003, '2027-01-05',
                 '{"header": {"deliveryWeek": "53"}, "positions": [{"number": 1, "quantity": 1, "fields": [{}]}]}')`
      )
    );
    const c = await getCapacityWeeks(viewer, { day: "2026-12-28", weeks: 1, now: NOW });
    // 60003's element (1 weld, estimated: no cutting list), and 50006 and 50009 carried in, started and
    // unfinished, with 2 welds each.
    expect(c.weeks.map((w) => [w.weekStart, w.isoWeek, w.loadWelds, w.loadElements])).toEqual([
      ["2026-12-28", 53, 5, 3],
    ]);
    expect(c.orders.find((o) => o.orderNo === "60003")).toMatchObject({
      weekStart: "2026-12-28",
      deliveryDate: "2026-12-28",
      welds: 1,
      weldsEstimated: true,
      overdue: false,
    });
  });

  it("takes both capacity lines from the settings times the working days, and needs a portal role", async () => {
    await db.withService(async (tx) => {
      await tx.query("insert into config.calendar_closed_days (day, name) values (date '2026-11-18', 'Lukket')");
      await tx.query("update config.settings set value = '100' where key = 'weld_capacity_per_day'");
      await tx.query("update config.settings set value = '80' where key = 'weld_planned_per_day'");
    });
    const c = await getCapacityWeeks(viewer, { day: "2026-11-18", weeks: 2, now: NOW });
    expect(c.maxWeldsPerDay).toBe(100);
    expect(c.plannedWeldsPerDay).toBe(80);
    expect(c.weeks.map((w) => [w.weekStart, w.workingDays, w.maxWelds, w.plannedWelds])).toEqual([
      ["2026-11-16", 4, 400, 320],
      ["2026-11-23", 5, 500, 400],
    ]);
    expect(c.produced.at(-1)).toMatchObject({ weekStart: "2026-11-16", workingDays: 4, maxWelds: 400, plannedWelds: 320 });
    // Without a setting that line is missing; the load is still counted.
    await db.withService((tx) => tx.query("delete from config.settings where key = 'weld_capacity_per_day'"));
    const none = await getCapacityWeeks(viewer, { day: "2026-11-18", weeks: 1, now: NOW });
    expect(none.maxWeldsPerDay).toBeNull();
    expect(none.weeks.map((w) => [w.workingDays, w.maxWelds, w.plannedWelds, w.loadWelds])).toEqual([[4, null, 320, 4]]);
    // The function checks the role itself (it is security definer): another account is refused.
    const stranger = { ...viewer, accountId: "00000000-0000-4000-8000-000000000000" };
    await expect(getCapacityWeeks(stranger, { now: NOW })).rejects.toBeInstanceOf(ReportAccessError);
  });
});

describe("getStaffingAnalysis", () => {
  it("says there is no data and shows output per station per day", async () => {
    const s = await getStaffingAnalysis(viewer, { from: "2026-10-21", to: "2026-10-21" });
    expect(s).toMatchObject({ available: false, reason: "no_staffing_data", clock: "working" });
    expect(s.message).toContain("Ingen data endnu");
    expect(s.days.map((d) => [d.stationNo, d.localDay, d.countThrough, d.timePerPiece.seconds, d.people])).toEqual([
      [1, "2026-10-21", 1, 1800, null],
      [7, "2026-10-21", 1, 600, null],
    ]);
    const one = await getStaffingAnalysis(viewer, { ...OCTOBER, stationNo: 7 });
    expect(one.days.map((d) => d.localDay)).toEqual(["2026-10-21", "2026-10-26", "2026-10-31"]);
  });
});
