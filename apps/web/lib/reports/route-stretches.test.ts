import { describe, expect, it } from "vitest";
import { passStretch, stationWorkSpans, waitStretch } from "./route-stretches";

type Pass = Parameters<typeof stationWorkSpans>[0][number];

const pass = (p: Partial<Pass> & Pick<Pass, "startAt">): Pass => ({
  barcode: "5907000101",
  stationKind: "assembly",
  stationName: "Station 20",
  status: "done",
  endAt: null,
  isCheckout: false,
  ...p,
});

const NOW = Date.parse("2026-12-18T08:00:00Z");

describe("stationWorkSpans", () => {
  it("gives two passes two days apart as two stretches (order 59070)", () => {
    const intervals = [
      pass({ startAt: "2026-12-15T12:20:00.000Z", endAt: "2026-12-15T12:31:00.000Z" }),
      pass({ stationName: "Station 40", startAt: "2026-12-17T13:12:00.000Z", endAt: "2026-12-17T13:27:00.000Z" }),
      pass({ stationKind: "packing", stationName: "Pakning", startAt: "2026-12-17T14:00:00.000Z", endAt: "2026-12-17T14:00:00.000Z", isCheckout: true }),
    ];
    expect(stationWorkSpans(intervals, "assembly", NOW)).toEqual([
      { startAt: "2026-12-15T12:20:00.000Z", endAt: "2026-12-15T12:31:00.000Z", label: "Station 20" },
      { startAt: "2026-12-17T13:12:00.000Z", endAt: "2026-12-17T13:27:00.000Z", label: "Station 40" },
    ]);
    // Check-outs only: Pakning is one piece.
    expect(stationWorkSpans(intervals, "packing", NOW)).toBeNull();
  });

  it("merges passes that overlap or touch, and names their stations once", () => {
    const intervals = [
      pass({ barcode: "b", stationName: "Station 30", startAt: "2026-12-15T08:10:00.000Z", endAt: "2026-12-15T08:40:00.000Z" }),
      pass({ barcode: "a", startAt: "2026-12-15T08:00:00.000Z", endAt: "2026-12-15T08:20:00.000Z" }),
      pass({ barcode: "c", startAt: "2026-12-15T08:40:00.000Z", endAt: "2026-12-15T08:50:00.000Z" }),
      pass({ barcode: "a", stationName: "Station 40", startAt: "2026-12-15T09:00:00.000Z", endAt: "2026-12-15T09:05:00.000Z" }),
    ];
    expect(stationWorkSpans(intervals, "assembly", NOW)).toEqual([
      { startAt: "2026-12-15T08:00:00.000Z", endAt: "2026-12-15T08:50:00.000Z", label: "Station 20, Station 30" },
      { startAt: "2026-12-15T09:00:00.000Z", endAt: "2026-12-15T09:05:00.000Z", label: "Station 40" },
    ]);
  });

  it("runs an open pass to now, and leaves out a paused row and a missing scan-out", () => {
    const intervals = [
      pass({ status: "missing_out", startAt: "2026-12-18T05:00:00.000Z" }),
      pass({ status: "paused", startAt: "2026-12-18T06:00:00.000Z" }),
      pass({ status: "open", startAt: "2026-12-18T07:30:00.000Z" }),
    ];
    expect(stationWorkSpans(intervals, "assembly", NOW)).toEqual([
      { startAt: "2026-12-18T07:30:00.000Z", endAt: "2026-12-18T08:00:00.000Z", label: "Station 20" },
    ]);
    expect(stationWorkSpans(intervals.slice(0, 2), "assembly", NOW)).toBeNull();
  });
});

describe("the stretch of a note", () => {
  const first = pass({ startAt: "2026-12-15T12:20:00.000Z", endAt: "2026-12-15T12:31:00.000Z" });
  const other = pass({ barcode: "other", startAt: "2026-12-16T08:00:00.000Z", endAt: "2026-12-16T09:00:00.000Z" });
  const second = pass({ stationName: "Station 40", startAt: "2026-12-17T13:12:00.000Z", endAt: "2026-12-17T13:27:00.000Z" });
  const intervals = [first, other, second];

  it("a long wait is from the element's previous pass to this one", () => {
    expect(waitStretch(second, intervals)).toEqual({
      kind: "wait",
      startAt: "2026-12-15T12:31:00.000Z",
      endAt: "2026-12-17T13:12:00.000Z",
    });
    // No pass before it: from the start of the step.
    expect(waitStretch(first, intervals)).toEqual({ kind: "wait", startAt: null, endAt: "2026-12-15T12:20:00.000Z" });
  });

  it("a pass is itself, a missing scan-out the moment of its scan-in, an open pass to the end of the step", () => {
    expect(passStretch(second)).toEqual({ kind: "work", startAt: second.startAt, endAt: second.endAt });
    const missing = pass({ status: "missing_out", startAt: "2026-12-18T05:00:00.000Z" });
    expect(passStretch(missing)).toEqual({ kind: "work", startAt: missing.startAt, endAt: missing.startAt });
    expect(passStretch(pass({ status: "open", startAt: "2026-12-18T07:30:00.000Z" }))).toMatchObject({ endAt: null });
  });
});
