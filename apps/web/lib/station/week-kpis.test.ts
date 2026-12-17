// GET /api/station/week-kpis (app/api/station/week-kpis/route.ts) and
// lib/station/week-kpis. Here because vitest only collects lib/**/*.test.ts.
//
// The October orders (test-support) packed: 50001 Wed 21 Oct 08:40 (week 43),
// 50004 Mon 26 Oct 07:00, 50002 Sat 31 Oct 23:30, 50003 Sun 1 Nov 00:10 (all
// week 44). NOW here: Sunday 1 November 2026 00:07 CET, in week 44.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as weekKpisRoute } from "@/app/api/station/week-kpis/route";
import { createTestDb, TEST_ACCOUNT_ID, type TestDb } from "@/lib/db/testing";
import { CET, local, seedConfig, seedOctober, setSetting } from "@/lib/reports/test-support";
import { clearStationAuthCache } from "./auth";
import { change, changes, getWeekKpis, shapeWeekKpis, toValues, weekWindows, type KpiRow, type WeekKpiValues } from "./week-kpis";

const NOW = local("2026-11-01", "00:07", CET);
const EARLY = Date.parse("2026-01-01T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const row = (o: Partial<KpiRow> = {}): KpiRow => ({
  ordersPacked: 0,
  elementsPacked: 0,
  leadSeconds: null,
  leadWorkingSeconds: null,
  waitSeconds: null,
  waitWorkingSeconds: null,
  onTimeOrders: 0,
  onTimeKnown: 0,
  reworkOrders: 0,
  ...o,
});
const values = (o: Partial<WeekKpiValues> = {}): WeekKpiValues => ({ ...toValues(row(), true), ...o });

describe("weekWindows", () => {
  it("this week to now, last week to the same local time, and the two full weeks before", () => {
    const w = weekWindows(NOW);
    expect(iso(w.thisWeek.from)).toBe(iso(local("2026-10-26", "00:00", CET)));
    expect(w.thisWeek.to).toBe(NOW);
    // 25 October is the DST switch: 00:07 is still summer time.
    expect(iso(w.samePoint.from)).toBe(iso(local("2026-10-19", "00:00")));
    expect(iso(w.samePoint.to)).toBe(iso(local("2026-10-25", "00:07")));
    expect(iso(w.lastWeek.from)).toBe(iso(local("2026-10-19", "00:00")));
    expect(iso(w.lastWeek.to)).toBe(iso(local("2026-10-26", "00:00", CET)));
    expect(iso(w.weekBefore.from)).toBe(iso(local("2026-10-12", "00:00")));
    expect(w.weekBefore.to).toBe(w.lastWeek.from);
  });
  it("on a Monday at midnight this week is empty and the same point is last Monday 00:00", () => {
    const monday = local("2026-11-02", "00:00", CET);
    const w = weekWindows(monday);
    expect(w.thisWeek).toEqual({ from: monday, to: monday });
    expect(w.samePoint.to).toBe(w.samePoint.from);
  });
});

describe("change", () => {
  it("difference and percent; no percent from zero; null without both", () => {
    expect(change(12, 10, "same_point")).toEqual({ basis: "same_point", previous: 10, delta: 2, percent: 20 });
    expect(change(3, 0, "same_point")).toEqual({ basis: "same_point", previous: 0, delta: 3, percent: null });
    expect(change(87.5, 90, "full_week")).toEqual({ basis: "full_week", previous: 90, delta: -2.5, percent: -3 });
    expect(change(null, 10, "full_week")).toBeNull();
    expect(change(10, null, "full_week")).toBeNull();
  });
  it("counts against one base, rates against another", () => {
    const c = changes(
      values({ ordersPacked: 4, leadSeconds: 100 }),
      values({ ordersPacked: 2, leadSeconds: 999 }),
      values({ ordersPacked: 99, leadSeconds: 200 }),
      "same_point",
      "full_week"
    );
    expect(c.ordersPacked).toMatchObject({ basis: "same_point", previous: 2, delta: 2 });
    expect(c.leadSeconds).toMatchObject({ basis: "full_week", previous: 200, delta: -100, percent: -50 });
    expect(c.onTimePercent).toBeNull();
  });
});

describe("shapeWeekKpis", () => {
  const rows = [
    row({ ordersPacked: 3, elementsPacked: 9, onTimeOrders: 2, onTimeKnown: 3, leadSeconds: 5000, leadWorkingSeconds: 3000 }),
    row({ ordersPacked: 1, elementsPacked: 2 }),
    row({ ordersPacked: 2, elementsPacked: 6, onTimeOrders: 2, onTimeKnown: 2, leadSeconds: 4000, leadWorkingSeconds: 2000, reworkOrders: 1 }),
    row({ ordersPacked: 4, elementsPacked: 8 }),
  ] as const;

  it("the two weeks with their changes, on the working clock", () => {
    const k = shapeWeekKpis({ now: NOW, useWorking: true, reliableFrom: EARLY, rows: [...rows] });
    expect(k).toMatchObject({ clock: "working", generatedAt: iso(NOW) });
    expect(k.lastWeek).toMatchObject({ year: 2026, week: 43, complete: true });
    expect(k.thisWeek).toMatchObject({ year: 2026, week: 44, complete: false, to: iso(NOW) });
    expect(k.thisWeek.values).toMatchObject({ ordersPacked: 3, onTimePercent: 66.7, leadSeconds: 3000 });
    expect(k.thisWeek.changes.elementsPacked).toEqual({ basis: "same_point", previous: 2, delta: 7, percent: 350 });
    expect(k.thisWeek.changes.leadSeconds).toEqual({ basis: "full_week", previous: 2000, delta: 1000, percent: 50 });
    expect(k.thisWeek.changes.onTimePercent).toEqual({ basis: "full_week", previous: 100, delta: -33.3, percent: -33 });
    expect(k.lastWeek.changes.ordersPacked).toEqual({ basis: "previous_week", previous: 4, delta: -2, percent: -50 });
    expect(k.lastWeek.changes.reworkOrders).toEqual({ basis: "previous_week", previous: 0, delta: 1, percent: null });
    expect(k.lastWeek.changes.leadSeconds).toBeNull();
  });
  it("wall clock on request", () => {
    const k = shapeWeekKpis({ now: NOW, useWorking: false, reliableFrom: EARLY, rows: [...rows] });
    expect(k.clock).toBe("wall");
    expect(k.thisWeek.values?.leadSeconds).toBe(5000);
  });
  it("a period starting before reliableFrom has no values, and nothing is compared with it", () => {
    // Trusted from Tuesday 20 October: last week (from Monday 19th) and the week before are not.
    const k = shapeWeekKpis({ now: NOW, useWorking: true, reliableFrom: Date.parse("2026-10-20T00:00:00Z"), rows: [...rows] });
    expect(k.lastWeek.values).toBeNull();
    expect(Object.values(k.lastWeek.changes).every((c) => c == null)).toBe(true);
    expect(k.thisWeek.values).not.toBeNull();
    expect(Object.values(k.thisWeek.changes).every((c) => c == null)).toBe(true);
  });
  it("only the week before untrusted: last week shows, its changes are null", () => {
    const k = shapeWeekKpis({ now: NOW, useWorking: true, reliableFrom: Date.parse("2026-10-14T00:00:00Z"), rows: [...rows] });
    expect(k.lastWeek.values).not.toBeNull();
    expect(Object.values(k.lastWeek.changes).every((c) => c == null)).toBe(true);
    expect(k.thisWeek.changes.ordersPacked).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Against a database
// ---------------------------------------------------------------------------

const TOKEN = "station-token";
const request = (authorization: string | null = `Bearer ${TOKEN}`) =>
  new Request("https://ventisol.optipeople.dk/api/station/week-kpis", {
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
  await seedConfig(db);
  await seedOctober(db);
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

describe("getWeekKpis", () => {
  it("counts the orders packed in each window, cut at the time of day", async () => {
    const k = await getWeekKpis(NOW, { reliableFrom: EARLY });
    // This week to Sunday 00:07: 50004 and 50002, not 50003 (00:10).
    expect(k.thisWeek.values?.ordersPacked).toBe(2);
    // Last week (43): 50001; the same point is all of it but Sunday.
    expect(k.lastWeek.values?.ordersPacked).toBe(1);
    expect(k.thisWeek.changes.ordersPacked).toMatchObject({ basis: "same_point", previous: 1, delta: 1, percent: 100 });
    expect(k.lastWeek.changes.ordersPacked).toMatchObject({ previous: 0, delta: 1, percent: null });
    // Delivery week 43 or 44 known for 50001, 50002, 50004.
    expect(k.thisWeek.values?.onTimeKnown).toBe(2);
    expect(k.lastWeek.values?.onTimeKnown).toBe(1);
    expect(k.thisWeek.values?.leadSeconds).toEqual(expect.any(Number));
  });
  it("the same figures as rpt.period_kpis over whole weeks", async () => {
    const k = await getWeekKpis(local("2026-11-02", "08:00", CET), { reliableFrom: EARLY });
    const [p] = await db.withService((tx) => tx.query<Record<string, number>>("select * from rpt.period_kpis('2026-10-26', '2026-11-01')"));
    expect(k.lastWeek.values).toMatchObject({
      ordersPacked: p.orders_packed,
      elementsPacked: p.elements_packed,
      onTimeKnown: p.on_time_known,
      reworkOrders: p.rework_orders,
      leadSeconds: p.lead_working_seconds,
    });
    expect(k.lastWeek.values?.ordersPacked).toBe(3);
  });
  it("follows the clock setting", async () => {
    await setSetting(db, "deduct_off_shift", false);
    const k = await getWeekKpis(NOW, { reliableFrom: EARLY });
    expect(k.clock).toBe("wall");
  });
});

describe("GET /api/station/week-kpis", () => {
  it("401 without or with a bad token", async () => {
    expect((await weekKpisRoute(request(null))).status).toBe(401);
    expect((await weekKpisRoute(request("Bearer nope"))).status).toBe(401);
  });
  it("answers the two weeks, not cached", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    const res = await weekKpisRoute(request());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.thisWeek).toMatchObject({ year: 2026, week: 44 });
    expect(body.lastWeek).toMatchObject({ year: 2026, week: 43 });
    // October is before RELIABLE_DATA_FROM: no figures.
    expect(body.thisWeek.values).toBeNull();
  });
});
