import { describe, expect, it } from "vitest";
import { ganttLayout, ganttTicks, type GanttStepInput } from "./gantt";

const step = (s: Partial<GanttStepInput> & Pick<GanttStepInput, "step">): GanttStepInput => ({
  label: s.step,
  kind: "work",
  source: "scans",
  startAt: null,
  endAt: null,
  isOpen: false,
  ...s,
});

const H = 3_600_000;
const t0 = Date.parse("2026-10-20T06:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe("ganttLayout", () => {
  it("lays a packed order from start to packed, with no Nu marker", () => {
    const g = ganttLayout(
      { status: "packed", startAt: iso(t0), packedAt: iso(t0 + 10 * H), forecastReadyAt: null },
      [
        step({ step: "assembly", startAt: iso(t0), endAt: iso(t0 + 6 * H) }),
        step({ step: "wait_packing", kind: "wait", startAt: iso(t0 + 6 * H), endAt: iso(t0 + 8 * H) }),
        step({ step: "packing", startAt: iso(t0 + 8 * H), endAt: iso(t0 + 10 * H) }),
        step({ step: "schirmer", source: "none" }),
      ],
      t0 + 100 * H
    );
    expect(g.axisStart).toBe(t0);
    expect(g.nowAt).toBeNull();
    expect(g.forecastAt).toBeNull();
    const [assembly, wait, packing, schirmer] = g.lanes;
    expect(assembly.bar).toMatchObject({ left: 0, tone: "work", open: false });
    expect(assembly.bar!.width).toBeCloseTo((6 / 10.2) * 100, 5);
    expect(wait.bar!.tone).toBe("wait");
    // No step is one red bar: a work step is work, and nothing is marked without a note.
    expect(packing.bar).toMatchObject({ tone: "work", marks: [] });
    expect(packing.bar!.left + packing.bar!.width).toBeLessThanOrEqual(100);
    expect(schirmer.bar).toBeNull();
  });

  it("runs an open step to now and puts the forecast and Nu on the axis", () => {
    const now = t0 + 5 * H;
    const g = ganttLayout(
      { status: "in_progress", startAt: iso(t0), packedAt: null, forecastReadyAt: iso(t0 + 9 * H) },
      [step({ step: "assembly", startAt: iso(t0 + H), endAt: iso(t0 + 2 * H), isOpen: true })],
      now
    );
    expect(g.lanes[0].bar).toMatchObject({ open: true, end: now });
    expect(g.nowAt).toBeCloseTo((5 / (9 * 1.02)) * 100, 5);
    expect(g.forecastAt).toBeCloseTo((9 / (9 * 1.02)) * 100, 5);
  });

  it("gives a tiny pass a visible bar and never a zero axis", () => {
    const g = ganttLayout(
      { status: "packed", startAt: iso(t0), packedAt: iso(t0 + 60_000), forecastReadyAt: null },
      [step({ step: "packing", startAt: iso(t0), endAt: iso(t0 + 60_000) })],
      t0
    );
    expect(g.axisEnd - g.axisStart).toBeGreaterThanOrEqual(H);
    expect(g.lanes[0].bar!.width).toBeGreaterThanOrEqual(0.6);
  });

  it("draws a step with stretches of work as segments on a bar of waiting", () => {
    // Schirmer: cut 06:00 to 06:05 and 09:55 to 10:00, waiting in between.
    const M = 60_000;
    const g = ganttLayout(
      { status: "packed", startAt: iso(t0), packedAt: iso(t0 + 10 * H), forecastReadyAt: null },
      [
        step({
          step: "schirmer",
          source: "machine",
          startAt: iso(t0),
          endAt: iso(t0 + 4 * H),
          workSpans: [
            { startAt: iso(t0), endAt: iso(t0 + 5 * M) },
            { startAt: iso(t0 + 4 * H - 5 * M), endAt: iso(t0 + 4 * H) },
          ],
        }),
        step({ step: "assembly", startAt: iso(t0 + 4 * H), endAt: iso(t0 + 10 * H) }),
      ],
      t0 + 100 * H
    );
    const [schirmer, assembly] = g.lanes;
    expect(schirmer.bar).toMatchObject({ left: 0, tone: "wait", start: t0, end: t0 + 4 * H });
    expect(schirmer.bar!.width).toBeCloseTo((4 / 10.2) * 100, 5);
    const [first, second] = schirmer.bar!.segments!;
    expect(first).toMatchObject({ left: 0, tone: "work", start: t0, end: t0 + 5 * M });
    expect(first.width).toBeCloseTo((5 / (10.2 * 60)) * 100, 5);
    expect(second.left + second.width).toBeCloseTo(schirmer.bar!.left + schirmer.bar!.width, 5);
    // A step without them is one piece, as before.
    expect(assembly.bar).toMatchObject({ tone: "work", segments: null });
  });

  it("keeps a cut of seconds visible", () => {
    const g = ganttLayout(
      { status: "packed", startAt: iso(t0), packedAt: iso(t0 + 10 * H), forecastReadyAt: null },
      [
        step({
          step: "schirmer",
          startAt: iso(t0),
          endAt: iso(t0 + 10 * H),
          workSpans: [{ startAt: iso(t0 + 10 * H - 7000), endAt: iso(t0 + 10 * H) }],
        }),
      ],
      t0
    );
    const [seg] = g.lanes[0].bar!.segments!;
    expect(seg.tone).toBe("work");
    expect(seg.width).toBeGreaterThanOrEqual(0.6);
    expect(seg.left + seg.width).toBeLessThanOrEqual(100);
    expect(g.lanes[0].bar!.tone).toBe("wait");
  });

  it("cuts a segment to the bar and drops what lies outside it", () => {
    // Pakning counts 11:00 to 11:30 (t0 + 5 h to + 5.5 h). Passes handed in: one
    // across the bar, one before it, one that only touches its end.
    const g = ganttLayout(
      { status: "packed", startAt: iso(t0), packedAt: iso(t0 + 8 * H), forecastReadyAt: null },
      [
        step({
          step: "packing",
          startAt: iso(t0 + 5 * H),
          endAt: iso(t0 + 5.5 * H),
          workSpans: [
            { startAt: iso(t0 + H), endAt: iso(t0 + 2 * H), label: "Før" },
            { startAt: iso(t0 + 4 * H), endAt: iso(t0 + 6 * H), label: "Pakning" },
            { startAt: iso(t0 + 5.5 * H), endAt: iso(t0 + 7 * H), label: "Efter" },
          ],
        }),
      ],
      t0 + 100 * H
    );
    const bar = g.lanes[0].bar!;
    expect(bar.segments).toMatchObject([{ start: t0 + 5 * H, end: t0 + 5.5 * H, label: "Pakning" }]);
    const [seg] = bar.segments!;
    expect(seg.left).toBeCloseTo(bar.left, 5);
    expect(seg.width).toBeCloseTo(bar.width, 5);
  });

  it("stops an open pass at the end of the bar on a manually packed or cancelled order", () => {
    // The pass was never scanned out, so it is handed in running to now, two days on.
    const now = t0 + 48 * H;
    for (const status of ["packed", "cancelled"] as const) {
      const g = ganttLayout(
        { status, startAt: iso(t0), packedAt: status === "packed" ? iso(t0 + 4 * H) : null, forecastReadyAt: null },
        [
          step({
            step: "assembly",
            startAt: iso(t0),
            endAt: iso(t0 + 3 * H),
            isOpen: true,
            workSpans: [{ startAt: iso(t0 + 2 * H), endAt: iso(now), label: "Station 20" }],
          }),
        ],
        now
      );
      const bar = g.lanes[0].bar!;
      expect(bar).toMatchObject({ open: false, end: t0 + 3 * H });
      expect(bar.segments).toMatchObject([{ start: t0 + 2 * H, end: t0 + 3 * H }]);
      const [seg] = bar.segments!;
      expect(seg.left + seg.width).toBeCloseTo(bar.left + bar.width, 5);
      expect(seg.end).toBeLessThan(now);
    }
  });

  it("draws a step with no stretch of work as a bar of waiting", () => {
    const g = ganttLayout(
      { status: "in_progress", startAt: iso(t0), packedAt: null, forecastReadyAt: null },
      [step({ step: "assembly", startAt: iso(t0), endAt: iso(t0 + H), isOpen: true, workSpans: [] })],
      t0 + 2 * H
    );
    expect(g.lanes[0].bar).toMatchObject({ tone: "wait", segments: [] });
  });

  it("marks only the stretch a note is about (order 59070)", () => {
    // Montage: 11 min at Station 20 on 15.12, 14 min at Station 40 on 17.12,
    // and a long wait before the second pass.
    const s20 = [Date.parse("2026-12-15T12:20:00Z"), Date.parse("2026-12-15T12:31:00Z")];
    const s40 = [Date.parse("2026-12-17T13:12:00Z"), Date.parse("2026-12-17T13:27:00Z")];
    const g = ganttLayout(
      { status: "packed", startAt: iso(s20[0]), packedAt: iso(s40[1] + H), forecastReadyAt: null },
      [
        step({
          step: "assembly",
          startAt: iso(s20[0]),
          endAt: iso(s40[1]),
          workSpans: [
            { startAt: iso(s20[0]), endAt: iso(s20[1]), label: "Station 20" },
            { startAt: iso(s40[0]), endAt: iso(s40[1]), label: "Station 40" },
          ],
          marks: [{ key: 0, kind: "wait", startAt: iso(s20[1]), endAt: iso(s40[0]) }],
        }),
      ],
      s40[1] + 100 * H
    );
    const bar = g.lanes[0].bar!;
    expect(bar).toMatchObject({ tone: "wait", start: s20[0], end: s40[1] });
    expect(bar.segments).toMatchObject([
      { tone: "work", start: s20[0], end: s20[1], label: "Station 20" },
      { tone: "work", start: s40[0], end: s40[1], label: "Station 40" },
    ]);
    expect(bar.marks).toMatchObject([{ key: 0, kind: "wait", start: s20[1], end: s40[0] }]);
    const [first, second] = bar.segments!;
    const [mark] = bar.marks;
    // The mark lies between the two passes, and not over the whole step.
    expect(mark.left).toBeGreaterThan(first.left);
    expect(mark.left + mark.width).toBeCloseTo(second.left, 5);
    expect(mark.width).toBeLessThan(bar.width);
  });

  it("cuts a mark to the bar, runs an open one to the end, and drops one outside the step", () => {
    const g = ganttLayout(
      { status: "packed", startAt: iso(t0), packedAt: iso(t0 + 10 * H), forecastReadyAt: null },
      [
        step({
          step: "wait_packing",
          kind: "wait",
          startAt: iso(t0 + 2 * H),
          endAt: iso(t0 + 6 * H),
          marks: [
            { key: 3, kind: "wait", startAt: iso(t0 + 9 * H), endAt: iso(t0 + 10 * H) },
            { key: 2, kind: "wait", startAt: iso(t0 + 5 * H), endAt: null },
            { key: 1, kind: "wait", startAt: null, endAt: iso(t0 + 3 * H) },
            { key: 0, kind: "work", startAt: iso(t0 + 4 * H), endAt: iso(t0 + 4 * H) },
          ],
        }),
        step({ step: "packing", source: "none", marks: [{ key: 4, kind: "work", startAt: null, endAt: null }] }),
      ],
      t0
    );
    const [wait, packing] = g.lanes;
    expect(wait.bar!.marks.map((m) => [m.key, m.start - t0, m.end - t0])).toEqual([
      [1, 2 * H, 3 * H],
      [0, 4 * H, 4 * H],
      [2, 5 * H, 6 * H],
    ]);
    // A moment (a missing scan-out) still shows.
    expect(wait.bar!.marks[1].width).toBeGreaterThanOrEqual(0.6);
    expect(packing.bar).toBeNull();
  });
});

describe("ganttTicks", () => {
  it("uses hours for a short span, Copenhagen clock", () => {
    const ticks = ganttTicks(t0, t0 + 5 * H);
    expect(ticks.map((t) => t.label)).toEqual(["08:00", "09:00", "10:00", "11:00", "12:00", "13:00"]);
  });

  it("uses Copenhagen midnights for a span of days", () => {
    const ticks = ganttTicks(t0, t0 + 4 * 24 * H);
    expect(ticks).toHaveLength(4);
    // 21 October 2026 starts 22:00 UTC the day before (summer time).
    expect(ticks[0].at).toBe(Date.parse("2026-10-20T22:00:00Z"));
  });

  it("thins out the days of a long order", () => {
    expect(ganttTicks(t0, t0 + 60 * 24 * H).length).toBeLessThanOrEqual(10);
  });
});
