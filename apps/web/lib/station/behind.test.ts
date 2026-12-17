// GET /api/station/behind (app/api/station/behind/route.ts) and lib/station/behind.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as behindRoute } from "@/app/api/station/behind/route";
import { createTestDb, TEST_ACCOUNT_ID, type TestDb } from "@/lib/db/testing";
import { IN_PROGRESS_ORDERS, NOW, seedConfig, seedOctober } from "@/lib/reports/test-support";
import { clearStationAuthCache } from "./auth";
import { daysLate, getBehind, overCapacity, remainingCapacity } from "./behind";

const DAY = 86_400_000;
const TOKEN = "station-token";
const request = (authorization: string | null = `Bearer ${TOKEN}`) =>
  new Request("https://ventisol.optipeople.dk/api/station/behind", {
    headers: authorization === null ? {} : { authorization },
  });

const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
  const auth = new Headers(init?.headers).get("authorization");
  if (auth === `Bearer ${TOKEN}`) {
    return Response.json({ data: { id: "u1", email: "station@ventisol.dk", accountId: TEST_ACCOUNT_ID } });
  }
  return new Response(null, { status: 401 });
});

describe("the pure pieces", () => {
  it("is over capacity only with a capacity figure below the load", () => {
    expect(overCapacity(10, 9.5)).toBe(true);
    expect(overCapacity(10, 10)).toBe(false);
    expect(overCapacity(10, null)).toBe(false);
  });

  it("scales capacity by the shift time left", () => {
    expect(remainingCapacity(100, 1000, 250)).toBe(25);
    expect(remainingCapacity(100, 1000, 2000)).toBe(100);
    expect(remainingCapacity(100, 1000, -5)).toBe(0);
    expect(remainingCapacity(null, 1000, 250)).toBeNull();
    expect(remainingCapacity(100, 0, 0)).toBeNull();
  });

  it("counts days late from the deadline, at least 1 once passed", () => {
    const due = "2026-11-16T00:00:00.000Z";
    expect(daysLate(due, Date.parse(due) - 1)).toBeNull();
    expect(daysLate(due, Date.parse(due))).toBe(1);
    expect(daysLate(due, Date.parse(due) + 1.5 * DAY)).toBe(2);
    expect(daysLate(null, 0)).toBeNull();
  });
});

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await db.reset();
  await seedConfig(db);
  await seedOctober(db, IN_PROGRESS_ORDERS);
  // 60001: planned for week 46 (last week at NOW), never scanned: missed.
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
      [JSON.stringify([list(50006, 45, 2), list(60001, 46, 3)])]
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

describe("getBehind", () => {
  it("gives last week's plan against what was made, and this week's late and carried-over orders", async () => {
    const b = await getBehind(NOW, { reliableFrom: 0 });
    expect(b.lastWeek).toMatchObject({
      year: 2026,
      week: 46,
      weekStart: "2026-11-09",
      weekEnd: "2026-11-15",
      reliable: true,
      plannedOrders: 1,
      plannedElements: 3,
      missedOrders: 1,
    });
    expect(b.lastWeek.behind).toBe(b.lastWeek.finishedElements < 3);
    expect(b.thisWeek).toMatchObject({ year: 2026, week: 47, weekStart: "2026-11-16", weekEnd: "2026-11-22", carriedOver: 1 });
    expect(b.thisWeek.late).toBeGreaterThanOrEqual(1);
    // 50006, due week 45, is late, carried over, and listed first.
    expect(b.orders[0]).toMatchObject({
      orderNo: "50006",
      customer: "Hansen Byg",
      state: "late",
      deliveryWeek: 45,
      elements: 2,
      remaining: 1,
      percent: 50,
      carriedOver: true,
    });
    expect(b.orders[0].daysLate).toBeGreaterThanOrEqual(1);
    expect(b.ordersTotal).toBe(b.orders.length);
    expect(b.leftOutUnreliable).toBe(0);
    // Late, then at risk, then carried over.
    const rank = { late: 0, at_risk: 1, carried_over: 2 };
    const ranks = b.orders.map((o) => rank[o.state]);
    expect(ranks).toEqual([...ranks].sort());
  });

  it("leaves out late and at-risk orders last scanned before RELIABLE_DATA_FROM, and flags the weeks", async () => {
    const all = await getBehind(NOW, { reliableFrom: 0 });
    const b = await getBehind(NOW);
    expect(b.reliableFrom).toBe("2026-12-03T00:00:00.000Z");
    expect(b.orders).toEqual([]);
    expect(b.thisWeek.late + b.thisWeek.atRisk).toBe(0);
    expect(b.leftOutUnreliable).toBe(all.thisWeek.late + all.thisWeek.atRisk);
    expect([b.lastWeek.reliable, b.thisWeek.reliable, b.capacityEstimated]).toEqual([false, false, false]);
  });
});

describe("the behind route", () => {
  it("refuses a missing or unknown token", async () => {
    for (const auth of [null, "", "Bearer wrong"]) expect((await behindRoute(request(auth))).status).toBe(401);
  });

  it("answers with both weeks", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const res = await behindRoute(request());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect([body.lastWeek.week, body.thisWeek.week]).toEqual([46, 47]);
  });
});
