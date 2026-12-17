// The station app's own check for /api/station/*: `Authorization: Bearer
// <OptiCloud access token>`, the token the station got when it signed in to
// OptiCloud. Validated with GetCurrentUser and the portal's tenant rule
// (isAllowedUser: a Ventisol user or a super administrator). No portal role
// is needed. A valid answer is kept in memory for 5 minutes, keyed by the
// SHA-256 of the token, so a station polling every minute does not ask
// OptiCloud every time. Refusals are never cached.

import { createHash } from "node:crypto";
import { fetchCurrentUser, isAllowedUser, type SessionUser } from "@/lib/auth";

const TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 500;

const cache = new Map<string, { user: SessionUser; until: number }>();

/** For tests. */
export function clearStationAuthCache(): void {
  cache.clear();
}

/** The user behind the request, or the response to send (401, or 503 when OptiCloud cannot be reached). */
export async function stationUser(request: Request): Promise<SessionUser | Response> {
  const header = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!m) return unauthorized();
  const key = createHash("sha256").update(m[1], "utf8").digest("hex");
  const now = Date.now();

  const hit = cache.get(key);
  if (hit && hit.until > now) return hit.user;
  cache.delete(key);

  let result: Awaited<ReturnType<typeof fetchCurrentUser>>;
  try {
    result = await fetchCurrentUser(m[1]);
  } catch (error) {
    console.error("station auth: OptiCloud could not be asked:", error);
    return Response.json({ error: "auth_unavailable" }, { status: 503, headers: NO_STORE });
  }
  if (result.status !== "ok" || !isAllowedUser(result.user)) return unauthorized();

  if (cache.size >= MAX_ENTRIES) {
    for (const [k, v] of cache) if (v.until <= now) cache.delete(k);
    if (cache.size >= MAX_ENTRIES) cache.clear();
  }
  cache.set(key, { user: result.user, until: now + TTL_MS });
  return result.user;
}

export const NO_STORE = { "Cache-Control": "no-store" };

function unauthorized(): Response {
  return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
}
