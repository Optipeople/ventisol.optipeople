import { describe, expect, it } from "vitest";
import { at, pass, PACKING } from "@/lib/test-helpers";
import { ALWAYS_OPEN, DEFAULT_CALENDAR, workingSecondsBetween } from "./calendar";
import {
  deriveMachineEvents,
  deriveMachineStationDay,
  EMPTY_RAW_MACHINE_DATA,
  machineOf,
  orderMachine,
  originOf,
  SCHIRMER_CUT_CAP_SECONDS,
  schirmerCuts,
  schirmerCutSpan,
  withPreviousLabels,
  type MachineStation,
  type RawMachineData,
} from "./machine";
import { deriveOrder, deriveOrders } from "./order";
import type { DerivedOrder, MachineEventRow, OrderInfo, OrderMachineEvent, OrderStepRow, StepKey } from "./types";

const SCHIRMER_ID = "ef5f0f3c-baa6-45ec-aa00-08d85ecb2d4c";
const WELDER_ID = "29ae359e-43bc-4ede-357d-08df4f7b5cd8";
const BUFFER_ID = "14fb9a26-5ef7-4c73-12ad-08df4f8d3d27";

const STATIONS: MachineStation[] = [
  { stationNo: 901, name: "Schirmer", kind: "machine", opticloudMachineId: SCHIRMER_ID },
  { stationNo: 902, name: "KMW Svejser", kind: "machine", opticloudMachineId: WELDER_ID },
  { stationNo: 904, name: "KMW Buffer", kind: "buffer", opticloudMachineId: BUFFER_ID },
];
const [SCHIRMER, WELDER, BUFFER] = STATIONS;

const iso = (ms: number) => new Date(ms).toISOString();
const raw = (over: Partial<RawMachineData>): RawMachineData => ({ ...EMPTY_RAW_MACHINE_DATA, ...over });

const ORDER = 58556;
const el = (piece: number) => `0585560501${String(piece).padStart(2, "0")}`;

function label(time: number, piece = 1, orderNo = ORDER): OrderMachineEvent {
  return { machine: "schirmer", eventType: "part", eventAt: iso(time), endedAt: null, orderNo, barcode: el(piece) };
}
function weld(from: number, to: number | null, piece = 1): OrderMachineEvent {
  return { machine: "kmw_welding", eventType: "run", eventAt: iso(from), endedAt: to != null ? iso(to) : null, orderNo: ORDER, barcode: el(piece) };
}
function clean(from: number, to: number | null, piece = 1): OrderMachineEvent {
  return { machine: "kmw_corner_cleaning", eventType: "run", eventAt: iso(from), endedAt: to != null ? iso(to) : null, orderNo: ORDER, barcode: el(piece) };
}
function inBuffer(from: number, to: number | null, piece = 1): OrderMachineEvent {
  return { machine: "buffer", eventType: "run", eventAt: iso(from), endedAt: to != null ? iso(to) : null, orderNo: ORDER, barcode: el(piece) };
}

const info: OrderInfo = {
  orderNo: ORDER,
  deliveryWeek: 44,
  deliveryYear: 2026,
  expectedElements: [{ position: 5, quantity: 1, elementTypeId: "vindue_1_fag" }],
};

const step = (d: DerivedOrder, key: StepKey) => d.steps.find((s) => s.step === key) as OrderStepRow;
const leadSum = (d: DerivedOrder, field: "durationSeconds" | "durationWorkingSeconds") =>
  d.steps.filter((s) => s.countsInLead).reduce((t, s) => t + (s[field] ?? 0), 0);

// ---------------------------------------------------------------------------
// §3 events
// ---------------------------------------------------------------------------

describe("deriveMachineEvents", () => {
  it("names the machine of a station by kind and name", () => {
    expect(STATIONS.map(machineOf)).toEqual(["schirmer", "kmw_welding", "buffer"]);
    expect(machineOf({ name: "KMW", kind: "machine" })).toBe("kmw_welding");
    expect(machineOf({ name: "Fræser", kind: "machine" })).toBeNull();
  });

  it("turns the gateways' lists into events keyed as the contract says", () => {
    const events = deriveMachineEvents(
      raw({
        schirmerParts: [
          { partId: "P1", elementBarcode: el(1), orderNo: ORDER, commission: "K1", lot: "L7", barNo: 2, partNo: 3, lengthMm: 1188, labelTime: at("06:00"), machineId: null },
          { partId: "P0", elementBarcode: null, orderNo: 2, commission: null, lot: null, barNo: null, partNo: null, lengthMm: null, labelTime: at("06:01"), machineId: null },
          { partId: "P2", elementBarcode: el(1), orderNo: ORDER, commission: null, lot: null, barNo: null, partNo: null, lengthMm: null, labelTime: null, machineId: null },
        ],
        kmwFrames: [
          // No WeldStart: put back from LeftWelder by TotalSec.
          { frameKey: "2026-10-21 06:30:00", result: "OK", welded: true, elementBarcode: el(1), orderNo: ORDER, weldStart: null, heatSec: 30, pressSec: 10, leftWelder: at("06:32"), waitSec: 5, bufferInfeed: at("06:40"), cleanerSec: 300, totalSec: 120, note: null, machineId: WELDER_ID },
          // Not through the corner cleaner yet.
          { frameKey: "F2", result: null, welded: null, elementBarcode: el(2), orderNo: ORDER, weldStart: at("06:50"), heatSec: null, pressSec: null, leftWelder: null, waitSec: null, bufferInfeed: null, cleanerSec: null, totalSec: null, note: null, machineId: null },
        ],
        kmwParts: [
          { partKey: "K1", elementBarcode: el(1), orderNo: ORDER, partType: "Ramme", status: "InBuffer", enteredBuffer: at("06:41"), leftBuffer: null, station: null, bufferMinutes: null, path: "A", machineId: BUFFER_ID },
          { partKey: "K2", elementBarcode: el(1), orderNo: ORDER, partType: "Ramme", status: "Gone", enteredBuffer: null, leftBuffer: null, station: null, bufferMinutes: null, path: null, machineId: null },
        ],
        kmwBuffer: [
          { slotTime: at("07:00"), percentOccupied: 42.5, freeCompartments: 10, parts: 30, elements: 12, orders: 4, oldestPartMinutes: 95, oldestOrderNo: 58550, partsOver4h: 0, partsOver24h: 0, machineId: null },
        ],
      }),
      STATIONS
    );
    const byId = Object.fromEntries(events.map((e) => [e.sourceId, e]));
    expect(Object.keys(byId).sort()).toEqual(
      ["kb:" + iso(at("07:00")), "kc:2026-10-21 06:30:00", "kf:2026-10-21 06:30:00", "kf:F2", "kp:K1", "sp:P0", "sp:P1"].sort()
    );
    expect(byId["sp:P1"]).toMatchObject({
      machine: "schirmer",
      stationNo: 901,
      eventType: "part",
      eventAt: iso(at("06:00")),
      endedAt: null,
      orderNo: ORDER,
      barcode: el(1),
      value: 1188,
      payload: { lot: "L7", barNo: 2, partNo: 3, commission: "K1" },
    });
    // A test part keeps its order number.
    expect(byId["sp:P0"].orderNo).toBe(2);
    expect(byId["kf:2026-10-21 06:30:00"]).toMatchObject({
      machine: "kmw_welding",
      stationNo: 902,
      eventAt: iso(at("06:30")),
      endedAt: iso(at("06:32")),
      durationSeconds: 120,
      value: 120,
      payload: { result: "OK", welded: true, heatSec: 30, pressSec: 10, waitSec: 5, note: null },
    });
    expect(byId["kc:2026-10-21 06:30:00"]).toMatchObject({
      machine: "kmw_corner_cleaning",
      stationNo: 902,
      eventType: "run",
      eventAt: iso(at("06:32")),
      endedAt: iso(at("06:40")),
      value: 300,
    });
    expect(byId["kf:F2"]).toMatchObject({ endedAt: null, durationSeconds: null, value: null });
    expect(byId["kp:K1"]).toMatchObject({ machine: "buffer", stationNo: 904, eventType: "run", endedAt: null, payload: { partType: "Ramme", path: "A", status: "InBuffer", station: null } });
    expect(byId["kb:" + iso(at("07:00"))]).toMatchObject({ machine: "buffer", stationNo: 904, eventType: "fill_level", value: 42.5 });
    expect(byId["kb:" + iso(at("07:00"))].payload).toMatchObject({ oldestOrderNo: 58550, parts: 30 });
  });

  it("gives a position-first Schirmer barcode the order-first form the stations scan", () => {
    const events = deriveMachineEvents(
      raw({
        schirmerParts: [
          { partId: "PF", elementBarcode: "250589860101", orderNo: 58986, commission: null, lot: null, barNo: null, partNo: null, lengthMm: null, labelTime: at("06:00"), machineId: null },
        ],
        kmwParts: [
          { partKey: "KF", elementBarcode: "250589860101", orderNo: 58986, partType: null, status: null, enteredBuffer: at("06:41"), leftBuffer: null, station: null, bufferMinutes: null, path: null, machineId: null },
        ],
      }),
      STATIONS
    );
    expect(events.map((e) => e.barcode)).toEqual(["058986250101", "058986250101"]);
  });

  it("turns the machine API rows into events of the station with that OptiCloud id", () => {
    const events = deriveMachineEvents(
      raw({
        states: [
          { machineId: SCHIRMER_ID, startAt: at("06:00"), endAt: at("07:00"), state: "running" },
          { machineId: SCHIRMER_ID, startAt: at("07:00"), endAt: null, state: "stopped" },
          { machineId: "unknown-machine", startAt: at("06:00"), endAt: null, state: "running" },
        ],
        stops: [
          { stopId: "S1", machineId: WELDER_ID, startAt: at("08:00"), endAt: at("08:20"), reason: "Værktøjsskift", categoryName: "Omstilling", isPlanned: false, durationSeconds: 1200 },
        ],
        counterHours: [{ machineId: BUFFER_ID, counter: "ud", hourStart: at("06:00"), produced: 17, rejected: 1 }],
        runs: [
          {
            runKey: `${SCHIRMER_ID}:9:1:x`,
            machineId: SCHIRMER_ID,
            orderNumber: "L7",
            startAt: at("06:00"),
            endAt: at("06:45"),
            counters: [{ name: "lot", produced: 2 }, { name: "snit", produced: 40, rejected: 0 }],
          },
        ],
      }),
      STATIONS
    );
    const byId = Object.fromEntries(events.map((e) => [e.sourceId, e]));
    expect(byId[`ms:${SCHIRMER_ID}:${iso(at("06:00"))}`]).toMatchObject({ machine: "schirmer", stationNo: 901, eventType: "running", durationSeconds: 3600 });
    expect(byId[`ms:${SCHIRMER_ID}:${iso(at("07:00"))}`]).toMatchObject({ eventType: "stopped", endedAt: null });
    expect(events.some((e) => e.sourceId.includes("unknown-machine"))).toBe(false);
    expect(byId["st:S1"]).toMatchObject({ machine: "kmw_welding", stationNo: 902, eventType: "stop", value: 1200, durationSeconds: 1200, payload: { reason: "Værktøjsskift", category: "Omstilling", planned: false } });
    expect(byId[`ch:${BUFFER_ID}:ud:${iso(at("06:00"))}`]).toMatchObject({ machine: "buffer", eventType: "counter_hour", value: 17, endedAt: iso(at("07:00")), payload: { counter: "ud", rejected: 1 } });
    expect(byId[`run:${SCHIRMER_ID}:9:1:x`]).toMatchObject({ machine: "schirmer", eventType: "run", orderNo: null, value: 40, payload: { lot: "L7" } });
    expect(originOf(`run:${SCHIRMER_ID}:9:1:x`)).toBe("order_run");
    expect(originOf("kp:K1")).toBe("buffer_part");
  });
});

// ---------------------------------------------------------------------------
// §4 order steps
// ---------------------------------------------------------------------------

describe("steps 1 to 4 from machine events", () => {
  // Schirmer labels 06:00 and 06:20 (each part cut in the 5 minutes before its
  // label: 05:55 to 06:00 and 06:15 to 06:20), wait, KMW 06:30 to 06:40
  // (+ cleaning to 06:45), buffer 06:45 to 08:00, assembly 08:00 to 09:00,
  // packing 09:30 to 09:40.
  const machineEvents = [
    label(at("06:00")),
    label(at("06:20")),
    weld(at("06:30"), at("06:35")),
    clean(at("06:35"), at("06:45")),
    inBuffer(at("06:45"), at("08:00")),
  ];
  const scans = [
    ...pass(at("08:00"), at("09:00"), { barcode: el(1), piece: 1 }),
    ...pass(at("09:30"), at("09:40"), { barcode: el(1), piece: 1, ...PACKING }),
  ];
  const ctx = { now: at("12:00"), calendar: DEFAULT_CALENDAR, machineEvents };

  it("measures the four steps, starts the order where the first part's cut began and keeps the sum", () => {
    const d = deriveOrder(scans, info, ctx) as DerivedOrder;
    expect(d.order).toMatchObject({
      status: "packed",
      startAt: iso(at("05:55")),
      startSource: "machine",
      firstScanAt: iso(at("08:00")),
      leadSeconds: (at("09:40") - at("05:55")) / 1000,
      startLocalDay: "2026-10-21",
    });
    expect(step(d, "schirmer")).toMatchObject({
      source: "machine", countsInLead: true, startAt: iso(at("05:55")), endAt: iso(at("06:20")),
      // Two cuts of 5 minutes; the 15 minutes between them the order waits.
      durationSeconds: 1500, workSeconds: 600, waitSeconds: 900, touchSeconds: null, isOpen: false,
    });
    expect(step(d, "wait_kmw")).toMatchObject({
      source: "machine", countsInLead: true, startAt: iso(at("06:20")), endAt: iso(at("06:30")), durationSeconds: 600, waitSeconds: 600, workSeconds: 0,
    });
    expect(step(d, "kmw")).toMatchObject({
      source: "machine", countsInLead: true, startAt: iso(at("06:30")), endAt: iso(at("06:45")), durationSeconds: 900, workSeconds: 900, waitSeconds: 0,
    });
    expect(step(d, "buffer")).toMatchObject({
      source: "machine", countsInLead: true, startAt: iso(at("06:45")), endAt: iso(at("08:00")), durationSeconds: 4500, waitSeconds: 4500,
    });
    expect(step(d, "assembly").durationSeconds).toBe(3600);
    expect(leadSum(d, "durationSeconds")).toBe(d.order.leadSeconds);
    expect(leadSum(d, "durationWorkingSeconds")).toBe(d.order.leadWorkingSeconds);
    // Work: assembly, packing, KMW runs and the Schirmer cuts, not the wait between them.
    expect(d.order.workSeconds).toBe(3600 + 600 + 900 + 600);
    expect(d.order.workSeconds + d.order.waitSeconds).toBe(d.order.elapsedSeconds);
  });

  it("a measured Schirmer step replaces the assumed one", () => {
    const d = deriveOrder(scans, info, { ...ctx, params: { schirmerAssumedSeconds: 3600 } }) as DerivedOrder;
    expect(step(d, "schirmer")).toMatchObject({ source: "machine", durationSeconds: 1500, workSeconds: 600, countsInLead: true });
    const without = deriveOrder(scans, info, { ...ctx, machineEvents: [], params: { schirmerAssumedSeconds: 3600 } }) as DerivedOrder;
    expect(step(without, "schirmer")).toMatchObject({ source: "assumed", durationSeconds: 3600, countsInLead: false });
  });

  it("leaves an order without machine events as it was", () => {
    const withEvents = deriveOrder(scans, info, { ...ctx, machineEvents: [] }) as DerivedOrder;
    const plain = deriveOrder(scans, info, { now: ctx.now, calendar: DEFAULT_CALENDAR }) as DerivedOrder;
    expect(withEvents).toEqual(plain);
    expect(plain.order.startSource).toBe("first_scan");
    for (const key of ["schirmer", "wait_kmw", "kmw", "buffer"] as const) {
      expect(step(plain, key)).toMatchObject({ source: "none", durationSeconds: null, countsInLead: false });
    }
  });

  it("ignores test orders and the machine API kinds", () => {
    const other = [
      label(at("05:00"), 1, 2),
      { ...label(at("05:00")), machine: "schirmer" as const, eventType: "run" as const },
      { ...label(at("05:00")), machine: "buffer" as const, eventType: "fill_level" as const },
    ];
    const plain = deriveOrders(scans, [info], { now: ctx.now, calendar: DEFAULT_CALENDAR });
    expect(deriveOrders(scans, [info], { ...ctx, machineEvents: other })).toEqual(plain);
  });

  it("counts the working twins with the work calendar, over a night", () => {
    // Schirmer on Tuesday afternoon (13:00 to 13:30, the shift ends 14:00),
    // KMW Wednesday 06:30: the night is wall clock only.
    const events = [
      label(at("13:00", "2026-10-20")),
      label(at("13:30", "2026-10-20")),
      weld(at("06:30"), at("06:40")),
      inBuffer(at("06:40"), at("08:00")),
    ];
    const d = deriveOrder(scans, info, { ...ctx, machineEvents: events }) as DerivedOrder;
    const wait = step(d, "wait_kmw");
    expect(wait.durationSeconds).toBe((at("06:30") - at("13:30", "2026-10-20")) / 1000);
    expect(wait.durationWorkingSeconds).toBe(30 * 60 + 30 * 60);
    expect(wait.durationWorkingSeconds).toBe(workingSecondsBetween(at("13:30", "2026-10-20"), at("06:30"), DEFAULT_CALENDAR));
    expect(d.order.startLocalDay).toBe("2026-10-20");
    expect(leadSum(d, "durationWorkingSeconds")).toBe(d.order.leadWorkingSeconds);
    expect(leadSum(d, "durationSeconds")).toBe(d.order.leadSeconds);
  });

  it("gives an overlap with assembly to assembly", () => {
    // Element 1 is assembled 06:40 to 07:30 while element 2 is welded 07:00 to 07:10.
    const events = [label(at("06:00")), label(at("06:10"), 2), weld(at("06:20"), at("06:30")), weld(at("07:00"), at("07:10"), 2), inBuffer(at("06:30"), at("06:40"))];
    const overlapScans = [
      ...pass(at("06:40"), at("07:30"), { barcode: el(1), piece: 1 }),
      ...pass(at("07:40"), at("08:00"), { barcode: el(2), piece: 2 }),
    ];
    const d = deriveOrder(overlapScans, null, { now: at("09:00"), calendar: DEFAULT_CALENDAR, machineEvents: events }) as DerivedOrder;
    expect(step(d, "kmw")).toMatchObject({ startAt: iso(at("06:20")), endAt: iso(at("07:10")), durationSeconds: 600, workSeconds: 600 });
    expect(step(d, "assembly").workSeconds).toBe(50 * 60 + 20 * 60);
    expect(leadSum(d, "durationSeconds")).toBe(d.order.elapsedSeconds);
  });

  it("gives an order with machine events and no scan a row in progress, in the step it is in now", () => {
    const events = [label(at("06:00")), label(at("06:20")), weld(at("06:30"), at("06:40")), inBuffer(at("06:40"), null)];
    const typical = { stations: [{ stationNo: 1, kind: "assembly" as const, seconds: 600 }], waitBeforePackingSeconds: null };
    const [d] = deriveOrders([], [], { now: at("09:00"), calendar: DEFAULT_CALENDAR, machineEvents: events, typical });
    expect(d.order).toMatchObject({
      orderNo: ORDER,
      status: "in_progress",
      startSource: "machine",
      startAt: iso(at("05:55")),
      firstScanAt: iso(at("05:55")),
      lastScanAt: iso(at("06:40")),
      elapsedSeconds: 3 * 3600 + 300,
      elementsSeen: 0,
      currentStep: "buffer",
      currentStationNos: [],
      forecastReadyAt: null,
      touchSeconds: 0,
      packedAt: null,
      leadSeconds: null,
    });
    expect(d.elements).toEqual([]);
    expect(d.intervals).toEqual([]);
    expect(step(d, "buffer")).toMatchObject({ source: "machine", isOpen: true, startAt: iso(at("06:40")), endAt: null, durationSeconds: 2 * 3600 + 20 * 60 });
    expect(step(d, "assembly")).toMatchObject({ source: "scans", durationSeconds: null, isOpen: false });
    expect(leadSum(d, "durationSeconds")).toBe(d.order.elapsedSeconds);
    expect(leadSum(d, "durationWorkingSeconds")).toBe(d.order.elapsedWorkingSeconds);

    // With a document, the elements not seen yet are forecast.
    const [withDoc] = deriveOrders([], [info], { now: at("09:00"), calendar: DEFAULT_CALENDAR, machineEvents: events, typical });
    expect(withDoc.order.forecastBasis).toBe("document");
    expect(withDoc.order.forecastReadyAt).not.toBeNull();

    // Only labelled on the Schirmer so far: at Schirmer, then waiting for KMW
    // (KMW data exists from 1 Dec on).
    const dec = (hhmm: string) => at(hhmm, "2026-12-10");
    const cut = [label(dec("06:00")), label(dec("06:20"))];
    const [labelled] = deriveOrders([], [], { now: dec("06:20"), calendar: DEFAULT_CALENDAR, machineEvents: cut });
    expect(labelled.order.currentStep).toBe("schirmer");
    const [waiting] = deriveOrders([], [], { now: dec("07:00"), calendar: DEFAULT_CALENDAR, machineEvents: cut });
    expect(waiting.order.currentStep).toBe("wait_kmw");
    expect(step(waiting, "wait_kmw")).toMatchObject({ source: "machine", durationSeconds: 40 * 60, startAt: iso(dec("06:20")), endAt: iso(dec("07:00")), isOpen: true });
  });

  it("an unscanned order cut before KMW data began is in no known step, not waiting for KMW", () => {
    // Cut on 25 Nov, before KMW_DATA_START: welded with no frame record.
    const nov = (hhmm: string) => at(hhmm, "2026-11-25");
    const events = [label(nov("06:00")), label(nov("06:20"))];
    const [d] = deriveOrders([], [], { now: at("12:00", "2026-12-17"), calendar: DEFAULT_CALENDAR, machineEvents: events });
    expect(d.order).toMatchObject({ status: "in_progress", currentStep: null });
    expect(step(d, "schirmer")).toMatchObject({ source: "machine", isOpen: false, endAt: iso(nov("06:20")) });
    // The wait still counts in lead, but has no end and is not open.
    expect(step(d, "wait_kmw")).toMatchObject({ source: "machine", isOpen: false, startAt: iso(nov("06:20")), endAt: null });
    expect(d.steps.some((s) => s.isOpen)).toBe(false);
    expect(leadSum(d, "durationSeconds")).toBe(d.order.elapsedSeconds);
    expect(leadSum(d, "durationWorkingSeconds")).toBe(d.order.elapsedWorkingSeconds);

    // Still at Schirmer: Schirmer, as before.
    const [cutting] = deriveOrders([], [], { now: nov("06:20"), calendar: DEFAULT_CALENDAR, machineEvents: events });
    expect(cutting.order.currentStep).toBe("schirmer");
    // A weld or buffer record after it: the machine step as before.
    const [welded] = deriveOrders([], [], { now: at("12:00", "2026-12-17"), calendar: DEFAULT_CALENDAR, machineEvents: [...events, weld(at("06:30", "2026-12-01"), at("06:40", "2026-12-01"))] });
    expect(welded.order.currentStep).toBe("buffer");
    // Scanned: the scan rules decide, and the wait before the scan closes.
    const [scanned] = deriveOrders(pass(nov("08:00"), nov("09:00"), { barcode: el(1), piece: 1 }), [], { now: at("12:00", "2026-12-17"), calendar: DEFAULT_CALENDAR, machineEvents: events });
    expect(scanned.order.currentStep).not.toBeNull();
    expect(step(scanned, "wait_kmw")).toMatchObject({ isOpen: false, endAt: iso(nov("08:00")) });
  });

  describe("Schirmer work is the time the order's own parts were cut", () => {
    const CAP = SCHIRMER_CUT_CAP_SECONDS * 1000;
    const S = 1000;
    const t0 = at("10:00");

    it("counts a part back to the previous label on the machine, at most the cap", () => {
      expect(SCHIRMER_CUT_CAP_SECONDS).toBe(300);
      // 90 seconds after the previous label: cut in those 90 seconds.
      expect(schirmerCutSpan({ at: t0, previousAt: t0 - 90 * S })).toEqual([t0 - 90 * S, t0]);
      // The first label of the machine: the cap.
      expect(schirmerCutSpan({ at: t0, previousAt: null })).toEqual([t0 - CAP, t0]);
      // A gap above the cap (the machine stood still, or the operator was away): the cap.
      expect(schirmerCutSpan({ at: t0, previousAt: t0 - 3 * 3600 * S })).toEqual([t0 - CAP, t0]);
      // Exactly the cap.
      expect(schirmerCutSpan({ at: t0, previousAt: t0 - CAP })).toEqual([t0 - CAP, t0]);
    });

    it("joins the cuts of parts labelled back to back, and keeps apart what another order split", () => {
      // Two parts of the order back to back, then another order's part, then a third.
      const cuts = schirmerCuts([
        { at: t0, previousAt: t0 - 60 * S },
        { at: t0 + 40 * S, previousAt: t0 },
        { at: t0 + 200 * S, previousAt: t0 + 120 * S },
      ]);
      expect(cuts).toEqual([
        [t0 - 60 * S, t0 + 40 * S],
        [t0 + 120 * S, t0 + 200 * S],
      ]);
      // Two labels in the same second: one cut, counted once.
      expect(schirmerCuts([{ at: t0, previousAt: t0 - 30 * S }, { at: t0, previousAt: t0 - 30 * S }])).toEqual([[t0 - 30 * S, t0]]);
      expect(schirmerCuts([])).toEqual([]);
    });

    it("finds the previous label among the events handed in, any order, unless it is given", () => {
      const other = label(t0 - 70 * S, 1, 58557);
      const test = { ...label(t0 + 30 * S, 1, 2), orderNo: null };
      const mine = [label(t0), label(t0 + 50 * S, 2)];
      const filled = withPreviousLabels([other, ...mine, test]);
      expect(filled.map((e) => e.previousAt)).toEqual([null, iso(t0 - 70 * S), iso(t0 + 30 * S), iso(t0)]);
      // Given, also as null: left alone.
      const given = [{ ...label(t0), previousAt: null }, { ...label(t0 + 50 * S, 2), previousAt: iso(t0 + 45 * S) }];
      expect(withPreviousLabels([other, ...given])).toEqual([{ ...other, previousAt: null }, ...given]);
      expect(orderMachine(given, t0 + 3600 * S)).toMatchObject({
        firstAt: t0 - CAP,
        schirmer: [t0 - CAP, t0 + 50 * S],
        schirmerCuts: [[t0 - CAP, t0], [t0 + 45 * S, t0 + 50 * S]],
      });
      // Only its own labels known: each is measured against the one before it.
      expect(orderMachine(mine, t0 + 3600 * S)?.schirmerCuts).toEqual([[t0 - CAP, t0 + 50 * S]]);
    });

    it("an order cut in three rounds between other orders and a long stop: minutes of work, the rest waiting (order 59070)", () => {
      // 14 December 2026, local time (winter time). One door, eight parts. The
      // labels of 59070 span 4 h 40 min, but the machine cut other orders in
      // between and stood still from 08:38 to 11:10.
      const dec = (hhmmss: string) => Date.parse(`2026-12-14T${hhmmss}+01:00`);
      const door = (hhmmss: string, piece = 1) => label(dec(hhmmss), piece, 59070);
      const others = (hhmmss: string, orderNo: number | null = 59071): OrderMachineEvent => ({ ...label(dec(hhmmss), 1, 59071), orderNo });
      const events = [
        others("08:01:20"),
        door("08:03:38"), // 138 s since the other order's label
        others("08:05:10"),
        others("08:20:00", 59072),
        others("08:38:00", 59072),
        // The machine stands still for two and a half hours.
        door("11:10:32"), // the cap: 300 s
        door("11:12:07"), // back to back: 95 s
        others("11:15:34", null),
        door("11:16:59"), // 85 s
        others("12:38:50"),
        door("12:40:32"), // 102 s
        door("12:40:39"), // 7 s
        others("12:41:30", 59072),
        door("12:42:56"), // 86 s
        door("12:43:53"), // 57 s
      ];
      const now = dec("13:00:00");
      const derived = deriveOrders([], [], { now, calendar: ALWAYS_OPEN, machineEvents: events });
      const d = derived.find((x) => x.order.orderNo === 59070) as DerivedOrder;
      const work = 138 + 300 + 95 + 85 + 102 + 7 + 86 + 57;
      expect(work).toBe(870); // 14.5 minutes
      const spanSeconds = (dec("12:43:53") - dec("08:01:20")) / 1000;
      expect(step(d, "schirmer")).toMatchObject({
        source: "machine",
        startAt: iso(dec("08:01:20")),
        endAt: iso(dec("12:43:53")),
        durationSeconds: spanSeconds,
        workSeconds: work,
        workWorkingSeconds: work,
        waitSeconds: spanSeconds - work,
      });
      expect(step(d, "wait_kmw")).toMatchObject({ startAt: iso(dec("12:43:53")), isOpen: true, workSeconds: 0 });
      expect(d.order).toMatchObject({
        startAt: iso(dec("08:01:20")),
        workSeconds: work,
        waitSeconds: d.order.elapsedSeconds - work,
      });
      expect(leadSum(d, "durationSeconds")).toBe(d.order.elapsedSeconds);
      expect(orderMachine(withPreviousLabels(events).filter((e) => e.orderNo === 59070), now)?.schirmerCuts).toEqual([
        [dec("08:01:20"), dec("08:03:38")],
        [dec("11:05:32"), dec("11:12:07")],
        [dec("11:15:34"), dec("11:16:59")],
        [dec("12:38:50"), dec("12:40:39")],
        [dec("12:41:30"), dec("12:43:53")],
      ]);
      // The other orders are unchanged by it: 59071's first label is the machine's first.
      const first = derived.find((x) => x.order.orderNo === 59071) as DerivedOrder;
      expect(first.order.startAt).toBe(iso(dec("08:01:20") - CAP));
    });
  });

  it("keeps a part still in the buffer open on the step (endAt null)", () => {
    const events = [weld(at("06:30"), at("06:40")), inBuffer(at("06:40"), at("07:00")), inBuffer(at("06:41"), null, 2)];
    const m = orderMachine(events, at("09:00"));
    expect(m?.buffer).toEqual({ start: at("06:40"), end: null });
    expect(m?.bufferRuns[1]).toEqual([at("06:41"), at("09:00")]);
  });
});

// ---------------------------------------------------------------------------
// §5 station days
// ---------------------------------------------------------------------------

function ev(over: Partial<MachineEventRow> & Pick<MachineEventRow, "sourceId" | "eventType" | "eventAt">): MachineEventRow {
  return {
    machine: "schirmer",
    stationNo: 901,
    endedAt: null,
    durationSeconds: null,
    orderNo: null,
    barcode: null,
    batchId: null,
    value: null,
    payload: null,
    ...over,
  };
}

describe("deriveMachineStationDay", () => {
  const ctx = { now: at("12:00"), calendar: DEFAULT_CALENDAR };

  it("Schirmer: parts labelled, running seconds per part, stopped periods in the shift as gaps", () => {
    const events = [
      ev({ sourceId: "ms:a", eventType: "running", eventAt: iso(at("06:00")), endedAt: iso(at("08:00")) }),
      ev({ sourceId: "ms:b", eventType: "stopped", eventAt: iso(at("08:00")), endedAt: iso(at("08:30")) }),
      // Open: runs to now.
      ev({ sourceId: "ms:c", eventType: "running", eventAt: iso(at("08:30")) }),
      ...[0, 1, 2, 3].map((i) => ev({ sourceId: `sp:${i}`, eventType: "part", eventAt: iso(at(`07:0${i}`)), barcode: el(i % 2), orderNo: ORDER })),
      // Yesterday's part does not count.
      ev({ sourceId: "sp:y", eventType: "part", eventAt: iso(at("07:00", "2026-10-20")) }),
    ];
    const row = deriveMachineStationDay(SCHIRMER, "2026-10-21", events, ctx);
    const running = 2 * 3600 + 3.5 * 3600;
    expect(row).toMatchObject({
      stationNo: 901,
      station: "Schirmer",
      stationKind: "machine",
      countThrough: 4,
      elementsThrough: 2,
      timePerPieceSeconds: running / 4,
      timePerPieceWorkingSeconds: running / 4,
      meanPieceSeconds: running / 4,
      busySeconds: running,
      busyInShiftSeconds: running,
      availableSeconds: 8 * 3600,
      observedSeconds: 6 * 3600,
      idleSeconds: 1800,
      longestGapSeconds: 1800,
      gaps: [{ startAt: iso(at("08:00")), endAt: iso(at("08:30")), seconds: 1800 }],
      firstScanAt: iso(at("06:00")),
      byElementType: [],
      isComplete: false,
    });
  });

  it("an open period ends where the next one starts", () => {
    const events = [
      ev({ sourceId: "ms:a", eventType: "running", eventAt: iso(at("06:00")) }),
      ev({ sourceId: "ms:b", eventType: "stopped", eventAt: iso(at("07:00")), endedAt: iso(at("07:30")) }),
    ];
    const row = deriveMachineStationDay(SCHIRMER, "2026-10-21", events, ctx);
    expect(row?.busySeconds).toBe(3600);
    expect(row?.countThrough).toBe(0);
    expect(row?.timePerPieceSeconds).toBeNull();
  });

  it("welder: frames that left the welder, median total_sec", () => {
    const frame = (k: string, left: string, total: number, barcode: string) =>
      ev({ machine: "kmw_welding", stationNo: 902, sourceId: `kf:${k}`, eventType: "run", eventAt: iso(at(left) - total * 1000), endedAt: iso(at(left)), value: total, barcode });
    const events = [
      frame("1", "07:00", 100, el(1)),
      frame("2", "07:10", 300, el(2)),
      frame("3", "07:20", 140, el(2)),
      // Still welding: not through.
      ev({ machine: "kmw_welding", stationNo: 902, sourceId: "kf:4", eventType: "run", eventAt: iso(at("07:30")) }),
      // Corner cleaning is not a frame through the welder.
      ev({ machine: "kmw_corner_cleaning", stationNo: 902, sourceId: "kc:1", eventType: "run", eventAt: iso(at("07:00")), endedAt: iso(at("07:05")), value: 300 }),
    ];
    const row = deriveMachineStationDay(WELDER, "2026-10-21", events, ctx);
    expect(row).toMatchObject({ countThrough: 3, elementsThrough: 2, timePerPieceSeconds: 140, meanPieceSeconds: 180, passSecondsTotal: 540, idleSeconds: 0, gaps: [] });
  });

  it("buffer: parts that left, median dwell from buffer_minutes, parts still in", () => {
    const part = (k: string, from: string, to: string | null, minutes: number | null) =>
      ev({ machine: "buffer", stationNo: 904, sourceId: `kp:${k}`, eventType: "run", eventAt: iso(at(from)), endedAt: to ? iso(at(to)) : null, value: minutes, barcode: el(Number(k)) });
    const events = [
      part("1", "06:00", "07:00", 60),
      part("2", "06:10", "08:10", null),
      part("3", "06:20", "06:50", 30),
      part("4", "09:00", null, null),
      ev({ machine: "buffer", stationNo: 904, sourceId: "kb:x", eventType: "fill_level", eventAt: iso(at("09:00")), value: 50 }),
    ];
    const row = deriveMachineStationDay(BUFFER, "2026-10-21", events, ctx);
    expect(row).toMatchObject({ stationKind: "buffer", countThrough: 3, openCount: 1, timePerPieceSeconds: 3600, meanPieceSeconds: (3600 + 7200 + 1800) / 3 });
  });

  it("is null when nothing of the station touches the day", () => {
    const other = [ev({ sourceId: "sp:1", eventType: "part", eventAt: iso(at("07:00")) })];
    expect(deriveMachineStationDay(SCHIRMER, "2026-10-22", other, ctx)).toBeNull();
    expect(deriveMachineStationDay(WELDER, "2026-10-21", other, ctx)).toBeNull();
  });

  it("is null for a day with no part through, no running time and no standstill, never Normal", () => {
    const quiet = [
      ev({ sourceId: "ch:x", eventType: "counter_hour", eventAt: iso(at("07:00")), endedAt: iso(at("08:00")), value: 0 }),
      // Stopped, but outside the shift: no gap.
      ev({ sourceId: "ms:a", eventType: "stopped", eventAt: iso(at("15:00", "2026-10-20")), endedAt: iso(at("05:00")) }),
    ];
    expect(deriveMachineStationDay(SCHIRMER, "2026-10-21", quiet, ctx)).toBeNull();
    // Stopped through the shift: a row, with the standstill.
    const stopped = [ev({ sourceId: "ms:b", eventType: "stopped", eventAt: iso(at("06:00")) })];
    expect(deriveMachineStationDay(SCHIRMER, "2026-10-21", stopped, ctx)).toMatchObject({
      countThrough: 0,
      busySeconds: 0,
      gaps: [{ startAt: iso(at("06:00")), endAt: iso(at("12:00")), seconds: 6 * 3600 }],
    });
  });

  it("counts a 25 hour day as 25 hours (the clock change in October)", () => {
    // 2026-10-25 is a Sunday: the clocks go back at 03:00.
    const events = [
      ev({ sourceId: "ms:a", eventType: "running", eventAt: iso(Date.parse("2026-10-24T22:00:00Z")), endedAt: iso(Date.parse("2026-10-26T00:00:00Z")) }),
      ev({ sourceId: "sp:1", eventType: "part", eventAt: iso(Date.parse("2026-10-25T12:00:00Z")) }),
    ];
    const row = deriveMachineStationDay(SCHIRMER, "2026-10-25", events, { now: Date.parse("2026-10-27T00:00:00Z"), calendar: ALWAYS_OPEN });
    expect(row).toMatchObject({ availableSeconds: 25 * 3600, busySeconds: 25 * 3600, busyInShiftSeconds: 25 * 3600, idleSeconds: 0, countThrough: 1, timePerPieceSeconds: 25 * 3600, isComplete: true });
    // And the spring day 23.
    const spring = [ev({ sourceId: "ms:b", eventType: "running", eventAt: iso(Date.parse("2026-03-28T20:00:00Z")), endedAt: iso(Date.parse("2026-03-30T00:00:00Z")) })];
    expect(deriveMachineStationDay(SCHIRMER, "2026-03-29", spring, { now: Date.parse("2026-04-01T00:00:00Z"), calendar: ALWAYS_OPEN })?.busySeconds).toBe(23 * 3600);
  });
});

describe("a second KMW station and machines derive cannot name", () => {
  const OLD_KMW_ID = "bdd5de36-15c9-4495-1e9e-08d85ecb8d6a";
  // The old OptiCloud machine "KMW", added with a lower station number than KMW Svejser.
  const OLD_KMW: MachineStation = { stationNo: 900, name: "KMW", kind: "machine", opticloudMachineId: OLD_KMW_ID };
  const ctx = { now: at("12:00"), calendar: DEFAULT_CALENDAR };
  const frame = (key: string, machineId: string | null) => ({
    frameKey: key, result: "OK", welded: true, elementBarcode: el(1), orderNo: ORDER, weldStart: at("06:30"), heatSec: null,
    pressSec: null, leftWelder: at("06:35"), waitSec: null, bufferInfeed: null, cleanerSec: null, totalSec: 300, note: null, machineId,
  });

  it("keeps KMW Svejser's frames on KMW Svejser, also a frame with no machine id", () => {
    const events = deriveMachineEvents(
      raw({
        kmwFrames: [frame("F1", WELDER_ID), frame("F2", null)],
        states: [{ machineId: OLD_KMW_ID, startAt: at("06:00"), endAt: null, state: "running" }],
      }),
      [OLD_KMW, ...STATIONS]
    );
    const byId = Object.fromEntries(events.map((e) => [e.sourceId, e]));
    expect(byId["kf:F1"].stationNo).toBe(902);
    expect(byId["kf:F2"].stationNo).toBe(902);
    expect(byId[`ms:${OLD_KMW_ID}:${iso(at("06:00"))}`]).toMatchObject({ machine: "kmw_welding", stationNo: 900 });
  });

  it("counts a machine with no list rows that day by its main counter, never by another station's frames", () => {
    const events = [
      ev({ machine: "kmw_welding", stationNo: 900, sourceId: "ms:old", eventType: "running", eventAt: iso(at("06:00")), endedAt: iso(at("10:00")) }),
      ev({ machine: "kmw_welding", stationNo: 900, sourceId: "ch:old:emne:6", eventType: "counter_hour", eventAt: iso(at("06:00")), endedAt: iso(at("07:00")), value: 30, payload: { counter: "Emne", rejected: 0 } }),
      ev({ machine: "kmw_welding", stationNo: 900, sourceId: "ch:old:emne:7", eventType: "counter_hour", eventAt: iso(at("07:00")), endedAt: iso(at("08:00")), value: 18, payload: { counter: "Emne", rejected: 0 } }),
      // KMW Svejser's frame: not the old machine's.
      ev({ machine: "kmw_welding", stationNo: 902, sourceId: "kf:F1", eventType: "run", eventAt: iso(at("06:30")), endedAt: iso(at("06:35")), value: 300 }),
    ];
    const row = deriveMachineStationDay(OLD_KMW, "2026-10-21", events, ctx);
    expect(row).toMatchObject({ stationNo: 900, countThrough: 48, elementsThrough: 0, busySeconds: 4 * 3600, timePerPieceSeconds: 300, passSecondsTotal: 4 * 3600 });
    expect(deriveMachineStationDay(WELDER, "2026-10-21", events, ctx)).toMatchObject({ countThrough: 1, timePerPieceSeconds: 300 });
  });

  it("gives no row to a machine derive cannot name", () => {
    const other: MachineStation = { stationNo: 905, name: "Fræser", kind: "machine", opticloudMachineId: "x" };
    const events = [
      ev({ stationNo: 905, sourceId: "ms:x", eventType: "running", eventAt: iso(at("06:00")) }),
      ev({ stationNo: 905, sourceId: "kf:x", eventType: "run", eventAt: iso(at("06:30")), endedAt: iso(at("06:35")), value: 300 }),
    ];
    expect(deriveMachineStationDay(other, "2026-10-21", events, ctx)).toBeNull();
  });
});
