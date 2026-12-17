"use client";

// Keeps a page that is left open on a wall screen in step with the data, for
// days: it replaces AutoRefresh from @optipeople/ui on the live pages. What
// AutoRefresh lacked on a screen nobody touches:
// - It called router.refresh() blind. When that request fails (network blip,
//   a 5xx from the host), Next.js falls back to a full browser navigation,
//   and with the network still down the browser's own error page stays on
//   screen with no script left to retry. Here the server is pinged first.
// - Nothing showed whether the numbers were fresh. Here a small label says
//   when they were read and turns orange when they are behind.
// - A soft refresh that never lands was never noticed. Here the page is
//   loaded again in full after ten refreshes in a row that did not land,
//   and every six hours.
// The decisions are in lib/live/refresh-policy.ts.

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { LIVE_INTERVAL_MS, isStale, nextLiveAction, serverAnswered } from "@/lib/live/refresh-policy";
import { formatClock } from "@/lib/time";

/** How often the page looks at its state; the policy decides what is due. */
const TICK_MS = 15_000;
const PING_TIMEOUT_MS = 10_000;

/** True when the server answers. Never throws. */
export async function pingServer(): Promise<boolean> {
  try {
    const res = await fetch("/api/ping", {
      cache: "no-store",
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    return serverAnswered(res.status);
  } catch {
    return serverAnswered(null);
  }
}

function pageVisible(): boolean {
  return document.visibilityState === "visible";
}

/**
 * Re-reads the page's server components every minute while it is on screen,
 * at once when the screen or the network comes back, and shows when the data
 * was read. Mount it only where the data moves.
 */
export function LiveRefresh({
  renderedAt,
  intervalMs = LIVE_INTERVAL_MS,
}: {
  /** When the server rendered this data (requestTime()), shown on screen. */
  renderedAt: number;
  intervalMs?: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [stale, setStale] = useState(false);
  // New data in: no longer stale (React's "adjust state when a prop
  // changes" pattern, so the label turns back at once).
  const [shown, setShown] = useState(renderedAt);
  if (shown !== renderedAt) {
    setShown(renderedAt);
    setStale(false);
  }

  const loadedAt = useRef(0);
  const receivedAt = useRef(0);
  const missedRefreshes = useRef(0);
  const lastAttemptAt = useRef(0);
  const pendingRef = useRef(false);
  const busy = useRef(false);

  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);

  // Fresh data has arrived whenever the server's render time changes.
  useEffect(() => {
    receivedAt.current = Date.now();
    missedRefreshes.current = 0;
  }, [renderedAt]);

  useEffect(() => {
    const start = Date.now();
    loadedAt.current = start;
    lastAttemptAt.current = start;
    if (!receivedAt.current) receivedAt.current = start;
    // A ping still out when the page goes away must not act on the next page.
    let cancelled = false;

    const tick = async (urgent: boolean) => {
      setStale(isStale(receivedAt.current, Date.now(), intervalMs));
      if (busy.current) return;
      const action = nextLiveAction({
        now: Date.now(),
        loadedAt: loadedAt.current,
        receivedAt: receivedAt.current,
        missedRefreshes: missedRefreshes.current,
        // Back on screen or back online: due at once.
        lastAttemptAt: urgent ? 0 : lastAttemptAt.current,
        visible: pageVisible(),
        online: navigator.onLine,
        pending: pendingRef.current,
        intervalMs,
      });
      if (action === "wait") return;
      busy.current = true;
      lastAttemptAt.current = Date.now();
      try {
        if (!(await pingServer()) || cancelled) return;
        if (action === "reload") {
          window.location.reload();
          return;
        }
        missedRefreshes.current += 1;
        startTransition(() => router.refresh());
      } finally {
        busy.current = false;
      }
    };

    const timer = window.setInterval(() => void tick(false), Math.min(TICK_MS, intervalMs));
    const onVisible = () => {
      if (pageVisible() && Date.now() - receivedAt.current >= intervalMs) void tick(true);
    };
    const onOnline = () => void tick(true);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [router, intervalMs]);

  // The browser clock is not read during render, so server and browser
  // render the same text; staleness is set by the ticks.
  const time = formatClock(renderedAt);

  return (
    <div
      role="status"
      aria-live="polite"
      // Bottom left: the chat button owns the bottom right. On a phone the
      // two do not fit side by side, so the label sits above the button's row.
      className={`pointer-events-none fixed bottom-3 left-3 z-40 max-sm:bottom-[76px]rounded-[var(--ds-radius-control)] border px-2.5 py-1 text-[12px] leading-[16px] shadow-sm print:hidden ${
        stale
          ? "border-[var(--ds-tag-orange-dark)] bg-[var(--ds-tag-orange-light)] text-[var(--ds-orange-text)]"
          : "border-[var(--ds-grey-light-02)] bg-[var(--ds-grey-light-01)] text-[var(--ds-grey-medium-05)]"
      }`}
    >
      {stale ? `Ikke opdateret siden ${time}` : `Opdateret ${time}`}
    </div>
  );
}

/**
 * What an error page's "Prøv igen" does: loads the page again in full. Not
 * the error boundary's own retry(): that re-fetches the segment from the
 * deployment the tab was loaded from (Vercel skew protection pins a tab's
 * server-component requests to it). After a deploy whose migration changed
 * a database function, that old code fails on the new data every time
 * (/kapacitet on 17 December: "Not a day: undefined" from the old rateText),
 * so only a full load, which goes to the live deployment, gets out of it.
 */
export function reloadPage(): void {
  window.location.reload();
}

/**
 * On an error page: loads the page again in full by itself every minute
 * while on screen and the server answers, so a wall screen does not stay on
 * an error after a short outage or a deploy (see reloadPage).
 */
export function AutoRetry({ intervalMs = LIVE_INTERVAL_MS }: { intervalMs?: number }) {
  useEffect(() => {
    let busy = false;
    let cancelled = false;
    const attempt = async () => {
      if (busy || !pageVisible() || !navigator.onLine) return;
      busy = true;
      try {
        if ((await pingServer()) && !cancelled) reloadPage();
      } finally {
        busy = false;
      }
    };
    const timer = window.setInterval(() => void attempt(), intervalMs);
    const onOnline = () => void attempt();
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("online", onOnline);
    };
  }, [intervalMs]);
  return null;
}

/**
 * On a page that stands in for another while the backend is away: loads
 * `href` again by itself every minute while on screen and the server answers.
 * The ping comes first for the same reason as in LiveRefresh: a navigation
 * that cannot reach the host leaves the browser's own error page on screen,
 * with no script left to try again.
 */
export function AutoReturn({ href, intervalMs = LIVE_INTERVAL_MS }: { href: string; intervalMs?: number }) {
  useEffect(() => {
    let busy = false;
    let cancelled = false;
    const go = async () => {
      if (busy || !pageVisible() || !navigator.onLine) return;
      busy = true;
      try {
        if ((await pingServer()) && !cancelled) window.location.assign(href);
      } finally {
        busy = false;
      }
    };
    const onTimer = () => void go();
    const timer = window.setInterval(onTimer, intervalMs);
    window.addEventListener("online", onTimer);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("online", onTimer);
    };
  }, [href, intervalMs]);
  return null;
}
