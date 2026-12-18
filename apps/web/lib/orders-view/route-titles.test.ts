import { describe, expect, it } from "vitest";
import { passesApart, stepFigure } from "./route-notes";
import { barTitle, markTitle, segmentTitle } from "./route-titles";

const at = (iso: string) => Date.parse(iso);
const d = (seconds: number | null, wallSeconds: number | null = seconds) => ({ seconds, wallSeconds });

describe("barTitle", () => {
  it("keeps the Schirmer hover on a small order cut in one go", () => {
    // Three parts in two minutes, 20 s between them: under a minute of waiting.
    const step = {
      step: "schirmer",
      kind: "work" as const,
      source: "machine",
      duration: d(120),
      work: d(100),
      wait: d(20),
      workSpans: [{}],
      labels: { firstAt: "2026-12-15T07:00:00.000Z", lastAt: "2026-12-15T07:02:00.000Z", count: 3 },
    };
    const bar = { tone: "wait" as const, open: false, start: at(step.labels.firstAt), end: at(step.labels.lastAt), segments: [{}] };
    expect(stepFigure(step)).toEqual({ split: false, seconds: 120 });
    const apart = passesApart(step);
    expect(apart).toBe(false);
    const title = barTitle("Schirmer", step, bar, apart);
    expect(title).toContain("Schirmer: Produktionstid og ventetid");
    expect(title).toContain("Første label: ");
    expect(title).toContain("Sidste label: ");
    expect(title).toContain("(3 dele)");
    expect(title).toContain("Produktionstid: 2 min");
    expect(title).toContain("Ventetid mellem delene: 20 s");
    expect(title).toContain("Målt af maskinen");
    expect(title).not.toContain("Mellem passagerne");
  });

  it("does not say Montage was at other steps when it waited overnight on working time", () => {
    const step = {
      step: "assembly",
      kind: "work" as const,
      source: "scans",
      duration: d(3600, 57600),
      work: d(3600),
      wait: d(0, 54000),
      workSpans: [{}, {}],
      labels: null,
    };
    const bar = { tone: "wait" as const, open: false, start: at("2026-12-15T14:30:00Z"), end: at("2026-12-16T06:30:00Z"), segments: [{}, {}] };
    const title = barTitle("Montage", step, bar, passesApart(step));
    expect(title).toContain("Montage: Produktionstid og ventetid");
    expect(title).not.toContain("Mellem passagerne var ordren ved andre trin.");
  });

  it("says so when Pakning ran beside Montage", () => {
    const step = { step: "packing", kind: "work" as const, source: "scans", duration: d(1800), work: d(1800), wait: d(0), workSpans: [{}], labels: null };
    const bar = { tone: "wait" as const, open: false, start: at("2026-12-15T10:00:00Z"), end: at("2026-12-15T10:30:00Z"), segments: [{}] };
    const title = barTitle("Pakning", step, bar, passesApart(step));
    expect(title).toContain("Pakning: Produktionstid\n");
    expect(title).toContain("Tid: 30 min");
    expect(title).toContain("Mellem passagerne var ordren ved andre trin.");
  });

  it("calls a step with no stretch of work waiting, and prints no work", () => {
    const step = { step: "assembly", kind: "work" as const, source: "scans", duration: d(7200), work: d(0), wait: d(7200), workSpans: [], labels: null };
    const bar = { tone: "wait" as const, open: true, start: at("2026-12-18T06:00:00Z"), end: at("2026-12-18T08:00:00Z"), segments: [] };
    const title = barTitle("Montage", step, bar, passesApart(step));
    expect(title).toContain("Montage: Ventetid, i gang");
    expect(title).toContain("Ventetid: 2 t 00 min");
    expect(title).not.toContain("Produktionstid");
  });

  it("gives a step that is one piece its time, with the waiting in it", () => {
    const step = { step: "kmw", kind: "work" as const, source: "machine", duration: d(5400), work: d(1800), wait: d(3600), workSpans: null, labels: null };
    const bar = { tone: "work" as const, open: false, start: at("2026-12-15T07:00:00Z"), end: at("2026-12-15T08:30:00Z"), segments: null };
    const title = barTitle("KMW", step, bar, passesApart(step));
    expect(title).toContain("KMW: Produktionstid\n");
    expect(title).toContain("Tid: 1 t 30 min");
    expect(title).toContain("Heraf ventetid: 1 t 00 min");
  });
});

describe("segmentTitle", () => {
  it("says the length of a pass is on the wall clock", () => {
    const title = segmentTitle("Montage", { start: at("2026-12-15T14:00:00Z"), end: at("2026-12-15T16:00:00Z"), label: "Station 20" });
    expect(title.split("\n")[0]).toBe("Montage: Station 20");
    expect(title.split("\n")[2]).toBe("Produktionstid: 2 t 00 min (hele døgnet)");
  });
});

describe("markTitle", () => {
  it("gives the reason and the stretch, and a moment as one instant", () => {
    const note = { text: "Station 40: pos. 1, stk. 1 tog 14 min mod normalt 5 min." };
    const stretch = markTitle("Montage", { kind: "work", start: at("2026-12-17T13:12:00Z"), end: at("2026-12-17T13:27:00Z") }, note);
    expect(stretch.split("\n").slice(0, 2)).toEqual(["Montage: Afvigelse", note.text]);
    expect(stretch).toContain(" til ");
    expect(stretch).toContain("(produktionstid)");
    const moment = markTitle("Montage", { kind: "work", start: at("2026-12-17T13:12:00Z"), end: at("2026-12-17T13:12:00Z") }, undefined);
    expect(moment).not.toContain(" til ");
  });
});
