// GET /api/station/machine-efficiency?station=901: one machine's availability
// and production today, for the station app's "Maskineffektivitet" widget.
// Schirmer 901, KMW Svejser 902, KMW Buffer 904 (any machine or buffer
// station). Auth: the station's OptiCloud bearer token (lib/station/auth.ts);
// the proxy lets /api/station through.

import { NO_STORE, stationUser } from "@/lib/station/auth";
import { getMachineEfficiency } from "@/lib/station/machine-efficiency";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const user = await stationUser(request);
  if (user instanceof Response) return user;

  const station = new URL(request.url).searchParams.get("station") ?? "";
  const stationNo = /^\d{1,9}$/.test(station) ? Number(station) : null;
  if (stationNo == null) {
    return Response.json({ error: "invalid_station", hint: "station=901" }, { status: 400, headers: NO_STORE });
  }
  try {
    const result = await getMachineEfficiency(stationNo);
    if (!result) {
      return Response.json({ error: "unknown_station", hint: "station=901" }, { status: 400, headers: NO_STORE });
    }
    return Response.json(result, { headers: NO_STORE });
  } catch (error) {
    console.error("station machine-efficiency failed:", error);
    return Response.json({ error: "query_failed" }, { status: 500, headers: NO_STORE });
  }
}
