// GET /api/station/week-kpis: factory-wide KPIs for last week and this week
// so far, each with its change, for the station app's "Ugens nøgletal" widget
// (lib/station/week-kpis.ts). Auth: the station's OptiCloud bearer token
// (lib/station/auth.ts); the proxy lets /api/station through.

import { NO_STORE, stationUser } from "@/lib/station/auth";
import { getWeekKpis } from "@/lib/station/week-kpis";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const user = await stationUser(request);
  if (user instanceof Response) return user;
  try {
    return Response.json(await getWeekKpis(), { headers: NO_STORE });
  } catch (error) {
    console.error("station week-kpis failed:", error);
    return Response.json({ error: "query_failed" }, { status: 500, headers: NO_STORE });
  }
}
