// When a live page (one left open on a wall screen for days) re-reads its
// data. Plain functions, no browser or framework: the client component in
// components/live asks these on every tick and does what they say.
//
// Every time here is the browser's own clock (Date.now() in the browser).
// The server's render time is only shown, never compared with, because a
// screen PC whose clock is a few minutes off would otherwise look stale for
// good.

/** How often a live page re-reads its data. */
export const LIVE_INTERVAL_MS = 60_000;

/** Shown as out of date after this many missed rounds. */
export const STALE_AFTER_ROUNDS = 3;

/**
 * This many soft refreshes in a row were sent while the server answered and
 * none landed: something in the page is stuck, so the whole page is loaded
 * again. Counted in refreshes sent, not in time, so a tab that was hidden or
 * offline for a while gets a soft refresh when it comes back, not a reload.
 */
export const RELOAD_AFTER_ROUNDS = 10;

/**
 * A page open longer than this is loaded again from scratch, so a screen
 * that runs for days picks up new deployments and starts with clean memory.
 */
export const MAX_PAGE_AGE_MS = 6 * 60 * 60_000;

export type LiveState = {
  /** Now, browser clock. */
  now: number;
  /** When this page was loaded in the browser. */
  loadedAt: number;
  /** When the browser last received fresh data from the server. */
  receivedAt: number;
  /** Soft refreshes sent (server answered the ping) since data last arrived. */
  missedRefreshes: number;
  /** When a refresh was last started. */
  lastAttemptAt: number;
  /** The page is on screen (document.visibilityState). */
  visible: boolean;
  /** The browser believes it has a network (navigator.onLine). */
  online: boolean;
  /** A refresh is still running. */
  pending: boolean;
  intervalMs?: number;
};

/**
 * wait: nothing now. refresh: re-read the data in place. reload: load the
 * whole page again. Both refresh and reload are only done once the server
 * has answered a ping: a failed refresh makes Next.js fall back to a full
 * browser navigation, and with the network down that leaves the browser's
 * own error page on screen with nothing left to retry.
 */
export type LiveAction = "wait" | "refresh" | "reload";

export function nextLiveAction(s: LiveState): LiveAction {
  const interval = s.intervalMs ?? LIVE_INTERVAL_MS;
  if (!s.visible || !s.online || s.pending) return "wait";
  if (s.now - s.loadedAt >= MAX_PAGE_AGE_MS) return "reload";
  if (s.missedRefreshes >= RELOAD_AFTER_ROUNDS) return "reload";
  // A second early, so a timer that fires a little soon still counts.
  if (s.now - s.lastAttemptAt >= interval - 1000) return "refresh";
  return "wait";
}

/** The data on screen is older than it should be. */
export function isStale(receivedAt: number, now: number, intervalMs: number = LIVE_INTERVAL_MS): boolean {
  return now - receivedAt > STALE_AFTER_ROUNDS * intervalMs;
}

/**
 * The ping's answer means the server can be reached. Any answer below 500
 * counts: a 401 means the session is gone, and a refresh is what takes the
 * screen to the login then. A 5xx or no answer at all means try later.
 */
export function serverAnswered(status: number | null): boolean {
  return status !== null && status < 500;
}
