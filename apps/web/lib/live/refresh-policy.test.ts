import { describe, expect, it } from "vitest";
import {
  LIVE_INTERVAL_MS,
  MAX_PAGE_AGE_MS,
  isStale,
  nextLiveAction,
  serverAnswered,
  type LiveState,
} from "./refresh-policy";

const MIN = LIVE_INTERVAL_MS;
const T0 = 1_800_000_000_000;

function state(over: Partial<LiveState> = {}): LiveState {
  return {
    now: T0,
    loadedAt: T0,
    receivedAt: T0,
    missedRefreshes: 0,
    lastAttemptAt: T0,
    visible: true,
    online: true,
    pending: false,
    ...over,
  };
}

describe("nextLiveAction", () => {
  it("waits inside the interval", () => {
    expect(nextLiveAction(state({ now: T0 + 30_000 }))).toBe("wait");
  });

  it("refreshes once the interval has passed, also when the timer fires a little early", () => {
    expect(nextLiveAction(state({ now: T0 + MIN }))).toBe("refresh");
    expect(nextLiveAction(state({ now: T0 + MIN - 500 }))).toBe("refresh");
  });

  it("waits while hidden, offline or already refreshing", () => {
    const due = { now: T0 + 2 * MIN };
    expect(nextLiveAction(state({ ...due, visible: false }))).toBe("wait");
    expect(nextLiveAction(state({ ...due, online: false }))).toBe("wait");
    expect(nextLiveAction(state({ ...due, pending: true }))).toBe("wait");
  });

  it("keeps trying after failed rounds: a failure does not stop the polling", () => {
    // Last data 5 minutes ago, last attempt a minute ago: try again.
    expect(nextLiveAction(state({ now: T0 + 5 * MIN, lastAttemptAt: T0 + 4 * MIN }))).toBe("refresh");
  });

  it("loads the whole page again when soft refreshes stop landing", () => {
    expect(nextLiveAction(state({ now: T0 + 10 * MIN, lastAttemptAt: T0 + 10 * MIN, missedRefreshes: 10 }))).toBe("reload");
    expect(nextLiveAction(state({ now: T0 + 10 * MIN, lastAttemptAt: T0 + 9 * MIN, missedRefreshes: 9 }))).toBe("refresh");
  });

  it("refreshes, not reloads, a tab back after a long time hidden", () => {
    expect(nextLiveAction(state({ now: T0 + 60 * MIN, lastAttemptAt: 0 }))).toBe("refresh");
  });

  it("loads the whole page again after a long time open", () => {
    const now = T0 + MAX_PAGE_AGE_MS;
    expect(nextLiveAction(state({ now, receivedAt: now - 1000, lastAttemptAt: now - 1000 }))).toBe("reload");
  });
});

describe("isStale", () => {
  it("is fresh for three rounds, stale after", () => {
    expect(isStale(T0, T0 + 3 * MIN)).toBe(false);
    expect(isStale(T0, T0 + 3 * MIN + 1)).toBe(true);
  });
});

describe("serverAnswered", () => {
  it("counts answers below 500, also a 401", () => {
    expect(serverAnswered(204)).toBe(true);
    expect(serverAnswered(401)).toBe(true);
    expect(serverAnswered(502)).toBe(false);
    expect(serverAnswered(null)).toBe(false);
  });
});
