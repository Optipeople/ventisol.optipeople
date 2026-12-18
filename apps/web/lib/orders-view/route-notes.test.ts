import { describe, expect, it } from "vitest";
import { noteAnchor, notesByStep, notesInView, rowReason, stepFigure, stepMarks } from "./route-notes";

const note = (step: string | null, text: string, stretch: { kind: "work" | "wait"; startAt: string | null; endAt: string | null } | null = null) => ({
  step,
  text,
  stretch,
});

const seconds = (duration: number | null, work: number | null, wait: number | null, kind: "work" | "wait" = "work") => ({
  kind,
  duration: { seconds: duration },
  work: { seconds: work },
  wait: { seconds: wait },
});

describe("the reason of a row", () => {
  // Order 59070: one long wait before Station 40, and the order was late.
  const notes = [
    note("packing", "Ordren blev pakket efter leveringsfristen."),
    note("assembly", "pos. 1, stk. 1 ventede 17 t 41 min før Station 40.", {
      kind: "wait",
      startAt: "2026-12-15T12:31:00.000Z",
      endAt: "2026-12-17T13:12:00.000Z",
    }),
    note(null, "Leveringsfristen er overskredet, og ordren er ikke pakket."),
    note("assembly", "Station 40: pos. 1, stk. 1 tog 14 min mod normalt 5 min.", {
      kind: "work",
      startAt: "2026-12-17T13:12:00.000Z",
      endAt: "2026-12-17T13:27:00.000Z",
    }),
  ];
  const by = notesByStep(notes);

  it("is the step's first note, with how many more, and links to it", () => {
    expect([...by.keys()]).toEqual(["packing", "assembly"]);
    const reason = rowReason(by.get("assembly"));
    expect(reason).toEqual({ index: 1, text: "pos. 1, stk. 1 ventede 17 t 41 min før Station 40", more: 1 });
    expect(noteAnchor(reason!.index)).toBe("afvigelse-2");
    expect(rowReason(by.get("packing"))).toMatchObject({ index: 0, more: 0 });
    expect(rowReason(by.get("kmw"))).toBeNull();
  });

  it("marks the stretches of the notes that have one", () => {
    expect(stepMarks(by.get("assembly"))).toEqual([
      { key: 1, kind: "wait", startAt: "2026-12-15T12:31:00.000Z", endAt: "2026-12-17T13:12:00.000Z" },
      { key: 3, kind: "work", startAt: "2026-12-17T13:12:00.000Z", endAt: "2026-12-17T13:27:00.000Z" },
    ]);
    // packed_late is about the step as a whole: a reason, and no mark.
    expect(stepMarks(by.get("packing"))).toEqual([]);
    expect(stepMarks(undefined)).toEqual([]);
  });
});

describe("stepFigure", () => {
  it("splits a work step that also waited at least a minute", () => {
    // 59070, Montage: 25 min of work and 14 t 09 min of waiting.
    expect(stepFigure(seconds(52440, 1500, 50940))).toEqual({ split: true, workSeconds: 1500, waitSeconds: 50940 });
    expect(stepFigure(seconds(360, 300, 60))).toEqual({ split: true, workSeconds: 300, waitSeconds: 60 });
  });

  it("keeps one figure for a wait step and a step with no notable waiting", () => {
    expect(stepFigure(seconds(359, 300, 59))).toEqual({ split: false, seconds: 359 });
    expect(stepFigure(seconds(300, 300, null))).toEqual({ split: false, seconds: 300 });
    expect(stepFigure(seconds(7200, 0, 7200, "wait"))).toEqual({ split: false, seconds: 7200 });
    expect(stepFigure(seconds(null, null, null))).toEqual({ split: false, seconds: null });
  });
});

describe("notesInView", () => {
  it("keeps a linked note in view past the first ones", () => {
    expect([...notesInView(10, 6, [8, 1, 12])].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 8]);
    expect([...notesInView(2, 6, [])]).toEqual([0, 1]);
  });
});
