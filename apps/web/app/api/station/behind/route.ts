// GET /api/station/behind: where production is behind, last full ISO week and
// this week so far (Copenhagen), with the most critical orders, for the
// station app's "Bagud" widget. Auth: the station's OptiCloud bearer token
// (lib/station/auth.ts); the proxy lets /api/station through.

import { NO_STORE, stationUser } from "@/lib/station/auth";
import { getBehind } from "@/lib/station/behind";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const user = await stationUser(request);
  if (user instanceof Response) return user;
  try {
    return Response.json(await getBehind(), { headers: NO_STORE });
  } catch (error) {
    console.error("station behind failed:", error);
    return Response.json({ error: "query_failed" }, { status: 500, headers: NO_STORE });
  }
}
