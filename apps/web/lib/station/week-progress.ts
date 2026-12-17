// This week's orders with their progress, for the station app's "Ugens
// produktion" widget (GET /api/station/week-progress). Production week =
// delivery week, as on /kapacitet: the orders come from rpt.capacity_weeks for
// one week (started, unfinished orders due earlier carried in), plus the
// orders packed in the week whatever their delivery week, so they show at 100%.
//
// The station has no portal login, so this runs as service. rpt.capacity_weeks
// checks app.has_role, which is false without claims; the transaction sets a
// viewer claim for this deployment's own account (app.instance) first. That
// only satisfies the function's role check: withService runs as the
// connection's own role either way.

import { withService } from "@/lib/db";
import { rows } from "@/lib/reports/shared";
import { addDays, dayKey } from "@/lib/time";
import { mondayOf, weekOfDay, type PlanWeek } from "@/lib/weekplan/week";

export type WeekOrderStatus = "not_started" | "in_progress" | "packed";

export interface WeekOrder {
  orderNo: string;
  customer: string | null;
  /** Monday of the delivery week, yyyy-MM-dd; null when the order has none. */
  deliveryDate: string | null;
  elements: number;
  finished: number;
  remaining: number;
  /** 0-100, rounded down, so 100 only when everything is finished. */
  percent: number;
  status: WeekOrderStatus;
  /** Due before this week and carried into it. */
  carriedOver: boolean;
  currentStations: number[];
  lastScanAt: string | null;
}

export interface WeekProgress {
  year: number;
  week: number;
  weekStart: string;
  weekEnd: string;
  generatedAt: string;
  totals: { orders: number; elements: number; finished: number; packedOrders: number };
  orders: WeekOrder[];
}

interface CapacityOrder {
  orderNo: string;
  name: string | null;
  deliveryDate: string | null;
  elements: number;
  finishedElements: number;
}

interface CoreOrder {
  orderNo: string;
  customer: string | null;
  deliveryDate: string | null;
  status: "in_progress" | "packed";
  elements: number;
  currentStationNos: number[] | null;
  lastScanAt: string | null;
  packedInWeek: boolean;
}

const SET_CLAIMS_SQL = `
  select set_config('request.jwt.claims',
                    jsonb_build_object('account_id', i.account_id, 'role', 'viewer')::text,
                    true)
    from app.instance i`;

// The core rows of the listed orders, and of every order packed in the week.
const CORE_SQL = `
  select o.order_no::text as order_no,
         nullif(btrim(o.customer), '') as customer,
         case when o.delivery_week is not null and o.delivery_year between 2000 and 2100
              then to_date(o.delivery_year::text || '-' || lpad(o.delivery_week::text, 2, '0'), 'IYYY-IW')
         end as delivery_date,
         o.status,
         greatest(coalesce(o.elements_expected, o.elements_packed), 0) as elements,
         o.current_station_nos,
         o.last_scan_at,
         o.status = 'packed' and o.packed_local_day between $2::date and $3::date as packed_in_week
    from core.orders o
   where o.order_no::text = any($1::text[])
      or (o.status = 'packed' and o.packed_local_day between $2::date and $3::date)`;

export async function getWeekProgress(week: PlanWeek | null, now: number = Date.now()): Promise<WeekProgress> {
  const today = dayKey(now);
  const w = week ?? weekOfDay(today);
  const weekStart = mondayOf(w);
  const weekEnd = addDays(weekStart, 6);

  const { listed, core } = await withService(async (db) => {
    await db.query(SET_CLAIMS_SQL);
    const [row] = await rows<{ result: { orders: CapacityOrder[] } }>(
      db,
      "select rpt.capacity_weeks($1::date, 1, $2::date) as result",
      [weekStart, today]
    );
    const listed = row?.result.orders ?? [];
    const core = await rows<CoreOrder>(db, CORE_SQL, [listed.map((o) => o.orderNo), weekStart, weekEnd]);
    return { listed, core };
  });

  const coreByNo = new Map(core.map((c) => [c.orderNo, c]));
  const orders: WeekOrder[] = listed.map((o) => {
    const c = coreByNo.get(o.orderNo);
    coreByNo.delete(o.orderNo);
    return toOrder(
      o.orderNo,
      o.name,
      o.deliveryDate,
      o.elements,
      o.finishedElements,
      c?.status ?? null,
      c,
      weekStart
    );
  });
  // Packed in the week but due in another one: not in the capacity rows.
  for (const c of coreByNo.values()) {
    if (!c.packedInWeek) continue;
    orders.push(toOrder(c.orderNo, c.customer, c.deliveryDate, c.elements, c.elements, "packed", c, weekStart));
  }

  orders.sort(
    (a, b) =>
      Number(b.carriedOver) - Number(a.carriedOver) ||
      (a.deliveryDate ?? "9999").localeCompare(b.deliveryDate ?? "9999") ||
      compareOrderNo(a.orderNo, b.orderNo)
  );

  return {
    year: w.year,
    week: w.week,
    weekStart,
    weekEnd,
    generatedAt: new Date(now).toISOString(),
    totals: {
      orders: orders.length,
      elements: orders.reduce((s, o) => s + o.elements, 0),
      finished: orders.reduce((s, o) => s + o.finished, 0),
      packedOrders: orders.filter((o) => o.status === "packed").length,
    },
    orders,
  };
}

function toOrder(
  orderNo: string,
  customer: string | null,
  deliveryDate: string | null,
  elements: number,
  finished: number,
  coreStatus: CoreOrder["status"] | null,
  core: CoreOrder | undefined,
  weekStart: string
): WeekOrder {
  const status: WeekOrderStatus = coreStatus ?? "not_started";
  const percent =
    status === "packed" ? 100 : elements > 0 ? Math.min(100, Math.floor((finished * 100) / elements)) : 0;
  return {
    orderNo,
    customer,
    deliveryDate,
    elements,
    finished,
    remaining: Math.max(0, elements - finished),
    percent,
    status,
    carriedOver: deliveryDate != null && deliveryDate < weekStart,
    currentStations: status === "packed" ? [] : (core?.currentStationNos ?? []),
    lastScanAt: core?.lastScanAt ?? null,
  };
}

function compareOrderNo(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.localeCompare(b);
}
