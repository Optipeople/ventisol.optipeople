import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "@/lib/db/testing";
import type { MachineChanges } from "@/lib/readmodel/machines";

const applyMachineChanges = vi.fn(
  async (changes: MachineChanges, now: number, options?: { deadline?: number }): Promise<{
    orders: number;
    stationDays: number;
    remaining?: { orderNos: number[]; localDays: string[] };
  }> => {
    void changes;
    void now;
    void options;
    return { orders: 1, stationDays: 1 };
  }
);
vi.mock("@/lib/readmodel/machines", () => ({
  applyMachineChanges: (changes: MachineChanges, now: number, options?: { deadline?: number }) =>
    applyMachineChanges(changes, now, options),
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
  LIST_MAX_PAGES,
  type ListResult,
  MACHINE_FULL_MIN_MS,
  MACHINE_TODAY_MIN_MS,
  machineReadDue,
  machineReadOrder,
  parseUsUtcTime,
  runMachineReconcile,
  runMachineSync,
  SCHIRMER_PARTS,
  STORED_SEARCH_DAYS,
  STORED_SWEEP_PAGES_PER_RUN,
  storedSearchDays,
  toRawListRow,
  usDay,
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

    // The autumn day: 02:00 twice. The first is summer time (00:00Z), the second winter (01:00Z).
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
      ["2026-10-25T00:00:00.000Z", 4],
      ["2026-10-25T01:00:00.000Z", 5],
      ["2026-10-25T02:00:00.000Z", 6],
    ]);
    expect(hours[0]).toMatchObject({ counter: "snit", rejected: 1 });
    // 02:00 only once: it cannot be told apart, and is read as winter time.
    expect(parseCounterHours([{ startTime: "2026-10-25T02:00:00", value: 9 }], SCH, "snit").map((h) => h.hour_start)).toEqual([
      "2026-10-25T01:00:00.000Z",
    ]);
    // An ordinary day is untouched.
    expect(
      parseCounterHours([{ startTime: "2026-12-01T02:00:00", value: 1 }, { startTime: "2026-12-01T03:00:00", value: 2 }], SCH, "snit").map((h) => h.hour_start)
    ).toEqual(["2026-12-01T01:00:00.000Z", "2026-12-01T02:00:00.000Z"]);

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

  it("passes a deadline to the read model and keeps what it left for the next run", async () => {
    applyMachineChanges.mockImplementationOnce(async () => ({
      orders: 1,
      stationDays: 1,
      remaining: { orderNos: [58590], localDays: ["2026-10-21"] },
    }));
    await sync();
    expect(applyMachineChanges.mock.calls[0][2]?.deadline).toBeTypeOf("number");
    expect(await pending()).toMatchObject({ value: { orderNos: [58590], localDays: ["2026-10-21"] } });
    await sync(FIX_NOW + 60_000);
    expect(applyMachineChanges.mock.calls[1][0]).toMatchObject({ orderNos: [58590], localDays: ["2026-10-21"] });
    expect(await pending()).toBeNull();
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

  it("reads today every minute, today and yesterday every 5 minutes, the lists every run", async () => {
    // No backfill: it would go on every run until it is through.
    const noBackfill = { backfillFrom: "2026-10-20" };
    const first = await sync(FIX_NOW, noBackfill);
    expect(first.machines[SCH].read).toBe("full");
    const pages = cloud.pageCalls.length;

    // A minute on: a today read (no runs, counters of today only).
    cloud.apiCalls = [];
    const light = await sync(FIX_NOW + 60_000, noBackfill);
    expect(light.machines[SCH]).toMatchObject({ status: "ok", read: "today" });
    expect(cloud.pageCalls.length).toBeGreaterThan(pages);
    expect(cloud.apiCallsTo("/api/Report/ExternalExportUnitInformation")).toHaveLength(0);
    const counters = cloud.apiCallsTo("/api/Report/ExternalExportUnitCounterPerHour").map((p) => p.get("from"));
    expect(counters.length).toBeGreaterThan(0);
    expect(new Set(counters)).toEqual(new Set(["2026-10-21T00:00:00"]));
    expect(cloud.apiCallsTo("/api/DataExport/GetEventExport").find((p) => p.get("machineId") === SCH)?.get("from")).toBe("2026-10-21T00:00:00");

    // Twenty seconds later (a page asked for a sync): nothing from the machine API.
    cloud.apiCalls = [];
    await sync(FIX_NOW + 80_000, noBackfill);
    expect(cloud.apiCalls).toHaveLength(0);

    // Five minutes after the full read: a full read again.
    const full = await sync(FIX_NOW + 5 * 60_000, noBackfill);
    expect(full.machines[SCH].read).toBe("full");
    expect(cloud.apiCallsTo("/api/Report/ExternalExportUnitInformation").length).toBeGreaterThan(0);
  });

  it("decides the read by the clock and the time left", () => {
    const now = FIX_NOW;
    const at = (ms: number) => new Date(now - ms).toISOString();
    expect(machineReadDue({}, now, 20_000)).toBe("full");
    expect(machineReadDue({ fetchedAt: at(60_000) }, now, 20_000)).toBe("today");
    expect(machineReadDue({ fetchedAt: at(2 * 60_000), todayAt: at(30_000) }, now, 20_000)).toBeNull();
    expect(machineReadDue({ fetchedAt: at(30_000) }, now, 20_000, true)).toBe("full");
    // Five minutes old: a full read, or a today read when the time left is short.
    expect(machineReadDue({ fetchedAt: at(5 * 60_000), todayAt: at(60_000) }, now, MACHINE_FULL_MIN_MS)).toBe("full");
    expect(machineReadDue({ fetchedAt: at(5 * 60_000), todayAt: at(60_000) }, now, MACHINE_FULL_MIN_MS - 1)).toBe("today");
    // Too little for either: skipped, read next run.
    expect(machineReadDue({ fetchedAt: at(5 * 60_000) }, now, MACHINE_TODAY_MIN_MS - 1)).toBeNull();
  });

  it("reads the most overdue machine first, so a short budget moves round the machines", () => {
    const now = FIX_NOW;
    const at = (ms: number) => new Date(now - ms).toISOString();
    const st = (machineId: string) => ({ machineId });
    const stations = ["a", "b", "c", "d", "e"].map(st);
    const order = (memory: Parameters<typeof machineReadOrder>[1]) => machineReadOrder(stations, memory, now).map((s) => s.machineId);
    // Full read due first (never read, then the oldest full read), then the
    // rest by their oldest read of today.
    expect(
      order({
        a: { fetchedAt: at(60_000), todayAt: at(10_000) },
        b: { fetchedAt: at(2 * 60_000), todayAt: at(70_000) },
        c: { fetchedAt: at(6 * 60_000), todayAt: at(10_000) },
        e: { fetchedAt: at(9 * 60_000), todayAt: at(60_000) },
      })
    ).toEqual(["d", "e", "c", "b", "a"]);
    // Ties keep the given order.
    expect(order({})).toEqual(["a", "b", "c", "d", "e"]);
    // A full read cut to a today read keeps its old fetchedAt: first again next run.
    expect(order({ a: { fetchedAt: at(30_000) }, e: { fetchedAt: at(6 * 60_000), todayAt: at(1_000) } })[0]).toBe("b");
    expect(
      order({
        a: { fetchedAt: at(30_000) },
        b: { fetchedAt: at(30_000) },
        c: { fetchedAt: at(30_000) },
        d: { fetchedAt: at(30_000) },
        e: { fetchedAt: at(6 * 60_000), todayAt: at(1_000) },
      })[0]
    ).toBe("e");
  });

  it("over many short runs gives every machine its full read", () => {
    const stations = ["a", "b", "c", "d", "e", "f"].map((machineId) => ({ machineId }));
    const memory: Record<string, { fetchedAt?: string; todayAt?: string }> = {};
    const fullAt: Record<string, number[]> = {};
    // Each one-minute run has time for one full read and two today reads.
    for (let run = 0; run < 30; run++) {
      const now = FIX_NOW + run * 60_000;
      let left = MACHINE_FULL_MIN_MS + 2 * MACHINE_TODAY_MIN_MS;
      for (const { machineId } of machineReadOrder(stations, memory, now)) {
        const mem = (memory[machineId] ??= {});
        const read = machineReadDue(mem, now, left);
        if (read == null) continue;
        left -= read === "full" ? MACHINE_FULL_MIN_MS : MACHINE_TODAY_MIN_MS;
        if (read === "full") {
          mem.fetchedAt = new Date(now).toISOString();
          (fullAt[machineId] ??= []).push(run);
        }
        mem.todayAt = new Date(now).toISOString();
      }
    }
    for (const { machineId } of stations) {
      const runs = fullAt[machineId] ?? [];
      expect(runs.length).toBeGreaterThanOrEqual(4);
      // No machine waits more than six runs between its full reads.
      for (let i = 1; i < runs.length; i++) expect(runs[i] - runs[i - 1]).toBeLessThanOrEqual(6);
    }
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

/** The buffer's Time as the gateway writes it: "12/1/2026 1:00:00 PM" (UTC). */
const usTime = (ms: number) => {
  const t = new Date(ms);
  const h = t.getUTCHours();
  return `${t.getUTCMonth() + 1}/${t.getUTCDate()}/${t.getUTCFullYear()} ${h % 12 || 12}:${String(t.getUTCMinutes()).padStart(2, "0")}:00 ${h >= 12 ? "PM" : "AM"}`;
};

/** n buffer rows 5 minutes apart from `from`. */
const slots = (from: number, n: number): MasterDataRow[] =>
  Array.from({ length: n }, (_, i) => ({ id: `b${from + i * 300_000}`, values: { time: usTime(from + i * 300_000), parts: i } }));

/** Buffer rows from `from` up to and including `to`. */
const slotsBetween = (from: string, to: string) => slots(Date.parse(from), (Date.parse(to) - Date.parse(from)) / 300_000 + 1);

/** How the fake compares the buffer's Time texts: ordinal by default, culture-aware on request. */
const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
let bufferCompare = ordinal;

/**
 * As OptiCloud does: the buffer list, asked for without a sort, comes sorted
 * by its Time as text ("12/1/…" < "12/10/…" < "12/2/…", "1/1/2027" first).
 */
function serveBufferAsText(fake: FakeOptiCloud): void {
  bufferCompare = ordinal;
  const load = fake.loadRowsPage.bind(fake);
  fake.loadRowsPage = async (tableId, page, query = {}) => {
    if (tableId === "table-VentisolKmwBuffer" && !query.orderBy) {
      const text = (r: MasterDataRow) => String(r.values.time);
      fake.machineLists.VentisolKmwBuffer.sort((a, b) => bufferCompare(text(a), text(b)));
    }
    return load(tableId, page, query);
  };
}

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

  it("reads the buffer unsorted: every page on the first run, then page 1, the pages of today and yesterday and the last; the sweep hourly", async () => {
    cloud.sortsAsText.add("Time");
    const spy = vi.spyOn(cloud, "loadRowsPage");
    // 08:00 to 11:55 UTC, stored oldest first (this fake serves an unsorted list as stored).
    cloud.machineLists.VentisolKmwBuffer = slots(Date.parse("2026-12-01T08:00:00Z"), 48);
    const first = await runMachineSync({ now: NOW, access: cloud.access, backfillFrom: "2026-11-01" });
    expect(first.lists.VentisolKmwBuffer).toMatchObject({ inserted: 48, pagesRead: 10, backfillPage: null, sweepPage: null, sweptAt: new Date(NOW).toISOString() });
    expect(first.lists.VentisolKmwBuffer.dayPages).toMatchObject({ "12/1/2026": 1 });
    expect(spy.mock.calls.filter((c) => c[0] === "table-VentisolKmwBuffer").every((c) => c[2] === undefined)).toBe(true);

    cloud.pageCalls = [];
    cloud.machineLists.VentisolKmwBuffer.push(...slots(Date.parse("2026-12-01T12:00:00Z"), 1));
    const second = await runMachineSync({ now: NOW + 60_000, access: cloud.access, backfillFrom: "2026-11-01" });
    expect(second.lists.VentisolKmwBuffer.inserted).toBe(1);
    // Page 1, today's pages from where it was found (1, and on while page after page holds it), the last page; no sweep.
    expect(cloud.listPagesRead("VentisolKmwBuffer")).toEqual([1, 2, 3, 4, 5, 6, 7, 10]);
    expect(await count("raw.kmw_buffer")).toBe(49);

    // An hour after the last sweep, the next one: the pages this run has not read yet (a few a run at most).
    cloud.pageCalls = [];
    const swept = await runMachineSync({ now: NOW + 60 * 60_000, access: cloud.access, backfillFrom: "2026-11-01" });
    expect(cloud.listPagesRead("VentisolKmwBuffer")).toEqual([1, 2, 3, 4, 5, 6, 7, 10, 8, 9]);
    expect(swept.lists.VentisolKmwBuffer).toMatchObject({ sweepPage: null, sweptAt: new Date(NOW + 60 * 60_000).toISOString() });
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

describe("buffer list served sorted by its Time as text", () => {
  const BUFFER = "VentisolKmwBuffer";
  const runAt = (now: number, extra: Partial<Parameters<typeof runMachineSync>[0]> = {}) =>
    runMachineSync({ now, access: cloud.access, backfillFrom: "2026-11-25", ...extra });
  const newest = async () =>
    (await db.withService((q) => q.query<{ t: Date }>("select max(slot_time) as t from raw.kmw_buffer")))[0].t.toISOString();
  const bufferMemory = async () => ((await state())?.detail.lists as Record<string, ListResult>)[BUFFER];
  /** Sets the buffer's memory in app.sync_state, as a run of older code left it. */
  const setMemory = (memory: Record<string, unknown>, lastDeepAt: number) =>
    db.withService((q) =>
      q.query(
        `update app.sync_state
            set detail = jsonb_set(jsonb_set(detail, '{lists,VentisolKmwBuffer}', $1::jsonb), '{lastDeepAt}', to_jsonb($2::text))
          where name = $3`,
        [JSON.stringify(memory), new Date(lastDeepAt).toISOString(), JOBS.machines]
      )
    );

  beforeEach(async () => {
    await db.withService((q) => q.query("update config.stations set active = false"));
    cloud = new FakeOptiCloud();
    serveBufferAsText(cloud);
  });

  it("sorts the date parts alike ordinally and by culture, and looks for today, yesterday and back to the newest row", () => {
    const days = ["1/1/2027", "12/1/2026", "12/10/2026", "12/11/2026", "12/2/2026", "12/31/2026", "12/9/2026", "2/1/2027"];
    expect([...days].sort()).toEqual(days);
    expect([...days].sort((a, b) => a.localeCompare(b))).toEqual(days);
    expect(usDay(Date.parse("2027-01-01T00:00:00Z"))).toBe("1/1/2027");
    const now = Date.parse("2026-12-11T09:01:00Z");
    expect(storedSearchDays(now, null)).toEqual(["12/11/2026", "12/10/2026"]);
    expect(storedSearchDays(now, Date.parse("2026-12-09T23:55:00Z"))).toEqual(["12/11/2026", "12/10/2026", "12/9/2026"]);
    // A row from the future counts as today; a long gap is left to the sweep.
    expect(storedSearchDays(now, Date.parse("2026-12-25T00:00:00Z"))).toEqual(["12/11/2026", "12/10/2026"]);
    expect(storedSearchDays(now, Date.parse("2026-11-01T00:00:00Z"))).toHaveLength(STORED_SEARCH_DAYS);
    expect(storedSearchDays(Date.parse("2027-01-01T00:01:00Z"), null)).toEqual(["1/1/2027", "12/31/2026"]);
  });

  it("recovers every row after 9 Dec 23:55 on the first run after the fix, though no deep read is due", async () => {
    cloud.pageSize = 200;
    cloud.machineLists[BUFFER] = slotsBetween("2026-12-01T00:00:00Z", "2026-12-09T23:55:00Z");
    await runAt(Date.parse("2026-12-10T00:00:00Z"));
    expect(await count("raw.kmw_buffer")).toBe(9 * 288);

    // Production's state: what the old code kept, and a deep read a minute ago.
    const now = Date.parse("2026-12-11T09:01:00Z");
    await setMemory({ status: "ok", pagesRead: 2, rowsRead: 400, inserted: 0, changed: 0, backfillPage: null }, now - 60_000);
    cloud.machineLists[BUFFER].push(...slotsBetween("2026-12-10T00:00:00Z", "2026-12-11T09:00:00Z"));
    const r = await runAt(now);
    // As text, the new days sort in after "12/1/…": the last pages still end with 9 December.
    expect(String(cloud.machineLists[BUFFER].at(-1)!.values.time)).toMatch(/^12\/9\/2026 /);
    expect(r.lists[BUFFER]).toMatchObject({ status: "ok", inserted: 24 * 12 + 9 * 12 + 1, sweepPage: null, sweptAt: new Date(now).toISOString() });
    expect(await count("raw.kmw_buffer")).toBe(10 * 288 + 9 * 12 + 1);
    expect(await newest()).toBe("2026-12-11T09:00:00.000Z");
  });

  it("recovers every row after 9 Dec 23:55 by the day search alone, when the list is longer than a run's page limit and no sweep is due", async () => {
    cloud.pageSize = 100;
    cloud.machineLists[BUFFER] = slotsBetween("2026-12-01T00:00:00Z", "2026-12-09T23:55:00Z");
    for (let t = Date.parse("2026-12-10T00:00:00Z"); (await count("raw.kmw_buffer")) < 9 * 288; t += 60_000) await runAt(t);

    const now = Date.parse("2026-12-11T09:01:00Z");
    // A sweep got through a minute ago, and remembered no day pages.
    await setMemory({ status: "ok", pagesRead: 1, rowsRead: 50, inserted: 0, changed: 0, sweepPage: null, sweptAt: new Date(now - 60_000).toISOString() }, now - 60_000);
    cloud.machineLists[BUFFER].push(...slotsBetween("2026-12-10T00:00:00Z", "2026-12-11T09:00:00Z"));
    expect(Math.ceil(cloud.machineLists[BUFFER].length / 100)).toBeGreaterThan(LIST_MAX_PAGES);
    cloud.pageCalls = [];
    const r = await runAt(now);
    expect(r.lists[BUFFER]).toMatchObject({ status: "ok", inserted: 24 * 12 + 9 * 12 + 1, sweepPage: null });
    expect(r.lists[BUFFER].pagesRead).toBeLessThan(LIST_MAX_PAGES);
    expect(await count("raw.kmw_buffer")).toBe(10 * 288 + 9 * 12 + 1);
  });

  for (const order of ["ordinal", "culture"] as const) {
    it(`finds the rows of 10 December, which sort in right after 1 December, every run (served in ${order} order)`, async () => {
      if (order === "culture") bufferCompare = (a, b) => a.localeCompare(b);
      cloud.pageSize = 200;
      cloud.machineLists[BUFFER] = slotsBetween("2026-12-01T00:00:00Z", "2026-12-09T23:55:00Z");
      const t0 = Date.parse("2026-12-10T00:00:00Z");
      const first = await runAt(t0);
      expect(first.lists[BUFFER]).toMatchObject({ inserted: 9 * 288, sweepPage: null });

      cloud.machineLists[BUFFER].push(...slotsBetween("2026-12-10T00:00:00Z", "2026-12-10T00:30:00Z"));
      cloud.pageCalls = [];
      const next = await runAt(t0 + 60_000);
      // No sweep: page 1, where 10 December goes (page 2), the 9 December pages and the last.
      expect(next.lists[BUFFER].inserted).toBe(7);
      expect(cloud.listPagesRead(BUFFER)).toContain(2);
      expect(next.lists[BUFFER].pagesRead).toBeLessThanOrEqual(6);
      expect(next.lists[BUFFER].dayPages).toMatchObject({ "12/10/2026": 2 });
      expect(await newest()).toBe("2026-12-10T00:30:00.000Z");

      for (let i = 1; i <= 3; i++) {
        cloud.machineLists[BUFFER].push(...slots(Date.parse("2026-12-10T00:30:00Z") + i * 300_000, 1));
        const r = await runAt(t0 + (1 + i) * 60_000);
        expect(r.lists[BUFFER].inserted).toBe(1);
      }
      expect(await newest()).toBe("2026-12-10T00:45:00.000Z");
    });
  }

  it("finds the rows of 1 January, which sort in before December on page 1, and a late row of 31 December", async () => {
    cloud.pageSize = 50;
    cloud.machineLists[BUFFER] = slotsBetween("2026-12-30T00:00:00Z", "2026-12-31T23:50:00Z");
    const t0 = Date.parse("2027-01-01T00:00:00Z");
    await runAt(t0);
    expect(await count("raw.kmw_buffer")).toBe(2 * 288 - 1);

    cloud.machineLists[BUFFER].push(...slotsBetween("2026-12-31T23:55:00Z", "2027-01-01T00:20:00Z"));
    cloud.pageCalls = [];
    const r = await runAt(t0 + 60_000);
    expect(String(cloud.machineLists[BUFFER][0].values.time)).toBe("1/1/2027 12:00:00 AM");
    expect(cloud.listPagesRead(BUFFER)[0]).toBe(1);
    expect(r.lists[BUFFER]).toMatchObject({ inserted: 6, sweepPage: null });
    expect(r.lists[BUFFER].dayPages).toMatchObject({ "1/1/2027": 1 });
    expect(await newest()).toBe("2027-01-01T00:20:00.000Z");

    cloud.machineLists[BUFFER].push(...slots(Date.parse("2027-01-01T00:25:00Z"), 1));
    expect((await runAt(t0 + 2 * 60_000)).lists[BUFFER].inserted).toBe(1);
    expect(await count("raw.kmw_buffer")).toBe(2 * 288 + 6);
  });

  it("finds a new day's rows every run within a few pages when the list is longer than a run's page limit, sweeping only a few pages a run", async () => {
    cloud.pageSize = 100;
    cloud.machineLists[BUFFER] = slotsBetween("2026-12-01T00:00:00Z", "2026-12-09T23:55:00Z");
    const total = () => Math.ceil(cloud.machineLists[BUFFER].length / 100);
    expect(total()).toBeGreaterThan(LIST_MAX_PAGES);
    // The first sweep takes a run's page limit a run, and goes on next run.
    let t = Date.parse("2026-12-10T00:00:00Z");
    const firstRun = await runAt(t);
    expect(firstRun.lists[BUFFER]).toMatchObject({ pagesRead: LIST_MAX_PAGES, sweptAt: null });
    expect(firstRun.lists[BUFFER].sweepPage).toBeGreaterThan(1);
    for (let i = 0; i < 5 && (await bufferMemory()).sweptAt == null; i++) await runAt((t += 60_000));
    expect(await count("raw.kmw_buffer")).toBe(9 * 288);
    const sweptAt = Date.parse((await bufferMemory()).sweptAt!);

    // An hour on, through the next sweep: a new row each minute, each found in the run after.
    let slot = Date.parse("2026-12-10T00:00:00Z");
    t = sweptAt + 60 * 60_000 - 5 * 60_000;
    const sweepPages: (number | null | undefined)[] = [];
    for (let i = 0; i < 12; i++) {
      cloud.machineLists[BUFFER].push(...slots(slot, 1));
      slot += 300_000;
      cloud.pageCalls = [];
      const r = await runAt((t += 60_000));
      expect(r.lists[BUFFER]).toMatchObject({ status: "ok", inserted: 1 });
      // Page 1, a page or two of 10 December, the 9 December pages, the last; plus a few sweep pages.
      expect(r.lists[BUFFER].pagesRead).toBeLessThanOrEqual(9 + STORED_SWEEP_PAGES_PER_RUN);
      expect(cloud.listPagesRead(BUFFER)).toContain(r.lists[BUFFER].dayPages!["12/10/2026"]);
      sweepPages.push(r.lists[BUFFER].sweepPage);
    }
    // The sweep started and went on, a few pages a run, without holding the day search back.
    expect(sweepPages.slice(0, 4)).toEqual([null, null, null, null]);
    const going = sweepPages.slice(4, -1) as number[];
    expect(going.length).toBeGreaterThan(3);
    expect(going.every((p, i) => p > 1 && (i === 0 || p > going[i - 1]))).toBe(true);
    // ...and got through.
    expect(sweepPages.at(-1)).toBeNull();
    expect(Date.parse((await bufferMemory()).sweptAt!)).toBe(t);
    expect(await count("raw.kmw_buffer")).toBe(9 * 288 + 12);
  });

  it("is not pinned by a row from the future: the days to look for come from our clock", async () => {
    cloud.pageSize = 100;
    cloud.machineLists[BUFFER] = slotsBetween("2026-12-01T00:00:00Z", "2026-12-09T23:55:00Z");
    // A gateway with its clock two weeks fast wrote one row.
    cloud.machineLists[BUFFER].push(...slots(Date.parse("2026-12-25T10:00:00Z"), 1));
    let t = Date.parse("2026-12-10T00:00:00Z");
    while ((await count("raw.kmw_buffer")) < 9 * 288 + 1) await runAt((t += 60_000));
    expect(await newest()).toBe("2026-12-25T10:00:00.000Z");
    for (let i = 0; i < 3; i++) {
      cloud.machineLists[BUFFER].push(...slots(Date.parse("2026-12-10T00:00:00Z") + i * 300_000, 1));
      const r = await runAt((t += 60_000));
      expect(r.lists[BUFFER].inserted).toBe(1);
      expect(Object.keys(r.lists[BUFFER].dayPages ?? {})).toEqual(["12/10/2026", "12/9/2026"]);
    }
    expect(await count("raw.kmw_buffer")).toBe(9 * 288 + 1 + 3);
  });

  it("retries a failing page on the next runs, skips it after a few tries, and still reads the pages after it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    cloud.pageSize = 5;
    cloud.machineLists[BUFFER] = slots(Date.parse("2026-12-01T00:00:00Z"), 60);
    const BAD = 9;
    const load = cloud.loadRowsPage.bind(cloud);
    cloud.loadRowsPage = async (tableId, page, query) => {
      if (tableId === `table-${BUFFER}` && page === BAD) throw new Error("page 9 is broken");
      return load(tableId, page, query);
    };
    const t0 = Date.parse("2026-12-01T12:00:00Z");
    const first = await runAt(t0);
    expect(first.lists[BUFFER]).toMatchObject({ status: "ok", sweepPage: BAD, sweptAt: null, failedPages: { [BAD]: 1 } });
    expect(first.lists[BUFFER].warning).toMatch(/page 9 failed \(try 1 of 3\)/);
    // The pages after it in the same batch are stored.
    expect(await count("raw.kmw_buffer")).toBeGreaterThan(8 * 5);
    expect(await bufferMemory()).toMatchObject({ sweepPage: BAD, failedPages: { [BAD]: 1 } });

    const second = await runAt(t0 + 60_000);
    expect(second.lists[BUFFER]).toMatchObject({ sweepPage: BAD, failedPages: { [BAD]: 2 } });

    const third = await runAt(t0 + 2 * 60_000);
    expect(third.lists[BUFFER]).toMatchObject({ status: "ok", sweepPage: null, sweptAt: new Date(t0 + 2 * 60_000).toISOString(), failedPages: null });
    expect(third.lists[BUFFER].warning).toMatch(/page 9 failed 3 times in a row and is skipped/);
    expect(await count("raw.kmw_buffer")).toBe(60 - 5);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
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
    // Through: the next run only reads today.
    cloud.apiCalls = [];
    await sync(FIX_NOW + 180_000, { backfillFrom: "2026-10-12" });
    const counterDays = cloud.apiCallsTo("/api/Report/ExternalExportUnitCounterPerHour").map((p) => p.get("from"));
    expect(new Set(counterDays)).toEqual(new Set(["2026-10-21T00:00:00"]));
    expect((await mem()).backfillThrough).toBe("2026-10-19");
  });
});

describe("machine API windows, failures and removals", () => {
  // 11:00 Copenhagen on 2026-12-03 (winter time).
  const NOW = Date.parse("2026-12-03T10:00:00Z");
  type Routes = {
    events?: (p: URLSearchParams) => unknown;
    timeline?: (p: URLSearchParams) => unknown;
    stops?: (p: URLSearchParams) => unknown;
    runs?: (p: URLSearchParams) => unknown;
    counters?: (p: URLSearchParams) => unknown;
    names?: unknown;
  };
  let routes: Routes;
  const ev = (id: string, start: string, end: string | null, category = "RunTime") => ({ eventId: id, eventStart: start, eventEnd: end, eventCategory: category });
  const stop = (id: string, start: string, end: string | null) => ({ wasteTimeEventId: id, wasteStart: start, wasteEnd: end });
  const run = (id: string, start: string) => ({ partInformationId: id, shiftId: "s", timeStart: start, timeEnd: null, isDefaultPartInfo: false, identifierNumber: `L-${id}` });

  /** Only Schirmer, every call answered by `routes` (a missing route answers empty). */
  beforeEach(async () => {
    await db.withService((q) => q.query("update config.stations set active = false where station_no <> 901"));
    routes = {};
    cloud = new FakeOptiCloud();
    const r = (name: keyof Routes, empty: unknown) => (p: URLSearchParams) => {
      const f = routes[name] as ((p: URLSearchParams) => unknown) | undefined;
      return f ? f(p) : empty;
    };
    cloud.apiRoutes.set(`/api/Machine/GetPartCounters/${SCH}`, () => routes.names ?? [{ internalName: "Snit" }]);
    cloud.apiRoutes.set("/api/DataExport/GetEventExport", r("events", []));
    cloud.apiRoutes.set("/api/RealtimeDashboard/GetShiftTimeline", r("timeline", { items: [] }));
    cloud.apiRoutes.set("/api/Report/GetRegisterStops", r("stops", { eventIndividualLogs: [], totalPage: 1 }));
    cloud.apiRoutes.set("/api/Report/ExternalExportUnitInformation", r("runs", []));
    cloud.apiRoutes.set("/api/Report/ExternalExportUnitCounterPerHour", r("counters", []));
  });

  /** No backfill: the day before yesterday is the first day. */
  const run2 = (now: number, extra: Partial<Parameters<typeof runMachineSync>[0]> = {}) =>
    runMachineSync({ now, access: cloud.access, force: true, backfillFrom: "2026-12-02", ...extra });
  const states = () =>
    db.withService((q) =>
      q.query<{ start_at: Date; end_at: Date | null; source: string }>("select start_at, end_at, source from raw.machine_states order by start_at")
    );
  const machineMem = async () => (await state())?.detail.machines as Record<string, Record<string, unknown>>;

  it("decides the timeline per day: after midnight the export's yesterday does not delete today's timeline rows", async () => {
    // 00:30 on 2026-12-03: the export has yesterday, not yet today.
    const now = Date.parse("2026-12-02T23:30:00Z");
    routes.events = () => [{ machineId: SCH, events: [ev("e1", "2026-12-02T22:00:00", "2026-12-03T00:00:00")] }];
    routes.timeline = () => ({ items: [{ timeLineType: "RunTime", start: Date.UTC(2026, 11, 3, 0, 0) / 1000, end: null }] });
    const first = await run2(now);
    expect(first.machines[SCH]).toMatchObject({ status: "ok", statesSource: "mixed" });
    expect((await states()).map((s) => s.source)).toEqual(["event_export", "timeline"]);

    // Five minutes later, same answers: today's timeline row stays.
    await run2(now + 5 * 60_000);
    expect((await states()).map((s) => s.source)).toEqual(["event_export", "timeline"]);

    // The export catches up with today: the timeline row goes.
    routes.events = () => [
      { machineId: SCH, events: [ev("e1", "2026-12-02T22:00:00", "2026-12-03T00:00:00"), ev("e2", "2026-12-03T00:05:00", null)] },
    ];
    applyMachineChanges.mockClear();
    await run2(now + 10 * 60_000);
    expect((await states()).map((s) => s.source)).toEqual(["event_export", "event_export"]);
    expect(applyMachineChanges.mock.calls[0][0].localDays).toContain("2026-12-03");
  });

  it("reads a state or stop still open on an earlier day again until it closes (at most 7 days back)", async () => {
    // Open since 2026-11-29 09:00 local, and one open 10 days ago (too old).
    await db.withService(async (q) => {
      await q.query(
        `insert into raw.machine_states (machine_id, start_at, end_at, state, source, synced_at) values
           ($1, '2026-11-29T08:00:00Z', null, 'stopped', 'event_export', now()),
           ($1, '2026-11-23T08:00:00Z', null, 'stopped', 'event_export', now())`,
        [SCH]
      );
      await q.query(`insert into raw.machine_stops (stop_id, machine_id, start_at, end_at, synced_at) values ('s0', $1, '2026-11-30T08:00:00Z', null, now())`, [SCH]);
    });
    routes.events = () => [{ machineId: SCH, events: [ev("e0", "2026-11-29T09:00:00", "2026-12-03T07:00:00", "DownTime")] }];
    routes.stops = () => ({ eventIndividualLogs: [stop("s0", "2026-11-30T09:00:00", "2026-11-30T10:00:00")], totalPage: 1 });
    await run2(NOW, { backfillFrom: "2026-11-01" });
    expect(cloud.apiCallsTo("/api/DataExport/GetEventExport")[0].get("from")).toBe("2026-11-29T00:00:00");
    expect(cloud.apiCallsTo("/api/Report/GetRegisterStops")[0].get("DateStart")).toBe("2026-11-29T00:00:00");
    // Counters and runs keep to yesterday and today (the backfill's calls come after).
    expect(cloud.apiCallsTo("/api/Report/ExternalExportUnitInformation")[0].get("from")).toBe("2026-12-02T00:00:00");
    expect(cloud.apiCallsTo("/api/Report/ExternalExportUnitCounterPerHour").slice(0, 2).map((p) => p.get("from"))).toEqual([
      "2026-12-02T00:00:00",
      "2026-12-03T00:00:00",
    ]);
    const closed = await db.withService((q) =>
      q.query<{ end_at: Date | null }>("select end_at from raw.machine_states where start_at = '2026-11-29T08:00:00Z'")
    );
    expect(closed[0].end_at?.toISOString()).toBe("2026-12-03T06:00:00.000Z");
    const s0 = await db.withService((q) => q.query<{ end_at: Date | null }>("select end_at from raw.machine_stops where stop_id = 's0'"));
    expect(s0[0].end_at?.toISOString()).toBe("2026-11-30T09:00:00.000Z");

    // Closed: the next read is yesterday and today again (the 10 days old one is past the cap).
    cloud.apiCalls = [];
    await run2(NOW + 5 * 60_000, { backfillFrom: "2026-11-01" });
    expect(cloud.apiCallsTo("/api/DataExport/GetEventExport").find((p) => p.get("from") === "2026-12-02T00:00:00")).toBeDefined();
  });

  it("stores what the other calls brought when one fails for good, and the backfill goes on", async () => {
    cloud.apiRoutes.delete("/api/DataExport/GetEventExport");
    routes.stops = () => ({ eventIndividualLogs: [stop("s1", "2026-12-03T08:00:00", "2026-12-03T08:10:00")], totalPage: 1 });
    routes.counters = (p) => [{ startTime: `${p.get("from")!.slice(0, 10)}T06:00:00`, value: 7 }];
    const result = await run2(NOW, { backfillFrom: "2026-11-29" });
    expect(result.status).toBe("error");
    expect(result.machines[SCH]).toMatchObject({ status: "error", stops: 1 });
    expect(result.machines[SCH].error).toMatch(/states: .*404/);
    expect(await count("raw.machine_stops")).toBe(1);
    expect(await count("raw.machine_counter_hours")).toBeGreaterThan(0);
    const mem = (await machineMem())[SCH];
    expect(mem.errors).toEqual({ states: expect.stringMatching(/404/) });
    // The backfill went on: 2026-11-29 to 2026-12-01.
    expect(mem.backfillThrough).toBe("2026-12-01");
    expect((await state())?.lastError).toMatch(/Schirmer: states: .*404/);
  });

  it("holds the backfill back while a failure may pass by itself", async () => {
    cloud.apiRoutes.set("/api/DataExport/GetEventExport", () => {
      throw new Error("OptiCloud /api/DataExport/GetEventExport failed: 503.");
    });
    await run2(NOW, { backfillFrom: "2026-11-29" });
    const mem = (await machineMem())[SCH];
    expect(mem.backfillThrough).toBeUndefined();
    expect(mem.fetchedAt).toBeUndefined();
    expect(mem.errors).toEqual({ states: expect.stringMatching(/503/) });
  });

  it("deletes rows OptiCloud no longer has, only where the call answered", async () => {
    routes.events = () => [
      { machineId: SCH, events: [ev("e1", "2026-12-02T07:00:00", "2026-12-02T08:00:00"), ev("e2", "2026-12-03T07:00:00", "2026-12-03T08:00:00"), ev("e3", "2026-12-03T09:00:00", null)] },
    ];
    routes.stops = () => ({ eventIndividualLogs: [stop("s1", "2026-12-02T07:10:00", "2026-12-02T07:20:00"), stop("s2", "2026-12-03T07:10:00", "2026-12-03T07:20:00")], totalPage: 1 });
    routes.runs = () => [run("r1", "2026-12-02T07:00:00"), run("r2", "2026-12-03T07:00:00")];
    await run2(NOW);
    expect([await count("raw.machine_states"), await count("raw.machine_stops"), await count("raw.machine_runs")]).toEqual([3, 2, 2]);

    // A stop and a run of yesterday and the 07:00 state of today are gone in OptiCloud.
    routes.events = () => [{ machineId: SCH, events: [ev("e1", "2026-12-02T07:00:00", "2026-12-02T08:00:00"), ev("e3", "2026-12-03T09:00:00", null)] }];
    routes.stops = () => ({ eventIndividualLogs: [stop("s2", "2026-12-03T07:10:00", "2026-12-03T07:20:00")], totalPage: 1 });
    routes.runs = () => [run("r2", "2026-12-03T07:00:00")];
    applyMachineChanges.mockClear();
    const second = await run2(NOW + 5 * 60_000);
    expect(second.machines[SCH].removed).toBe(3);
    expect([await count("raw.machine_states"), await count("raw.machine_stops"), await count("raw.machine_runs")]).toEqual([2, 1, 1]);
    expect(applyMachineChanges.mock.calls[0][0].localDays).toEqual(["2026-12-02", "2026-12-03"]);

    // A call that fails deletes nothing; an export with nothing for a day leaves that day alone.
    routes.stops = () => {
      throw new Error("OptiCloud /api/Report/GetRegisterStops failed: 500.");
    };
    routes.events = () => [{ machineId: SCH, events: [ev("e3", "2026-12-03T09:00:00", null)] }];
    routes.runs = () => {
      throw new Error("OptiCloud /api/Report/ExternalExportUnitInformation failed: 400.");
    };
    await run2(NOW + 10 * 60_000);
    expect([await count("raw.machine_states"), await count("raw.machine_stops"), await count("raw.machine_runs")]).toEqual([2, 1, 1]);
  });

  it("keeps at most 4 counter calls in flight", async () => {
    routes.names = [{ internalName: "a" }, { internalName: "b" }, { internalName: "c" }, { internalName: "d" }];
    let inFlight = 0;
    let most = 0;
    routes.counters = async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return [];
    };
    await runMachineReconcile({ now: NOW, access: cloud.access, backfillFrom: "2026-11-27" });
    // 4 counters × 7 days in the reconcile (the backfill after it adds its own).
    expect(cloud.apiCallsTo("/api/Report/ExternalExportUnitCounterPerHour").length).toBeGreaterThanOrEqual(28);
    expect(most).toBe(4);
  });
});

describe("frames without a weld start", () => {
  const NOW = Date.parse("2026-12-01T12:00:00Z");
  it("a deep run reads the tail where they sort, until a page holds none", async () => {
    await db.withService((q) => q.query("update config.stations set active = false"));
    cloud = new FakeOptiCloud();
    cloud.pageSize = 5;
    const frames: MasterDataRow[] = Array.from({ length: 30 }, (_, i) => ({
      id: `f${i}`,
      values: { frameKey: `f${i}`, orderNo: 58600, weldStart: new Date(NOW - (30 - i) * HOUR).toISOString().slice(0, 19) },
    }));
    frames.push({ id: "n1", values: { frameKey: "n1", orderNo: 58600, note: "" } }, { id: "n2", values: { frameKey: "n2", orderNo: 58601 } });
    cloud.machineLists.VentisolKmwFrames = frames;
    await runMachineSync({ now: NOW, access: cloud.access, deep: true, backfillFrom: "2026-11-01" });
    expect(await count("raw.kmw_frames")).toBe(32);

    frames[30].values.note = "Afvist";
    const shallow = await runMachineSync({ now: NOW + 60_000, access: cloud.access, deep: false, backfillFrom: "2026-11-01" });
    expect(shallow.lists.VentisolKmwFrames.changed).toBe(0);
    cloud.pageCalls = [];
    const deep = await runMachineSync({ now: NOW + 120_000, access: cloud.access, deep: true, backfillFrom: "2026-11-01" });
    expect(deep.lists.VentisolKmwFrames.changed).toBe(1);
    // Pages 1 and 2 (the stop rule), then 7 (the frames without time) and 6 (none: the end).
    expect(cloud.listPagesRead("VentisolKmwFrames")).toEqual([1, 2, 7, 6]);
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
