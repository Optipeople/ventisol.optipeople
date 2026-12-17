// Manual order events end to end on PGlite: the write as the user (row level
// security, audit), the re-derive (applyManualEventChanges) from raw.scans,
// and what the station's Fastlåste ordrer and the portal read afterwards.
//   58001  In at Station 10 three days ago, never Out (stuck: no scan-out)
//   58002  In at Station 10 two days ago, never Out

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import { applyManualEventChanges, rebuildAll } from "@/lib/readmodel";
import { getStuckOrders } from "@/lib/station/stuck-orders";
import { getManualStates, listMoveTargets, setManualEvent, undoManualEvent } from "./index";

let db: TestDb;
const DAY = 86_400_000;
const query = <T>(sql: string, params: unknown[] = []) => db.withService((q) => q.query<T>(sql, params));

async function scanIn(id: string, orderNo: number, time: number) {
  await query(
    `insert into raw.scans (scan_id, barcode, order_no, position, sub_position, piece, station, station_no,
                            station_kind, direction, scan_time, duration_sec, device)
     values ($1, $2, $3, 1, 1, 1, 'Station 10', 1, 'Assembly', 'In', $4, null, 'PC')`,
    [id, `0${orderNo}010101`, orderNo, new Date(time).toISOString()]
  );
}

beforeAll(async () => {
  db = await createTestDb();
}, 120_000);
beforeEach(async () => {
  await db.reset();
  await query(
    `insert into config.stations (station_no, name, kind, sort_order) values
       (1, 'Station 10', 'assembly', 10), (7, 'Pakning', 'packing', 70)`
  );
  await scanIn("a", 58001, Date.now() - 3 * DAY);
  await scanIn("b", 58002, Date.now() - 2 * DAY);
  await rebuildAll(Date.now(), { restart: true });
});
afterAll(() => db?.close());

const planner = testClaims("planner");

async function order(no: number) {
  const rows = await query<{
    status: string;
    packed_source: string | null;
    manual_status: string | null;
    current_step: string | null;
    current_station_nos: number[];
  }>(
    "select status, packed_source, manual_status, current_step, current_station_nos from core.orders where order_no = $1",
    [no]
  );
  return rows[0];
}

async function set(no: number, kind: "packed" | "cancelled" | "moved", target?: string) {
  const r = await setManualEvent(planner, { orderNo: no, kind, target, note: "Afsendt i uge 51" }, "Planlægger P");
  expect(r).toMatchObject({ ok: true, orderNo: no });
  await applyManualEventChanges([no], Date.now());
}

const stuckNow = () => getStuckOrders({ now: Date.now() + 1000, thresholdHours: 0 }, { reliableFrom: 0 });

describe("manual order events", () => {
  it("a viewer cannot set one", async () => {
    const r = await setManualEvent(testClaims("viewer"), { orderNo: 58001, kind: "packed" }, null);
    expect(r.ok).toBe(false);
  });

  it("packed: the order is packed (manual) and out of Fastlåste ordrer; undo brings it back", async () => {
    expect((await stuckNow()).some((r) => r.orderNo === 58001)).toBe(true);
    await set(58001, "packed");
    expect(await order(58001)).toMatchObject({ status: "packed", packed_source: "manual", manual_status: "packed" });
    expect((await stuckNow()).some((r) => r.orderNo === 58001)).toBe(false);

    const state = (await getManualStates(planner, [58001])).get(58001);
    expect(state?.status).toMatchObject({ kind: "packed", note: "Afsendt i uge 51", createdByName: "Planlægger P" });

    expect((await undoManualEvent(planner, state!.status!.id, "Planlægger P")).ok).toBe(true);
    await applyManualEventChanges([58001], Date.now());
    expect(await order(58001)).toMatchObject({ status: "in_progress", manual_status: null });
    // Undone, not deleted: who set and who removed it stay on record.
    const kept = await query<{ undone_by: string }>("select undone_by from app.order_manual_events where order_no = 58001");
    expect(kept).toEqual([{ undone_by: "test-planner" }]);
    expect((await undoManualEvent(planner, state!.status!.id, null)).ok).toBe(false);
  });

  it("re-derives only the marked order, not every order in progress (the button waits on it)", async () => {
    const before = await query<{ computed_at: Date }>("select computed_at from core.orders where order_no = 58002");
    await set(58001, "packed");
    const after = await query<{ computed_at: Date }>("select computed_at from core.orders where order_no = 58002");
    expect(after[0].computed_at.getTime()).toBe(before[0].computed_at.getTime());
  });

  it("an order neither scanned nor on a production list is refused", async () => {
    const r = await setManualEvent(planner, { orderNo: 58999, kind: "packed" }, null);
    expect(r).toMatchObject({ ok: false });
  });

  it("cancelled: its own status, in no stuck list", async () => {
    await set(58002, "cancelled");
    expect(await order(58002)).toMatchObject({ status: "cancelled", manual_status: "cancelled", current_step: null });
    expect((await stuckNow()).some((r) => r.orderNo === 58002)).toBe(false);
  });

  it("moved: at the chosen station since the move, flagged manual, a later scan takes over", async () => {
    const targets = await listMoveTargets(planner);
    expect(targets.map((t) => t.value)).toContain("packing:7");
    expect((await setManualEvent(planner, { orderNo: 58001, kind: "moved", target: "packing:99" }, null)).ok).toBe(false);

    await set(58001, "moved", "packing:7");
    expect(await order(58001)).toMatchObject({ status: "in_progress", current_step: "packing", current_station_nos: [7] });
    const rows = (await stuckNow()).filter((r) => r.orderNo === 58001);
    expect(rows).toEqual([expect.objectContaining({ stationNo: 7, stationName: "Pakning", manual: true })]);
    const state = (await getManualStates(planner, [58001])).get(58001);
    expect(state?.move).toMatchObject({ kind: "moved", targetLabel: "Pakning" });
  });
});
