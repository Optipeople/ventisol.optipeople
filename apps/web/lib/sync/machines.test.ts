import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "@/lib/db/testing";
import type { MachineChanges } from "@/lib/readmodel/machines";

const applyMachineChanges = vi.fn(async (changes: MachineChanges, now: number) => {
  void changes;
  void now;
  return { orders: 1, stationDays: 1 };
});
vi.mock("@/lib/readmodel/machines", () => ({
  applyMachineChanges: (changes: MachineChanges, now: number) => applyMachineChanges(changes, now),
}));

import type { MasterDataRow } from "@/lib/scans";
import { answerMachineApi, machineFixtureFiles, type MachineApiFile, type MachineListsFile } from "./fixture-machines";
import {
  localClock,
  localToInstant,
  localUnixToInstant,
  parseCounterHours,
  parseEventExport,
  parseRegisterStops,
  parseShiftTimeline,
  parseUnitInformation,
  unwrap,
} from "./machine-api";
import {
  KMW_BUFFER,
  KMW_FRAMES,
  KMW_PARTS,
  parseUsUtcTime,
  runMachineReconcile,
  runMachineSync,
  SCHIRMER_PARTS,
  toRawListRow,
} from "./machines";
import { resetServiceMemory } from "./opticloud-service";
import { JOBS, PRIVATE, getPrivate, readState } from "./state";
import { FakeOptiCloud, HOUR } from "./test-fakes";

const SCH = "ef5f0f3c-baa6-45ec-aa00-08d85ecb2d4c";
const WELD = "29ae359e-43bc-4ede-357d-08df4f7b5cd8";
const BUF = "14fb9a26-5ef7-4c73-12ad-08df4f8d3d27";

/** 12:00 Copenhagen on the fixtures' reference day. */
const FIX_NOW = Date.parse("2026-10-21T10:00:00Z");
const FIX_FROM = "2026-10-01";

const iso = (v: unknown) => new Date(v as string).toISOString();

// --- pure: times and parsing ---

describe("factory local time", () => {
  it("reads summer and winter wall clock times as Copenhagen", () => {
    expect(iso(localToInstant("2026-07-01T12:00:00"))).toBe("2026-07-01T10:00:00.000Z");
    expect(iso(localToInstant("2026-12-01T13:00:00"))).toBe("2026-12-01T12:00:00.000Z");
    expect(iso(localToInstant("2026-12-01 13:00:00.250"))).toBe("2026-12-01T12:00:00.250Z");
    expect(iso(localToInstant("2026-12-01T13:00"))).toBe("2026-12-01T12:00:00.000Z");
    expect(iso(localToInstant("2026-12-01"))).toBe("2026-11-30T23:00:00.000Z");
  });

  it("ignores a zero offset (local time mislabelled as UTC) and honours any other", () => {
    expect(iso(localToInstant("2026-12-01T13:00:00Z"))).toBe("2026-12-01T12:00:00.000Z");
    expect(iso(localToInstant("2026-12-01T13:00:00+00:00"))).toBe("2026-12-01T12:00:00.000Z");
    expect(iso(localToInstant("2026-12-01T13:00:00+01:00"))).toBe("2026-12-01T12:00:00.000Z");
    expect(iso(localToInstant("2026-07-01T13:00:00+02:00"))).toBe("2026-07-01T11:00:00.000Z");
  });

  it("handles the clock changes: the spring gap moves on, the autumn hour is winter time", () => {
    // 2026-03-29: 02:00 -> 03:00. 01:59 is still winter, 03:00 summer.
    expect(iso(localToInstant("2026-03-29T01:59:00"))).toBe("2026-03-29T00:59:00.000Z");
    expect(iso(localToInstant("2026-03-29T02:30:00"))).toBe("2026-03-29T01:30:00.000Z");
    expect(iso(localToInstant("2026-03-29T03:00:00"))).toBe("2026-03-29T01:00:00.000Z");
    // 2026-10-25: 03:00 -> 02:00. 01:59 summer, 02:30 read as the second (winter), 03:00 winter.
    expect(iso(localToInstant("2026-10-25T01:59:00"))).toBe("2026-10-24T23:59:00.000Z");
    expect(iso(localToInstant("2026-10-25T02:30:00"))).toBe("2026-10-25T01:30:00.000Z");
    expect(iso(localToInstant("2026-10-25T03:00:00"))).toBe("2026-10-25T02:00:00.000Z");
  });

  it("reads timeline unix seconds that hold local time as UTC", () => {
    const wall = Date.UTC(2026, 11, 1, 13, 0, 0) / 1000;
    expect(iso(localUnixToInstant(wall))).toBe("2026-12-01T12:00:00.000Z");
    expect(iso(localUnixToInstant(wall * 1000))).toBe("2026-12-01T12:00:00.000Z");
    expect(localUnixToInstant(null)).toBeNull();
  });

  it("writes windows as local clock text", () => {
    expect(localClock(Date.parse("2026-12-01T12:00:00Z"))).toBe("2026-12-01T13:00:00");
    expect(localClock(Date.parse("2026-07-01T22:30:00Z"))).toBe("2026-07-02T00:30:00");
  });

  it("rejects what is not a time", () => {
    expect(localToInstant("")).toBeNull();
    expect(localToInstant("soon")).toBeNull();
    expect(localToInstant(null)).toBeNull();
  });
});

describe("list rows", () => {
  it("reads the buffer's US-format UTC Time", () => {
    expect(parseUsUtcTime("12/1/2026 1:00:00 PM")).toBe("2026-12-01T13:00:00.000Z");
    expect(parseUsUtcTime("12/1/2026 12:05:00 AM")).toBe("2026-12-01T00:05:00.000Z");
    expect(parseUsUtcTime("12/1/2026 12:05:00 PM")).toBe("2026-12-01T12:05:00.000Z");
    expect(parseUsUtcTime("2026-12-01T13:00:00")).toBe("2026-12-01T13:00:00.000Z");
    expect(parseUsUtcTime("")).toBeNull();
  });

  it("maps camelCase keys and reads times without offset as UTC", () => {
    const row = toRawListRow(KMW_FRAMES, {
      id: "r1",
      createdDate: "2026-12-01T10:00:05Z",
      values: { frameKey: "k1", welded: "True", orderNo: "58590", heatSec: "31,5", weldStart: "2026-12-01T10:00:00", function: "Ramme" },
    });
    expect(row).toMatchObject({
      frame_key: "k1",
      welded: true,
      order_no: 58590,
      heat_sec: 31.5,
      weld_start: "2026-12-01T10:00:00.000Z",
      function: "Ramme",
      row_id: "r1",
      created_date: "2026-12-01T10:00:05.000Z",
      left_welder: null,
    });
    expect(toRawListRow(KMW_FRAMES, { id: "r2", values: { orderNo: 1 } })).toBeNull();
    expect(toRawListRow(KMW_BUFFER, { id: "b", values: { time: "12/1/2026 1:00:00 PM", percentOccupied: 12.5 } })).toMatchObject({
      slot_time: "2026-12-01T13:00:00.000Z",
      percent_occupied: 12.5,
    });
  });
});

describe("machine API answers", () => {
  it("unwraps the envelope and throws on its errors", () => {
    expect(unwrap({ data: [1], errors: [], meta: null })).toEqual([1]);
    expect(unwrap([1, 2])).toEqual([1, 2]);
    expect(() => unwrap({ data: null, errors: [{ message: "Nope" }] })).toThrow(/Nope/);
  });

  it("parses the event export of one machine only", () => {
    const rows = parseEventExport(
      [
        { machineId: SCH.toUpperCase(), events: [{ eventStart: "2026-12-01T07:00:00", eventEnd: "2026-12-01T08:00:00", eventCategory: "RunTime", eventId: "e1", shiftName: "Dag", durationInSeconds: 3600 }] },
        { machineId: WELD, events: [{ eventStart: "2026-12-01T07:00:00", eventEnd: null, eventCategory: "DownTime" }] },
      ],
      SCH
    );
    expect(rows).toEqual([
      { machine_id: SCH, start_at: "2026-12-01T06:00:00.000Z", end_at: "2026-12-01T07:00:00.000Z", state: "running", event_id: "e1", shift_name: "Dag", duration_seconds: 3600, source: "event_export" },
    ]);
  });

  it("parses the shift timeline", () => {
    const start = Date.UTC(2026, 11, 1, 6, 0) / 1000;
    expect(parseShiftTimeline({ items: [{ timeLineType: "DownTime", start, end: start + 600 }, { timeLineType: "Weird", start }] }, BUF)).toEqual([
      { machine_id: BUF, start_at: "2026-12-01T05:00:00.000Z", end_at: "2026-12-01T05:10:00.000Z", state: "stopped", event_id: null, shift_name: null, duration_seconds: 600, source: "timeline" },
    ]);
  });

  it("parses stops, counters and runs", () => {
    const stops = parseRegisterStops(
      { eventIndividualLogs: [{ wasteTimeEventId: "s1", wasteStart: "2026-12-01T09:10:00", wasteEnd: "2026-12-01T09:35:00", reason: null, isPlanned: false, durationInSecond: 1500, tags: ["a"] }], totalPage: 3 },
      SCH
    );
    expect(stops.totalPage).toBe(3);
    expect(stops.rows[0]).toMatchObject({ stop_id: "s1", start_at: "2026-12-01T08:10:00.000Z", end_at: "2026-12-01T08:35:00.000Z", reason: null, is_planned: false, duration_seconds: 1500, tags: ["a"] });

    // The autumn day: 02:00 twice. One row per instant.
    const hours = parseCounterHours(
      [
        { startTime: "2026-10-25T01:00:00", value: 3, added: 0, rejected: 1 },
        { startTime: "2026-10-25T02:00:00", value: 4, added: 0, rejected: 0 },
        { startTime: "2026-10-25T02:00:00", value: 5, added: 0, rejected: 0 },
        { startTime: "2026-10-25T03:00:00", value: 6, added: 0, rejected: 0 },
      ],
      SCH,
      "Snit"
    );
    expect(hours.map((h) => [h.hour_start, h.produced])).toEqual([
      ["2026-10-24T23:00:00.000Z", 3],
      ["2026-10-25T01:00:00.000Z", 5],
      ["2026-10-25T02:00:00.000Z", 6],
    ]);
    expect(hours[0]).toMatchObject({ counter: "snit", rejected: 1 });

    const runs = parseUnitInformation(
      [
        { partInformationId: "p1", shiftId: "s1", timeStart: "2026-12-01T07:00:00", timeEnd: "2026-12-01T08:00:00", isDefaultPartInfo: false, identifierNumber: "L1", partCounter: [{ friendlyName: "Snit", produced: 10, rejected: 1 }] },
        { partInformationId: "p0", shiftId: "s1", timeStart: "2026-12-01T06:00:00", timeEnd: "2026-12-01T07:00:00", isDefaultPartInfo: true, identifierNumber: "" },
      ],
      SCH
    );
    expect(runs).toEqual([
      { run_key: `${SCH}:p1:s1:2026-12-01T07:00:00`, machine_id: SCH, order_number: "L1", start_at: "2026-12-01T06:00:00.000Z", end_at: "2026-12-01T07:00:00.000Z", counters: [{ name: "Snit", produced: 10, rejected: 1 }] },
    ]);
  });
});

// --- with a database ---

let db: TestDb;
let cloud: FakeOptiCloud;
let files: { lists: MachineListsFile; api: MachineApiFile };

/** The fixture files served by a fake OptiCloud, as they are (no shifting). */
function fixtureCloud(): FakeOptiCloud {
  const fake = new FakeOptiCloud();
  fake.pageSize = 50;
  for (const name of ["VentisolSchirmerParts", "VentisolKmwFrames", "VentisolKmwParts", "VentisolKmwBuffer"] as const) {
    // Stored oldest first, as the gateways wrote them.
    fake.machineLists[name] = structuredClone(files.lists[name]).reverse();
  }
  const answer = (path: string) => answerMachineApi(structuredClone(files.api.machines), path, "2026-10-21");
  for (const path of [
    `/api/Machine/GetPartCounters/${SCH}`,
    `/api/Machine/GetPartCounters/${WELD}`,
    `/api/Machine/GetPartCounters/${BUF}`,
    "/api/DataExport/GetEventExport",
    "/api/RealtimeDashboard/GetShiftTimeline",
    "/api/Report/GetRegisterStops",
    "/api/Report/ExternalExportUnitCounterPerHour",
    "/api/Report/ExternalExportUnitInformation",
  ]) {
    fake.apiRoutes.set(path, (params) => answer(`${path}?${params}`));
  }
  return fake;
}

const count = (table: string) =>
  db.withService(async (q) => Number((await q.query<{ n: number }>(`select count(*) as n from ${table}`))[0].n));
const state = () => db.withService((q) => readState(q, JOBS.machines));
const pending = () => db.withService((q) => getPrivate<{ orderNos: number[]; localDays: string[] }>(q, PRIVATE.pendingMachines));

beforeAll(async () => {
  db = await createTestDb();
  files = await machineFixtureFiles();
});
/** The machine stations of 20261201100000_machine_data.sql (test databases start without them). */
const seedStations = () =>
  db.withService((q) =>
    q.query(
      `insert into config.stations (station_no, name, kind, opticloud_machine_id, sort_order, active) values
         (901, 'Schirmer', 'machine', $1, -30, true),
         (902, 'KMW Svejser', 'machine', $2, -20, true),
         (904, 'KMW Buffer', 'buffer', $3, -10, true)`,
      [SCH, WELD, BUF]
    )
  );

beforeEach(async () => {
  await db.reset();
  await seedStations();
  resetServiceMemory();
  applyMachineChanges.mockReset();
  applyMachineChanges.mockImplementation(async () => ({ orders: 1, stationDays: 1 }));
  cloud = fixtureCloud();
});
afterAll(() => db.close());

const sync = (now = FIX_NOW, extra: Partial<Parameters<typeof runMachineSync>[0]> = {}) =>
  runMachineSync({ now, access: cloud.access, backfillFrom: FIX_FROM, ...extra });

describe("runMachineSync", () => {
  it("copies the four lists and the machine API, and hands the orders and days over", async () => {
    const result = await sync();
    expect(result.status).toBe("ok");
    expect(await count("raw.schirmer_parts")).toBe(60);
    expect(await count("raw.kmw_frames")).toBe(15);
    expect(await count("raw.kmw_parts")).toBe(31);
    // Up to FIX_NOW the fill level rows are all stored (they end 10:00 local... 08:00Z).
    expect(await count("raw.kmw_buffer")).toBe(144);

    // Schirmer from the export, the KMW machines from the timeline (today only).
    const states = await db.withService((q) =>
      q.query<{ machine_id: string; source: string; n: number }>(
        "select machine_id, source, count(*)::int as n from raw.machine_states group by 1, 2 order by 1"
      )
    );
    expect(states).toEqual([
      { machine_id: BUF, source: "timeline", n: 1 },
      { machine_id: WELD, source: "timeline", n: 3 },
      { machine_id: SCH, source: "event_export", n: 6 },
    ].sort((a, b) => a.machine_id.localeCompare(b.machine_id)));
    const first = await db.withService((q) =>
      q.query<{ start_at: Date; end_at: Date | null }>(
        `select start_at, end_at from raw.machine_states where machine_id = $1 order by start_at limit 1`,
        [SCH]
      )
    );
    // 07:00 local in October (summer time) is 05:00 UTC.
    expect(first[0].start_at.toISOString()).toBe("2026-10-20T05:00:00.000Z");

    const stops = await db.withService((q) => q.query("select * from raw.machine_stops order by start_at"));
    expect(stops).toHaveLength(3);
    expect(stops[2]).toMatchObject({ machine_id: WELD, reason: "Elektrodeskift", is_planned: true, duration_seconds: 720, tags: ["kmw"] });

    // Runs without the hidden default order.
    const runs = await db.withService((q) => q.query<{ order_number: string }>("select order_number from raw.machine_runs order by start_at"));
    expect(runs.map((r) => r.order_number)).toEqual(["L2610-031", "L2610-032"]);

    // Counters: names from the machine, lower case, only hours begun by now.
    const counters = await db.withService((q) =>
      q.query<{ counter: string; produced: number; last: Date }>(
        "select counter, sum(produced)::int as produced, max(hour_start) as last from raw.machine_counter_hours group by 1 order by 1"
      )
    );
    expect(counters.map((c) => c.counter)).toEqual(["einzel", "element", "ind", "lot", "notarrived", "released", "snit", "ud", "welded", "welds"]);
    expect(counters.find((c) => c.counter === "snit")?.produced).toBe(60);
    expect(Math.max(...counters.map((c) => c.last.getTime()))).toBeLessThanOrEqual(FIX_NOW);

    expect(applyMachineChanges).toHaveBeenCalledTimes(1);
    const [changes, now] = applyMachineChanges.mock.calls[0];
    expect(now).toBe(FIX_NOW);
    expect(changes.orderNos).toEqual([2, 58588, 58589, 58590]);
    expect(changes.localDays).toEqual(["2026-10-20", "2026-10-21"]);
    expect(await pending()).toBeNull();

    const row = await state();
    expect(row?.lastSuccessAt?.getTime()).toBe(FIX_NOW);
    expect(row?.lastError).toBeNull();
    expect(row?.rowsTotal).toBe(60 + 15 + 31 + 144);
    expect(row?.detail).toMatchObject({ status: "ok", configured: true, applyError: null });
  });

  it("is idempotent: a second read of the same data changes nothing and hands nothing over", async () => {
    await sync();
    const again = await sync(FIX_NOW + 60_000, { force: true });
    expect(again.inserted).toBe(0);
    expect(again.changed).toBe(0);
    // The second run still refreshes today, with nothing handed over.
    expect(applyMachineChanges).toHaveBeenCalledTimes(2);
    expect(applyMachineChanges.mock.calls[1][0]).toEqual({ orderNos: [], localDays: [] });
  });

  it("updates a changed row and hands over its old and new order", async () => {
    await sync();
    const part = cloud.machineLists.VentisolKmwParts.find((r) => r.values.orderNo === 58590)!;
    part.values.orderNo = 58591;
    const again = await sync(FIX_NOW + 60_000, { deep: true });
    expect(again.changed).toBe(1);
    expect(applyMachineChanges.mock.calls[1][0].orderNos).toEqual([58590, 58591]);
  });

  it("reads the machine API at most every 5 minutes, the lists every run", async () => {
    // No backfill: it would go on every run until it is through.
    const noBackfill = { backfillFrom: "2026-10-20" };
    await sync(FIX_NOW, noBackfill);
    const calls = cloud.apiCalls.length;
    const pages = cloud.pageCalls.length;
    await sync(FIX_NOW + 60_000, noBackfill);
    expect(cloud.apiCalls.length).toBe(calls);
    expect(cloud.pageCalls.length).toBeGreaterThan(pages);
    await sync(FIX_NOW + 5 * 60_000, noBackfill);
    expect(cloud.apiCalls.length).toBeGreaterThan(calls);
  });

  it("asks whole local days: yesterday and today, counters to 23:00 of the same day", async () => {
    await sync();
    const exports = cloud.apiCallsTo("/api/DataExport/GetEventExport");
    expect(exports[0].get("from")).toBe("2026-10-20T00:00:00");
    expect(exports[0].get("to")).toBe("2026-10-22");
    const counter = cloud.apiCallsTo("/api/Report/ExternalExportUnitCounterPerHour").filter((p) => p.get("machineId") === SCH);
    expect(counter.map((p) => [p.get("unitCounterName"), p.get("from"), p.get("to")])).toEqual(
      expect.arrayContaining([
        ["snit", "2026-10-20T00:00:00", "2026-10-20T23:00:00"],
        ["snit", "2026-10-21T00:00:00", "2026-10-21T23:00:00"],
      ])
    );
    const stops = cloud.apiCallsTo("/api/Report/GetRegisterStops")[0];
    expect([stops.get("DateStart"), stops.get("DateEnd")]).toEqual(["2026-10-20T00:00:00", "2026-10-21T23:59:59"]);
  });

  it("files a list that does not exist as no_table, not as an error", async () => {
    delete cloud.machineLists.VentisolKmwBuffer;
    const result = await sync();
    expect(result.status).toBe("ok");
    expect(result.lists.VentisolKmwBuffer.status).toBe("no_table");
    expect(await count("raw.kmw_buffer")).toBe(0);
  });

  it("falls back to the counters of §1 when the machine does not list them", async () => {
    cloud.apiRoutes.delete(`/api/Machine/GetPartCounters/${SCH}`);
    await sync();
    const names = cloud.apiCallsTo("/api/Report/ExternalExportUnitCounterPerHour").filter((p) => p.get("machineId") === SCH).map((p) => p.get("unitCounterName"));
    expect(new Set(names)).toEqual(new Set(["snit", "lot"]));
  });

  it("uses no timeline outside today, and the export replaces timeline rows once it has them", async () => {
    await sync();
    expect(await db.withService(async (q) => (await q.query("select 1 from raw.machine_states where source = 'timeline' and machine_id = $1", [WELD])).length)).toBe(3);
    // The export catches up for the welder.
    const exportRoute = cloud.apiRoutes.get("/api/DataExport/GetEventExport")!;
    cloud.apiRoutes.set("/api/DataExport/GetEventExport", (params) =>
      params.get("machineId") === WELD
        ? [{ machineId: WELD, events: [{ eventStart: "2026-10-21T06:00:00", eventEnd: "2026-10-21T08:00:00", eventCategory: "RunTime", eventId: "w1" }] }]
        : exportRoute(params)
    );
    applyMachineChanges.mockClear();
    await sync(FIX_NOW + 5 * 60_000);
    const welder = await db.withService((q) => q.query<{ source: string }>("select source from raw.machine_states where machine_id = $1", [WELD]));
    expect(welder.map((r) => r.source)).toEqual(["event_export"]);
    expect(applyMachineChanges.mock.calls[0][0].localDays).toContain("2026-10-21");

    // A day later the window holds no today with a timeline: nothing from it.
    await db.reset();
    await seedStations();
    cloud = fixtureCloud();
    await sync(Date.parse("2026-10-23T10:00:00Z"));
    expect(cloud.apiCallsTo("/api/RealtimeDashboard/GetShiftTimeline").length).toBeGreaterThan(0);
    expect(await count("raw.machine_states")).toBe(0);
  });

  it("keeps the lists going when one machine fails, and files the error", async () => {
    cloud.apiRoutes.set("/api/Report/GetRegisterStops", (params) => {
      if (params.get("MachineId") === WELD) throw new Error("OptiCloud /api/Report/GetRegisterStops failed: 500.");
      return { data: { eventIndividualLogs: [], totalPage: 1 }, errors: [] };
    });
    const result = await sync();
    expect(result.status).toBe("error");
    expect(result.machines[WELD].status).toBe("error");
    expect(result.machines[SCH].status).toBe("ok");
    expect(await count("raw.schirmer_parts")).toBe(60);
    const row = await state();
    expect(row?.lastError).toMatch(/KMW Svejser.*500/);
    expect((row?.detail.machines as Record<string, { status: string }>)[WELD].status).toBe("error");
  });

  it("does not fail the sync when applyMachineChanges throws: the queue waits for the next run", async () => {
    applyMachineChanges.mockImplementation(async () => {
      throw new Error("applyMachineChanges: not implemented yet");
    });
    const result = await sync();
    expect(result.status).toBe("ok");
    expect(result.apply).toEqual({ status: "error", error: "applyMachineChanges: not implemented yet" });
    const row = await state();
    expect(row?.detail.applyError).toBe("applyMachineChanges: not implemented yet");
    expect(row?.lastError).toMatch(/Read model: applyMachineChanges/);
    expect(row?.lastSuccessAt?.getTime()).toBe(FIX_NOW);
    expect((await pending())?.value.orderNos).toEqual([2, 58588, 58589, 58590]);

    // The writer works again: the queued changes go, though nothing new came.
    applyMachineChanges.mockImplementation(async () => ({ orders: 3, stationDays: 2 }));
    const next = await sync(FIX_NOW + 60_000);
    expect(next.apply).toMatchObject({ status: "ok", orderNos: 4, localDays: 2 });
    expect(await pending()).toBeNull();
    expect((await state())?.lastError).toBeNull();
  });

  it("has no machine data from a source without the machine API", async () => {
    const plain = new FakeOptiCloud();
    plain.machineLists = cloud.machineLists;
    const source = {
      findTableId: plain.findTableId.bind(plain),
      loadRowsPage: plain.loadRowsPage.bind(plain),
      getBlob: plain.getBlob.bind(plain),
    };
    const result = await runMachineSync({ now: FIX_NOW, access: { status: "ok", source }, backfillFrom: FIX_FROM });
    expect(result.status).toBe("ok");
    expect(result.machines[SCH].status).toBe("not_supported");
    expect(await count("raw.schirmer_parts")).toBe(60);
  });

  it("reads only machines of config.stations (kind machine/buffer, active, with an id)", async () => {
    await db.withService((q) => q.query("update config.stations set active = false where station_no = 904"));
    await db.withService((q) => q.query("insert into config.stations (station_no, name, kind, opticloud_machine_id) values (905, 'Uden id', 'machine', '  ')"));
    const result = await sync();
    expect(Object.keys(result.machines).sort()).toEqual([SCH, WELD].sort());
  });

  it("files no access without touching anything", async () => {
    const result = await runMachineSync({ now: FIX_NOW, access: { status: "not_configured", missing: ["OPTICLOUD_SERVICE_USER"] } });
    expect(result.status).toBe("not_configured");
    expect((await state())?.detail).toMatchObject({ status: "not_configured", configured: false });
  });
});

describe("list paging", () => {
  /** n Schirmer parts an hour apart, the newest at `newest`, oldest first. */
  const parts = (n: number, newest: number, prefix = "p"): MasterDataRow[] =>
    Array.from({ length: n }, (_, i) => {
      const t = newest - (n - 1 - i) * HOUR;
      return { id: `${prefix}${i}`, values: { partId: `${prefix}${i}`, orderNo: 58600, labelTime: new Date(t).toISOString().slice(0, 19) } };
    });

  const NOW = Date.parse("2026-12-01T12:00:00Z");
  beforeEach(() => {
    cloud = new FakeOptiCloud();
    cloud.pageSize = 5;
  });

  it("reads newest first and stops at the first page with nothing new below the floor", async () => {
    cloud.machineLists.VentisolSchirmerParts = parts(30, NOW - HOUR);
    const first = await runMachineSync({ now: NOW, access: cloud.access, deep: false, backfillFrom: "2026-11-01" });
    expect(first.lists.VentisolSchirmerParts).toMatchObject({ inserted: 30, pagesRead: 6 });
    expect(cloud.listPagesRead("VentisolSchirmerParts")).toEqual([1, 2, 3, 4, 5, 6]);

    cloud.pageCalls = [];
    cloud.machineLists.VentisolSchirmerParts.push(...parts(1, NOW - 60_000, "new"));
    const second = await runMachineSync({ now: NOW + 60_000, access: cloud.access, deep: false, backfillFrom: "2026-11-01" });
    expect(second.lists.VentisolSchirmerParts).toMatchObject({ inserted: 1, changed: 0 });
    expect(cloud.listPagesRead("VentisolSchirmerParts")).toEqual([1, 2]);
    expect(cloud.pageCalls.every((c) => c.startsWith("VentisolSchirmerParts:") || c.startsWith("Ventisol"))).toBe(true);
  });

  it("asks the list sorted by its time column, newest first", async () => {
    cloud.machineLists.VentisolSchirmerParts = parts(3, NOW - HOUR);
    const spy = vi.spyOn(cloud, "loadRowsPage");
    await runMachineSync({ now: NOW, access: cloud.access, backfillFrom: "2026-11-01" });
    expect(spy.mock.calls.find((c) => c[0] === "table-VentisolSchirmerParts")?.[2]).toEqual({ orderBy: SCHIRMER_PARTS.orderBy, ascending: false });
    expect(SCHIRMER_PARTS.orderBy).toBe("LabelTime");
    expect(KMW_PARTS.orderBy).toBe("FirstSeen");
  });

  it("re-reads a KMW part that is not Gone on a deep run, however deep it lies", async () => {
    const rows: MasterDataRow[] = Array.from({ length: 20 }, (_, i) => ({
      id: `kp${i}`,
      values: { partKey: `kp${i}`, orderNo: 58600, status: i === 0 ? "Buffer" : "Gone", firstSeen: new Date(NOW - (40 - i) * HOUR).toISOString().slice(0, 19) },
    }));
    cloud.machineLists.VentisolKmwParts = rows;
    await runMachineSync({ now: NOW, access: cloud.access, deep: false, backfillFrom: "2026-11-01" });
    rows[0].values.status = "Station";
    rows[0].values.leftBuffer = new Date(NOW).toISOString().slice(0, 19);

    const shallow = await runMachineSync({ now: NOW + 60_000, access: cloud.access, deep: false, backfillFrom: "2026-11-01" });
    expect(shallow.lists.VentisolKmwParts.changed).toBe(0);
    const deep = await runMachineSync({ now: NOW + 120_000, access: cloud.access, deep: true, backfillFrom: "2026-11-01" });
    expect(deep.lists.VentisolKmwParts.changed).toBe(1);
    expect(deep.lists.VentisolKmwParts.pagesRead).toBe(4);
  });

  it("reads the buffer in stored order from the last page backwards (its Time sorts as text)", async () => {
    cloud.sortsAsText.add("Time");
    const spy = vi.spyOn(cloud, "loadRowsPage");
    const slots = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => {
        const t = new Date(from + i * 5 * 60_000);
        const h = t.getUTCHours();
        return {
          id: `b${from + i}`,
          values: { time: `${t.getUTCMonth() + 1}/${t.getUTCDate()}/${t.getUTCFullYear()} ${h % 12 || 12}:${String(t.getUTCMinutes()).padStart(2, "0")}:00 ${h >= 12 ? "PM" : "AM"}`, parts: i },
        };
      });
    // 08:00 to 13:55 UTC: as text "12/1/2026 9:..." sorts above "12/1/2026 12:...".
    cloud.machineLists.VentisolKmwBuffer = slots(Date.parse("2026-12-01T08:00:00Z"), 48);
    const first = await runMachineSync({ now: NOW + 3 * HOUR, access: cloud.access, backfillFrom: "2026-11-01" });
    expect(first.lists.VentisolKmwBuffer).toMatchObject({ inserted: 48, pagesRead: 10, backfillPage: null });
    expect(spy.mock.calls.filter((c) => c[0] === "table-VentisolKmwBuffer").every((c) => c[2] === undefined)).toBe(true);

    cloud.pageCalls = [];
    cloud.machineLists.VentisolKmwBuffer.push(...slots(Date.parse("2026-12-01T14:00:00Z"), 1));
    const second = await runMachineSync({ now: NOW + 3 * HOUR, access: cloud.access, backfillFrom: "2026-11-01" });
    expect(second.lists.VentisolKmwBuffer.inserted).toBe(1);
    // The last page (the new row), then two with nothing new.
    expect(cloud.listPagesRead("VentisolKmwBuffer")).toEqual([1, 10, 9]);
    expect(await count("raw.kmw_buffer")).toBe(49);
  });

  it("continues a first read cut short by the page limit on the next runs", async () => {
    cloud.machineLists.VentisolSchirmerParts = parts(60, NOW - HOUR);
    const first = await runMachineSync({ now: NOW, access: cloud.access, backfillFrom: "2026-11-01" });
    void first;
    // 60 rows, 5 a page, 20 pages a run: 12 pages, so one run does it. Make pages smaller.
    await db.reset();
    await seedStations();
    cloud.pageSize = 2;
    cloud.pageCalls = [];
    const cut = await runMachineSync({ now: NOW, access: cloud.access, backfillFrom: "2026-11-01" });
    expect(cut.lists.VentisolSchirmerParts.backfillPage).toBe(21);
    expect(await count("raw.schirmer_parts")).toBe(40);
    const rest = await runMachineSync({ now: NOW + 60_000, access: cloud.access, backfillFrom: "2026-11-01" });
    expect(rest.lists.VentisolSchirmerParts.backfillPage).toBeNull();
    expect(await count("raw.schirmer_parts")).toBe(60);
  });
});

describe("reconcile and backfill", () => {
  it("the reconcile reads the last 7 days of the machine API, whatever the throttle", async () => {
    await sync();
    const before = cloud.apiCalls.length;
    await runMachineReconcile({ now: FIX_NOW + 60_000, access: cloud.access, backfillFrom: FIX_FROM });
    expect(cloud.apiCalls.length).toBeGreaterThan(before);
    const exports = cloud.apiCallsTo("/api/DataExport/GetEventExport");
    expect(exports.map((p) => [p.get("from"), p.get("to")])).toContainEqual(["2026-10-15T00:00:00", "2026-10-22"]);
    expect((await state())?.detail.lastReconcileAt).toBe(new Date(FIX_NOW + 60_000).toISOString());
  });

  it("backfills the machine API from the first day, a few days per run, oldest first", async () => {
    await sync(FIX_NOW, { backfillFrom: "2026-10-12" });
    const mem = () => state().then((s) => (s?.detail.machines as Record<string, { backfillThrough?: string }>)[SCH]);
    expect((await mem()).backfillThrough).toBe("2026-10-14");
    await sync(FIX_NOW + 60_000, { backfillFrom: "2026-10-12" });
    expect((await mem()).backfillThrough).toBe("2026-10-17");
    await sync(FIX_NOW + 120_000, { backfillFrom: "2026-10-12" });
    // Up to the day before yesterday; yesterday and today are the ordinary window.
    expect((await mem()).backfillThrough).toBe("2026-10-19");
    const calls = cloud.apiCalls.length;
    await sync(FIX_NOW + 180_000, { backfillFrom: "2026-10-12" });
    expect(cloud.apiCalls.length).toBe(calls);
  });
});

describe("fixture mode", () => {
  it("lays the machine fixtures on the history's last days and orders, nothing after now", async () => {
    const { machineFixtureFor } = await import("./fixture-machines");
    const { loadFixtureHistory } = await import("@/lib/readmodel/fixture-history");
    const now = Date.parse("2026-12-01T09:00:00Z");
    const fx = await machineFixtureFor(now);
    const history = await loadFixtureHistory(now);
    const historyOrders = new Set(history.rows.map((r) => r.values.orderNo as number));
    const orders = new Set(fx.lists.VentisolKmwParts.map((r) => r.values.orderNo as number));
    expect(orders.has(2)).toBe(true);
    for (const o of orders) if (o !== 2) expect(historyOrders.has(o)).toBe(true);
    expect(fx.mapDay("2026-10-21")).toBe(history.lastDay);
    for (const row of fx.lists.VentisolSchirmerParts) {
      expect(Date.parse(`${row.values.labelTime}Z`)).toBeLessThanOrEqual(now);
      expect(String(row.values.barcode).startsWith(String(row.values.elementBarcode))).toBe(true);
    }
    // Elements are the history's own barcodes.
    const historyElements = new Set(history.rows.map((r) => r.values.barcode as string));
    const elements = fx.lists.VentisolKmwFrames.map((r) => r.values.elementBarcode as string);
    expect(elements.length).toBeGreaterThan(0);
    expect(elements.filter((e) => historyElements.has(e)).length).toBeGreaterThan(elements.length / 2);
    // The machine API answers on the mapped days.
    const day = fx.mapDay("2026-10-20");
    const exported = answerMachineApi(fx.api, `/api/DataExport/GetEventExport?machineId=${SCH}&from=${day}T00:00:00&to=${fx.mapDay("2026-10-21")}`, history.lastDay) as { events: unknown[] }[];
    expect(exported[0].events).toHaveLength(5);
  });
});
