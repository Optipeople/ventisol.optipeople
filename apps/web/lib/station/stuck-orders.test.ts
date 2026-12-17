// Fastlåste ordrer (lib/station/stuck-orders.ts) on the shared scenario:
// October's packed orders and IN_PROGRESS_ORDERS at NOW (16 Nov 12:00 CET).
//   50006  element 1 out of Station 10 at 07:40, element 2 In at Station 20 since 11:00
//   50007  out of Station 10 at 08:30
//   50008  In at Station 10 on 10 Nov 07:00, never Out (stale missing scan-out)

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import { IN_PROGRESS_ORDERS, NOW, seedConfig, seedOctober } from "@/lib/reports/test-support";
import { getStuckOrders, listStuckOrders } from "./stuck-orders";

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await db.reset();
  await seedConfig(db);
  await seedOctober(db, IN_PROGRESS_ORDERS);
});
afterAll(() => db.close());

const keys = (rows: { orderNo: number; stationNo: number | null }[]) => rows.map((r) => `${r.orderNo}@${r.stationNo}`);

describe("stuck orders", () => {
  it("default 24 h: the In never scanned Out, even past the 36 h stale point; packed orders never", async () => {
    const rows = await getStuckOrders({ now: NOW });
    expect(rows).toEqual([
      {
        orderNo: 50008,
        customer: null,
        caseName: null,
        stationNo: 1,
        stationName: "Station 10",
        kind: "assembly",
        state: "no_scan_out",
        since: "2026-11-10T06:00:00.000Z",
        arrivedAt: "2026-11-10T06:00:00.000Z",
        hoursStuck: 149,
        elements: 1,
      },
    ]);
  });

  it("a lower threshold takes the open pass; scanned-Out elements only with includeWaiting, longest first", async () => {
    const held = await listStuckOrders(testClaims("viewer"), { now: NOW, thresholdHours: 1 });
    expect(keys(held)).toEqual(["50008@1", "50006@2"]);
    expect(held[1]).toMatchObject({ state: "in_progress", hoursStuck: 1, customer: "Hansen Byg", stationName: "Station 20" });

    const all = await getStuckOrders({ now: NOW, thresholdHours: 1, includeWaiting: true });
    expect(keys(all)).toEqual(["50008@1", "50006@1", "50007@1", "50006@2"]);
    expect(all[1]).toMatchObject({ state: "waiting", hoursStuck: 4.3 });
  });

  it("newer activity of the order at the station resets the clock", async () => {
    expect(keys(await getStuckOrders({ now: NOW, thresholdHours: 2 }))).toEqual(["50008@1"]);
    expect(keys(await getStuckOrders({ now: NOW, thresholdHours: 0.5 }))).toEqual(["50008@1", "50006@2"]);
  });

  it("an order at a machine step with no station pass is listed at that machine", async () => {
    await db.withService(async (tx) => {
      await tx.query(
        `insert into config.stations (station_no, name, kind, sort_order) values (904, 'KMW Buffer', 'buffer', -10)
         on conflict (station_no) do nothing`
      );
      await tx.query("delete from core.station_intervals where order_no = 50008");
      await tx.query("update core.orders set current_step = 'buffer' where order_no = 50008");
      await tx.query(
        "update core.order_steps set is_open = true, start_at = '2026-11-12T08:00:00Z' where order_no = 50008 and step = 'buffer'"
      );
    });
    const rows = await getStuckOrders({ now: NOW });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      orderNo: 50008,
      stationNo: 904,
      stationName: "KMW Buffer",
      kind: "buffer",
      state: "machine",
      arrivedAt: "2026-11-12T08:00:00.000Z",
      elements: null,
    });
  });
});
