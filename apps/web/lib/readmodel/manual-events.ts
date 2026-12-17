// The read model's side of app.order_manual_events: the standing (not undone)
// events of the orders being derived, and the orders that have any. What
// derive makes of them: docs/read-model.md §4, Manual events.

import type { Db } from "@/lib/db";
import { MIN_REAL_ORDER_NO, type ManualOrderEvent, type StepKey } from "@/lib/derive";

/** The standing manual events of these orders, oldest first, for deriveOrders. */
export async function loadOrderManualEvents(db: Db, orderNos: number[]): Promise<ManualOrderEvent[]> {
  const real = orderNos.filter((no) => no >= MIN_REAL_ORDER_NO);
  if (real.length === 0) return [];
  const rows = await db.query<{
    order_no: number;
    kind: ManualOrderEvent["kind"];
    step: StepKey | null;
    station_no: number | null;
    created_at: Date;
  }>(
    `select order_no, kind, step, station_no, created_at
       from app.order_manual_events
      where order_no = any($1::int[]) and undone_at is null
      order by created_at, id`,
    [real]
  );
  return rows.map((r) => ({
    orderNo: r.order_no,
    kind: r.kind,
    at: r.created_at.getTime(),
    step: r.step,
    stationNo: r.station_no,
  }));
}

/** Orders with a standing manual event: they get a core.orders row even with no scan. */
export async function manualOrderNos(db: Db): Promise<number[]> {
  const rows = await db.query<{ order_no: number }>(
    `select distinct order_no from app.order_manual_events
      where undone_at is null and order_no >= $1 order by order_no`,
    [MIN_REAL_ORDER_NO]
  );
  return rows.map((r) => r.order_no);
}
