// GET /api/station/week-progress (app/api/station/week-progress/route.ts) and
// lib/station. Here because vitest only collects lib/**/*.test.ts.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as weekProgressRoute } from "@/app/api/station/week-progress/route";
import { createTestDb, TEST_ACCOUNT_ID, type TestDb } from "@/lib/db/testing";
import { IN_PROGRESS_ORDERS, NOW, seedConfig, seedOctober } from "@/lib/reports/test-support";
import { clearStationAuthCache } from "./auth";
import { CARRY_MAX_WEEKS, CARRY_SCAN_DAYS, getWeekProgress } from "./week-progress";

const DAY = 86_400_000;

const TOKEN = "station-token";
const request = (query = "", authorization: string | null = `Bearer ${TOKEN}`) =>
  new Request(`https://ventisol.optipeople.dk/api/station/week-progress${query}`, {
    headers: authorization === null ? {} : { authorization },
  });

/** GetCurrentUser: TOKEN is a Ventisol user, "other" a user of another account, anything else 401. */
const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
  const auth = new Headers(init?.headers).get("authorization");
  const user = (accountId: string) =>
    Response.json({ data: { id: "u1", email: "station@ventisol.dk", accountId } });
  if (auth === `Bearer ${TOKEN}`) return user(TEST_ACCOUNT_ID);
  if (auth === "Bearer other") return user("00000000-0000-4000-8000-000000000000");
  return new Response(null, { status: 401 });
});

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await db.reset();
  await seedConfig(db);
  await seedOctober(db, IN_PROGRESS_ORDERS);
  const list = (orderNo: number, week: number, quantity: number) => ({
    file_name: `${orderNo}.pdf`,
    order_no: orderNo,
    print_date: "2026-11-02",
    parsed: {
      header: { customer: [`Kunde ${orderNo}`], deliveryWeek: String(week) },
      positions: [{ number: 1, quantity, fields: [{ opening: "DK" }] }],
    },
  });
  await db.withService((tx) =>
    tx.query(
      `insert into raw.order_documents (file_name, order_no, print_date, parsed)
       select file_name, order_no, print_date, parsed
         from jsonb_to_recordset($1::jsonb) as d(file_name text, order_no integer, print_date date, parsed jsonb)`,
      [JSON.stringify([list(50006, 45, 2), list(60001, 47, 3)])]
    )
  );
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

describe("getWeekProgress", () => {
  it("lists the week's orders, carried-over first, with progress and where they are", async () => {
    const p = await getWeekProgress({ year: 2026, week: 47 }, NOW);
    expect(p).toMatchObject({ year: 2026, week: 47, weekStart: "2026-11-16", weekEnd: "2026-11-22" });
    expect(p.orders).toEqual([
      {
        orderNo: "50006",
        customer: "Hansen Byg",
        deliveryDate: "2026-11-02",
        elements: 2,
        finished: 1,
        remaining: 1,
        percent: 50,
        status: "in_progress",
        carriedOver: true,
        currentStations: [2],
        lastScanAt: "2026-11-16T10:00:00.000Z",
      },
      {
        orderNo: "60001",
        customer: "Kunde 60001",
        deliveryDate: "2026-11-16",
        elements: 3,
        finished: 0,
        remaining: 3,
        percent: 0,
        status: "not_started",
        carriedOver: false,
        currentStations: [],
        lastScanAt: null,
      },
    ]);
    // The carried-over 50006 is a row but not part of the week's own totals.
    expect(p.totals).toEqual({ orders: 1, elements: 3, finished: 0, packedOrders: 0, carriedOver: 1 });
  });

  it(`carries an earlier order in only if it was scanned in the last ${CARRY_SCAN_DAYS} days`, async () => {
    // 50006 was last scanned 2026-11-16 11:00 Copenhagen (10:00Z).
    const lastScan = Date.parse("2026-11-16T10:00:00Z");
    const kept = await getWeekProgress({ year: 2026, week: 47 }, lastScan + CARRY_SCAN_DAYS * DAY);
    expect(kept.orders.map((o) => o.orderNo)).toEqual(["50006", "60001"]);
    expect(kept.totals.carriedOver).toBe(1);

    const stale = await getWeekProgress({ year: 2026, week: 47 }, lastScan + CARRY_SCAN_DAYS * DAY + 60_000);
    expect(stale.orders.map((o) => o.orderNo)).toEqual(["60001"]);
    expect(stale.totals).toEqual({ orders: 1, elements: 3, finished: 0, packedOrders: 0, carriedOver: 0 });
  });

  it(`leaves out an order due more than ${CARRY_MAX_WEEKS} weeks before the week, however recent its scan`, async () => {
    // 50006 is due week 45: week 49 is 4 weeks on, week 50 is 5.
    const w49 = await getWeekProgress({ year: 2026, week: 49 }, NOW);
    expect(w49.orders.map((o) => o.orderNo)).toContain("50006");
    expect(w49.totals.carriedOver).toBe(1);
    const w50 = await getWeekProgress({ year: 2026, week: 50 }, NOW);
    expect(w50.orders.map((o) => o.orderNo)).not.toContain("50006");
    expect(w50.totals.carriedOver).toBe(0);
  });

  it("adds the orders packed in the week at 100%, whatever their delivery week", async () => {
    const p = await getWeekProgress({ year: 2026, week: 43 }, NOW);
    const packed = p.orders.filter((o) => o.status === "packed");
    expect(packed.length).toBeGreaterThan(0);
    for (const o of packed) expect(o).toMatchObject({ percent: 100, remaining: 0, currentStations: [] });
    expect(p.totals.packedOrders).toBe(packed.length);
  });

  it("leaves a cancelled order out (a manual Annullér)", async () => {
    await db.withService((tx) => tx.query("update core.orders set status = 'cancelled', current_station_nos = '{}' where order_no = 50006"));
    const p = await getWeekProgress({ year: 2026, week: 47 }, NOW);
    expect(p.orders.map((o) => o.orderNo)).toEqual(["60001"]);
    expect(p.totals.carriedOver).toBe(0);
  });
});

describe("the week-progress route", () => {
  it("refuses a missing, unknown or other-tenant token", async () => {
    for (const auth of [null, "", "Bearer", "Bearer wrong", "Bearer other", TOKEN]) {
      expect((await weekProgressRoute(request("", auth))).status).toBe(401);
    }
  });

  it("answers the week asked for, and asks OptiCloud once per token in 5 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const first = await weekProgressRoute(request("?uge=2026-47"));
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ year: 2026, week: 47, totals: { orders: 1, carriedOver: 1 } });
    expect((await weekProgressRoute(request("?uge=2026-47"))).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await weekProgressRoute(request("?uge=2026-99"))).status).toBe(400);
  });

  it("takes the current Copenhagen week without uge", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-22T23:30:00Z")); // Monday 00:30 in Copenhagen
    const body = await (await weekProgressRoute(request())).json();
    expect([body.year, body.week, body.weekStart]).toEqual([2026, 48, "2026-11-23"]);
  });
});
