// Where on the route an order worked and where a deviation note points: the
// passes at the stations as stretches of work, and the stretch a note is
// about. Pure: the order's passes in, instants out. The route Gantt draws them
// (lib/orders-view/gantt.ts).

import type { StepKey } from "@/lib/derive";
import type { NoteStretch, OrderInterval } from "./types";

type Pass = Pick<OrderInterval, "barcode" | "stationKind" | "stationName" | "status" | "startAt" | "endAt" | "isCheckout">;

export const stepOfKind = (kind: string): StepKey => (kind === "packing" ? "packing" : "assembly");

const isoOf = (ms: number) => new Date(ms).toISOString();

export interface WorkSpan {
  startAt: string;
  endAt: string;
  /** The stations worked at in the stretch, in the order they started. */
  label: string | null;
}

interface Timed {
  start: number;
  end: number;
  name: string;
}

/** The passes of one step that count as work, with a time. A pass still open runs to `now`. */
function timedPasses(intervals: Pass[], step: "assembly" | "packing", now: number): Timed[] {
  return intervals
    .filter((i) => stepOfKind(i.stationKind) === step && (i.status === "done" || i.status === "open") && !i.isCheckout)
    .map((i) => {
      const start = Date.parse(i.startAt);
      const end = i.endAt ? Date.parse(i.endAt) : Math.max(now, start);
      return { start, end, name: i.stationName };
    })
    .filter((p) => Number.isFinite(p.start) && Number.isFinite(p.end) && p.end >= p.start);
}

/** The passes without the time inside `cuts`: what is left of each, in pieces. */
function without(passes: Timed[], cuts: Timed[]): Timed[] {
  let pieces = passes;
  for (const cut of cuts) {
    if (!(cut.end > cut.start)) continue;
    pieces = pieces.flatMap((p) => {
      if (p.end <= cut.start || p.start >= cut.end) return [p];
      return [
        ...(p.start < cut.start ? [{ ...p, end: cut.start }] : []),
        ...(p.end > cut.end ? [{ ...p, start: cut.end }] : []),
      ];
    });
  }
  return pieces;
}

/**
 * The order's passes at the stations of one step as stretches of work, oldest
 * first, merged where they overlap or touch. A pass still open runs to `now`.
 * A paused row, a missing scan-out and a check-out (a moment) are not work.
 *
 * Pakning: the time an element is at assembly is Montage work, as the read
 * model counts it (`partition` in lib/derive/order.ts), so the assembly passes
 * are cut out of the packing ones.
 *
 * Montage with no pass that counts is `[]`: the step is all waiting. Pakning
 * with no pass that has a time (check-outs only) is null: one piece.
 */
export function stationWorkSpans(intervals: Pass[], step: "assembly" | "packing", now: number): WorkSpan[] | null {
  const own = timedPasses(intervals, step, now);
  if (step === "packing" && own.length === 0) return null;
  const passes = (step === "packing" ? without(own, timedPasses(intervals, "assembly", now)) : own).sort(
    (a, b) => a.start - b.start || a.end - b.end
  );

  const merged: { start: number; end: number; names: string[] }[] = [];
  for (const p of passes) {
    const last = merged[merged.length - 1];
    if (last && p.start <= last.end) {
      last.end = Math.max(last.end, p.end);
      if (!last.names.includes(p.name)) last.names.push(p.name);
    } else {
      merged.push({ start: p.start, end: p.end, names: [p.name] });
    }
  }
  return merged.map((m) => ({ startAt: isoOf(m.start), endAt: isoOf(m.end), label: m.names.join(", ") || null }));
}

/**
 * The pass itself (slow_pass, rework, missing_scan_out). A missing scan-out
 * has no end: it is the moment of the scan-in. A pass still open runs to the
 * end of the step.
 */
export function passStretch(pass: Pick<Pass, "status" | "startAt" | "endAt">): NoteStretch {
  return { kind: "work", startAt: pass.startAt, endAt: pass.status === "missing_out" ? pass.startAt : pass.endAt };
}

/**
 * The wait before a pass (long_wait): from the end of the same element's
 * previous pass, at any station, to the start of this one. Without a previous
 * pass it starts with the step.
 */
export function waitStretch(pass: Pick<Pass, "barcode" | "startAt">, intervals: Pick<Pass, "barcode" | "endAt">[]): NoteStretch {
  const start = Date.parse(pass.startAt);
  let previous: number | null = null;
  for (const i of intervals) {
    if (i === pass || i.barcode !== pass.barcode || !i.endAt) continue;
    const end = Date.parse(i.endAt);
    if (end <= start && (previous == null || end > previous)) previous = end;
  }
  return { kind: "wait", startAt: previous == null ? null : isoOf(previous), endAt: pass.startAt };
}
