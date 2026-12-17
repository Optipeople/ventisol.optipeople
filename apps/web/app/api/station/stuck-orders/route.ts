// GET /api/station/stuck-orders?hours=24: orders not packed that have sat at
// one station or machine for longer than `hours` (default 24), longest first,
// for the station app's "Fastlåste ordrer" widget. Rules in
// lib/station/stuck-orders.ts. Auth: the station's OptiCloud bearer token
// (lib/station/auth.ts); the proxy lets /api/station through.

import { NO_STORE, stationUser } from "@/lib/station/auth";
import { getStuckOrders } from "@/lib/station/stuck-orders";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const user = await stationUser(request);
  if (user instanceof Response) return user;

  const raw = new URL(request.url).searchParams.get("hours");
  const hours = raw == null || raw === "" ? 24 : Number(raw);
  if (!Number.isFinite(hours) || hours < 0 || hours > 24 * 365) {
    return Response.json({ error: "invalid_hours", hint: "hours=24" }, { status: 400, headers: NO_STORE });
  }
  try {
    const rows = await getStuckOrders({ thresholdHours: hours });
    return Response.json(
      rows.map((r) => ({
        orderNo: r.orderNo,
        customer: r.customer ?? undefined,
        caseName: r.caseName ?? undefined,
        stationNo: r.stationNo,
        stationName: r.stationName,
        kind: r.kind,
        state: r.state,
        since: r.since,
        arrivedAt: r.arrivedAt,
        hoursStuck: r.hoursStuck,
        elements: r.elements,
      })),
      { headers: NO_STORE }
    );
  } catch (error) {
    console.error("station stuck-orders failed:", error);
    return Response.json({ error: "query_failed" }, { status: 500, headers: NO_STORE });
  }
}
