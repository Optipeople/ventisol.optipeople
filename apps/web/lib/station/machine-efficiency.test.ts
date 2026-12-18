// GET /api/station/machine-efficiency (app/api/station/machine-efficiency/route.ts)
// and lib/station/machine-efficiency. Here because vitest only collects lib/**/*.test.ts.
//
// Monday 16 November 2026 (CET), shift 06:00-14:00 Monday to Friday, NOW 12:00.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as machineEfficiencyRoute } from "@/app/api/station/machine-efficiency/route";
import { DEFAULT_CALENDAR } from "@/lib/derive/calendar";
import { createTestDb, TEST_ACCOUNT_ID, type TestDb } from "@/lib/db/testing";
import { CET, local, NOW } from "@/lib/reports/test-support";
import { clearStationAuthCache } from "./auth";
import {
  currentState,
  getMachineEfficiency,
  hourBuckets,
  mainCounter,
  producingDays,
  shapeMachineEfficiency,
  shiftAvailability,
  topStops,
  workingDays,
  type CounterRow,
  type TimelineRow,
} from "./machine-efficiency";

const DAY = "2026-11-16";
const at = (hhmm: string, day = DAY) => new Date(local(day, hhmm, CET)).toISOString();
const ms = (hhmm: string, day = DAY) => local(day, hhmm, CET);
const shift = (day = DAY): [number, number][] => [[ms("06:00", day), ms("14:00", day)]];

const period = (eventType: "running" | "stopped", start: string, end: string | null): TimelineRow => ({
  eventType,
  startAt: start,
  endAt: end,
  seconds: null,
  reason: null,
  category: null,
  planned: null,
});
const stop = (start: string, end: string | null, reason: string | null, seconds: number | null, planned = false): TimelineRow => ({
  eventType: "stop",
  startAt: start,
  endAt: end,
  seconds,
  reason,
  category: null,
  planned,
});
const counter = (name: string, hour: string, produced: number, rejected = 0, day = DAY): CounterRow => ({
  counter: name,
  hourStart: at(hour, day),
  produced,
  rejected,
});

describe("workingDays", () => {
  it("today and the four working days before it, oldest first, skipping the weekend", () => {
    expect(workingDays(DAY, DEFAULT_CALENDAR)).toEqual(["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", DAY]);
  });
  it("today counts on a Saturday, closed days do not", () => {
    const cal = { ...DEFAULT_CALENDAR, closedDays: ["2026-11-12"] };
    expect(workingDays("2026-11-14", cal)).toEqual(["2026-11-09", "2026-11-10", "2026-11-11", "2026-11-13", "2026-11-14"]);
  });
  it("calendar days without any shift", () => {
    expect(workingDays(DAY, { shifts: {}, closedDays: [] }, new Set(), 3)).toEqual(["2026-11-14", "2026-11-15", DAY]);
  });
  it("a Saturday on which the main counter produced counts; a Sunday that did not is skipped", () => {
    const counters = [
      counter("snit", "09:00", 10, 0, "2026-11-14"),
      counter("snit", "09:00", 0, 0, "2026-11-15"),
      counter("lot", "10:00", 4, 0, "2026-11-15"),
    ];
    const producing = producingDays(counters, mainCounter(counters));
    expect([...producing]).toEqual(["2026-11-14"]);
    expect(workingDays(DAY, DEFAULT_CALENDAR, producing)).toEqual(["2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14", DAY]);
  });
  it("today last on a Sunday, shift or not", () => {
    expect(workingDays("2026-11-15", DEFAULT_CALENDAR)).toEqual(["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-15"]);
  });
});

describe("shiftAvailability", () => {
  const states = [
    { state: "running", startAt: at("05:00"), endAt: at("08:00") },
    { state: "stopped", startAt: at("08:00"), endAt: at("09:00") },
    { state: "running", startAt: at("10:00"), endAt: at("12:00") },
  ];
  it("running / (running + stopped) inside the shift up to now; no data counts in neither", () => {
    // In shift: running 06-08 + 10-12 = 4 h, stopped 1 h; 09-10 no data.
    expect(shiftAvailability(states, shift(), ms("12:00"))).toEqual({
      availability: 0.8,
      runningSeconds: 4 * 3600,
      stoppedSeconds: 3600,
    });
  });
  it("stops counting at now", () => {
    expect(shiftAvailability(states, shift(), ms("08:30"))).toMatchObject({ availability: 0.8, runningSeconds: 7200, stoppedSeconds: 1800 });
  });
  it("null before the shift, on a day without a shift and without state data", () => {
    expect(shiftAvailability(states, shift(), ms("05:30")).availability).toBeNull();
    expect(shiftAvailability(states, [], ms("12:00"))).toEqual({ availability: null, runningSeconds: 0, stoppedSeconds: 0 });
    expect(shiftAvailability([], shift(), ms("12:00")).availability).toBeNull();
  });
});

describe("currentState", () => {
  it("the open period, since its own start", () => {
    const raw = [period("running", at("06:00", "2026-11-15"), at("11:00")), period("stopped", at("11:00"), null)];
    expect(currentState(raw, ms("12:00"))).toEqual({ state: "stopped", since: at("11:00") });
  });
  it("unknown when the newest period ended, or an open one is more than a day old", () => {
    expect(currentState([period("running", at("06:00"), at("08:00"))], ms("12:00"))).toEqual({ state: "unknown", since: null });
    expect(currentState([period("running", at("06:00", "2026-11-14"), null)], ms("12:00")).state).toBe("unknown");
  });
  it("ignores periods that start after now", () => {
    const raw = [period("running", at("06:00"), at("13:00")), period("stopped", at("13:00"), null)];
    expect(currentState(raw, ms("12:00"))).toEqual({ state: "running", since: at("06:00") });
  });
});

describe("topStops", () => {
  it("today's unplanned stops per reason, longest first, at most three, open ones up to now", () => {
    const raw = [
      stop(at("23:00", "2026-11-15"), at("06:30"), "Gammel", 27000),
      stop(at("07:00"), at("07:10"), "Materialemangel", 600),
      stop(at("09:00"), at("09:20"), "Materialemangel", 1200),
      stop(at("08:00"), at("08:15"), "", null),
      stop(at("10:00"), at("11:00"), "Pause", 3600, true),
      stop(at("11:30"), null, "Værktøj", null),
      stop(at("06:10"), at("06:11"), "Kort", 60),
      period("running", at("06:00"), null),
    ];
    expect(topStops(raw, ms("00:00"), ms("12:00"))).toEqual([
      { reason: "Materialemangel", seconds: 1800, count: 2 },
      { reason: "Værktøj", seconds: 1800, count: 1 },
      { reason: "Ikke registreret", seconds: 900, count: 1 },
    ]);
  });
});

describe("mainCounter", () => {
  it("the welder counts welds, not welded (welded reads the same as released)", () => {
    const counters = ["welded", "welds", "released", "notarrived"].map((n) => counter(n, "06:00", 1));
    expect(mainCounter(counters)).toBe("welds");
  });
});

describe("hourBuckets", () => {
  it("the main counter, zero-filled over the shift hours and widened to an hour that counted", () => {
    const counters = [counter("snit", "06:00", 40), counter("snit", "07:00", 55), counter("lot", "08:00", 3), counter("snit", "15:00", 2)];
    const hours = hourBuckets(counters, "snit", shift());
    expect(hours[0]).toEqual({ hourStart: at("06:00"), produced: 40 });
    expect(hours[1]).toEqual({ hourStart: at("07:00"), produced: 55 });
    expect(hours[2]).toEqual({ hourStart: at("08:00"), produced: 0 });
    expect(hours.map((h) => h.hourStart)).toHaveLength(10); // 06-16
    expect(hours[9]).toEqual({ hourStart: at("15:00"), produced: 2 });
  });
  it("no shift and no counts: none", () => {
    expect(hourBuckets([], null, [])).toEqual([]);
  });
});

describe("shapeMachineEfficiency", () => {
  const days = workingDays(DAY, DEFAULT_CALENDAR);
  const timeline = [
    period("running", at("06:00", "2026-11-13"), at("12:00", "2026-11-13")),
    period("stopped", at("12:00", "2026-11-13"), at("14:00", "2026-11-13")),
    period("running", at("06:00"), at("08:00")),
    period("stopped", at("08:00"), at("08:30")),
    period("running", at("08:30"), null),
    stop(at("08:00"), at("08:30"), "Materialemangel", 1800),
  ];
  const counters = [
    counter("snit", "06:00", 40, 1),
    counter("snit", "07:00", 55),
    counter("lot", "06:00", 3),
    counter("snit", "07:00", 100, 2, "2026-11-13"),
    counter("snit", "16:00", 7, 0, "2026-11-13"), // overtime on Friday
    counter("snit", "09:00", 12, 0, "2026-11-14"), // a producing Saturday
  ];
  const r = shapeMachineEfficiency({ stationNo: 901, name: "Schirmer", now: NOW, calendar: DEFAULT_CALENDAR, days, timeline, counters });

  it("today's figures", () => {
    expect(r).toMatchObject({
      stationNo: 901,
      name: "Schirmer",
      now: new Date(NOW).toISOString(),
      day: DAY,
      state: "running",
      stateSince: at("08:30"),
      shiftStart: at("06:00"),
      shiftEnd: at("14:00"),
      availability: 0.917,
      runningSeconds: 5.5 * 3600,
      stoppedSeconds: 1800,
      counterLabel: "Dele skåret",
      produced: 95,
      rejected: 1,
      topStops: [{ reason: "Materialemangel", seconds: 1800, count: 1 }],
    });
  });
  it("states clipped to now; the open span ends at now", () => {
    expect(r.states).toEqual([
      { startAt: at("06:00"), endAt: at("08:00"), state: "running" },
      { startAt: at("08:00"), endAt: at("08:30"), state: "stopped" },
      { startAt: at("08:30"), endAt: at("12:00"), state: "running" },
    ]);
  });
  it("hours cover the shift", () => {
    expect(r.hours).toHaveLength(8);
    expect(r.hours.slice(0, 3).map((h) => h.produced)).toEqual([40, 55, 0]);
  });
  it("the five workdays: whole-day production, in-shift availability, null on a day without shift", () => {
    const withSaturday = shapeMachineEfficiency({
      stationNo: 901,
      name: "Schirmer",
      now: NOW,
      calendar: DEFAULT_CALENDAR,
      days: workingDays(DAY, DEFAULT_CALENDAR, producingDays(counters, mainCounter(counters))),
      timeline,
      counters,
    });
    expect(withSaturday.days).toEqual([
      { day: "2026-11-11", availability: null, produced: 0 },
      { day: "2026-11-12", availability: null, produced: 0 },
      { day: "2026-11-13", availability: 0.75, produced: 107 },
      { day: "2026-11-14", availability: null, produced: 12 },
      { day: DAY, availability: 0.917, produced: 95 },
    ]);
    expect(r.days.map((d) => d.day)).toEqual(["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", DAY]);
  });
  it("no counters: the fallback label and zeros", () => {
    const e = shapeMachineEfficiency({ stationNo: 902, name: "KMW Svejser", now: NOW, calendar: DEFAULT_CALENDAR, days, timeline: [], counters: [] });
    expect(e).toMatchObject({ counterLabel: "Produceret", produced: 0, state: "unknown", availability: null, states: [] });
    expect(e.hours).toHaveLength(8);
  });
});

// ---------------------------------------------------------------------------
// The route, against a database
// ---------------------------------------------------------------------------

const TOKEN = "station-token";
const request = (query = "", authorization: string | null = `Bearer ${TOKEN}`) =>
  new Request(`https://ventisol.optipeople.dk/api/station/machine-efficiency${query}`, {
    headers: authorization === null ? {} : { authorization },
  });

const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
  const auth = new Headers(init?.headers).get("authorization");
  if (auth === `Bearer ${TOKEN}`) {
    return Response.json({ data: { id: "u1", email: "station@ventisol.dk", accountId: TEST_ACCOUNT_ID } });
  }
  return new Response(null, { status: 401 });
});

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await db.reset();
  await db.withService(async (tx) => {
    await tx.query(
      `insert into config.stations (station_no, name, kind, sort_order, active) values
         (1, 'Station 1', 'assembly', 1, true),
         (901, 'Schirmer', 'machine', -30, true),
         (904, 'KMW Buffer', 'buffer', -10, true)`
    );
    const ev = [
      ["running", at("06:00"), at("08:00"), null, null],
      ["stopped", at("08:00"), at("08:30"), null, null],
      ["running", at("08:30"), null, null, null],
      ["stop", at("08:00"), at("08:30"), 1800, { reason: "Materialemangel", planned: false }],
      ["counter_hour", at("06:00"), at("07:00"), 40, { counter: "snit", rejected: 1 }],
      ["counter_hour", at("07:00"), at("08:00"), 55, { counter: "snit", rejected: 0 }],
      ["counter_hour", at("09:00", "2026-11-14"), at("10:00", "2026-11-14"), 8, { counter: "snit", rejected: 0 }],
    ] as const;
    let i = 0;
    for (const [type, start, end, value, payload] of ev) {
      await tx.query(
        `insert into core.machine_events (machine, station_no, event_type, event_at, ended_at, value, source_id, payload)
         values ('schirmer', 901, $1, $2::timestamptz, $3::timestamptz, $4, $5, $6::jsonb)`,
        [type, start, end, value, `test:${++i}`, payload ? JSON.stringify(payload) : null]
      );
    }
  });
  clearStationAuthCache();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("VENTISOL_ACCOUNT_ID", TEST_ACCOUNT_ID);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
afterAll(() => db.close());

describe("getMachineEfficiency", () => {
  it("reads one machine's day from the database", async () => {
    const r = await getMachineEfficiency(901, NOW);
    expect(r).toMatchObject({
      name: "Schirmer",
      state: "running",
      availability: 0.917,
      produced: 95,
      rejected: 1,
      counterLabel: "Dele skåret",
      topStops: [{ reason: "Materialemangel", seconds: 1800, count: 1 }],
    });
    expect(r?.days).toEqual([
      { day: "2026-11-11", availability: null, produced: 0 },
      { day: "2026-11-12", availability: null, produced: 0 },
      { day: "2026-11-13", availability: null, produced: 0 },
      { day: "2026-11-14", availability: null, produced: 8 },
      { day: DAY, availability: 0.917, produced: 95 },
    ]);
  });
  it("null for a station that is no machine or buffer", async () => {
    expect(await getMachineEfficiency(1, NOW)).toBeNull();
    expect(await getMachineEfficiency(999, NOW)).toBeNull();
  });
});

describe("GET /api/station/machine-efficiency", () => {
  it("401 without or with a bad token", async () => {
    expect((await machineEfficiencyRoute(request("?station=901", null))).status).toBe(401);
    expect((await machineEfficiencyRoute(request("?station=901", "Bearer nope"))).status).toBe(401);
  });
  it("400 for a missing, malformed or unknown station", async () => {
    for (const q of ["", "?station=", "?station=abc", "?station=1", "?station=999"]) {
      const res = await machineEfficiencyRoute(request(q));
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });
  it("200 for the machine and the buffer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    const res = await machineEfficiencyRoute(request("?station=901"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ stationNo: 901, day: DAY, state: "running", produced: 95 });
    const buffer = await machineEfficiencyRoute(request("?station=904"));
    expect(buffer.status).toBe(200);
    expect(await buffer.json()).toMatchObject({ stationNo: 904, name: "KMW Buffer", state: "unknown", produced: 0 });
  });
});
