// GET /api/station/week-progress?uge=YYYY-WW: this week's orders with their
// progress, for the station app's "Ugens produktion" widget. Without `uge`
// the current ISO week in Copenhagen time. Auth: the station's OptiCloud
// bearer token (lib/station/auth.ts); the proxy lets /api/station through.

import { NO_STORE, stationUser } from "@/lib/station/auth";
import { getWeekProgress } from "@/lib/station/week-progress";
import { parseWeekParam } from "@/lib/weekplan/week";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const user = await stationUser(request);
  if (user instanceof Response) return user;

  const uge = new URL(request.url).searchParams.get("uge");
  const week = uge == null || uge === "" ? null : parseWeekParam(uge);
  if (uge && !week) {
    return Response.json({ error: "invalid_week", hint: "uge=YYYY-WW" }, { status: 400, headers: NO_STORE });
  }
  try {
    return Response.json(await getWeekProgress(week), { headers: NO_STORE });
  } catch (error) {
    console.error("station week-progress failed:", error);
    return Response.json({ error: "query_failed" }, { status: 500, headers: NO_STORE });
  }
}
