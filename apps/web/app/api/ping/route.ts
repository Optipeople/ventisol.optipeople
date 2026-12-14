// GET /api/ping: answers 204 and nothing else. A live page asks it before it
// refreshes, so it only refreshes when the server can be reached (see
// lib/live/refresh-policy.ts). Behind the proxy like every /api route: with
// no session cookie it answers 401, which the page also takes as an answer.

export const dynamic = "force-dynamic";

export function GET() {
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
