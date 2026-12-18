// Geometry of the route Gantt on the order page: one lane per step, a bar from
// the step's first to its last instant, the "Nu" marker and the forecast. A
// step that knows its stretches of work (Schirmer, Montage, Pakning) gets them
// as segments on a bar that is waiting otherwise. Colour says the kind of time
// (work or wait); a deviation is a mark on the stretch it is about.
// Pure: the steps and `now` in, percentages out. Ticks are Copenhagen time.

import type { StepKind, StepSource } from "@/lib/derive";
import { addDays, dayKey, dayStart, formatClock, formatShortDay } from "@/lib/time";

export type GanttTone = "work" | "wait";

export interface GanttStepInput {
  step: string;
  label: string;
  kind: StepKind;
  source: StepSource;
  startAt: string | null;
  endAt: string | null;
  isOpen: boolean;
  /**
   * The stretches of work inside the step, when it is not work from start to
   * end (Schirmer: the cuts of the order's own parts. Montage and Pakning: the
   * passes at the stations). Null or left out: the bar is one piece.
   */
  workSpans?: { startAt: string; endAt: string; label?: string | null }[] | null;
  /** The stretches a deviation note is about. Left out: nothing is marked. */
  marks?: GanttMarkInput[];
}

export interface GanttMarkInput {
  /** Which note: handed back on the mark. */
  key: number;
  kind: GanttTone;
  /** Null: from the start of the step. */
  startAt: string | null;
  /** Null: to the end of the step. */
  endAt: string | null;
}

export interface GanttOrderInput {
  status: "in_progress" | "packed" | "cancelled";
  startAt: string;
  packedAt: string | null;
  forecastReadyAt: string | null;
}

export interface GanttSegment {
  /** Percent of the axis from the left. */
  left: number;
  width: number;
  tone: GanttTone;
  start: number;
  end: number;
  /** What the stretch is (the stations of a pass), when the step says. */
  label: string | null;
}

export interface GanttMark {
  /** Percent of the axis from the left. */
  left: number;
  width: number;
  /** The kind of time under the mark. */
  kind: GanttTone;
  start: number;
  end: number;
  key: number;
}

export interface GanttBar {
  /** Percent of the axis from the left. */
  left: number;
  width: number;
  /** With segments: "wait", the time between them. */
  tone: GanttTone;
  /** Still running at `now`: drawn open-ended. */
  open: boolean;
  start: number;
  end: number;
  /**
   * The stretches of work drawn on the bar, cut to it, oldest first. Null: the
   * bar is one piece in its tone. Empty: the step is all waiting.
   */
  segments: GanttSegment[] | null;
  /** The deviating stretches, cut to the bar, oldest first. */
  marks: GanttMark[];
}

export interface GanttLane {
  step: string;
  label: string;
  kind: StepKind;
  source: StepSource;
  /** Null: no time for this step (not measured, assumed, or not reached). */
  bar: GanttBar | null;
}

export interface GanttTick {
  at: number;
  left: number;
  label: string;
}

export interface Gantt {
  axisStart: number;
  axisEnd: number;
  lanes: GanttLane[];
  ticks: GanttTick[];
  /** Percent; null once packed or when now lies outside the axis. */
  nowAt: number | null;
  /** Percent; in progress with a forecast only. */
  forecastAt: number | null;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The narrowest bar, in percent, so a two-minute pass still shows. */
const MIN_WIDTH = 0.6;

const pct = (t: number, start: number, span: number) => Math.min(100, Math.max(0, ((t - start) / span) * 100));

function parse(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** Ticks a person can read: hours for a short order, days or weeks for a long one. */
export function ganttTicks(axisStart: number, axisEnd: number): GanttTick[] {
  const span = axisEnd - axisStart;
  if (span <= 0) return [];
  const ticks: GanttTick[] = [];
  if (span <= 2 * DAY) {
    const step = span <= 12 * HOUR ? HOUR : span <= DAY ? 3 * HOUR : 6 * HOUR;
    // Copenhagen is a whole number of hours from UTC, so UTC hours are local hours.
    for (let t = Math.ceil(axisStart / step) * step; t <= axisEnd; t += step) {
      ticks.push({ at: t, left: pct(t, axisStart, span), label: formatClock(t) });
    }
    return ticks;
  }
  const days = span / DAY;
  const every = days <= 10 ? 1 : days <= 28 ? 2 : 7;
  let day = addDays(dayKey(axisStart), 1);
  for (let i = 0; i < 400; i++) {
    const t = dayStart(day);
    if (t > axisEnd) break;
    if (i % every === 0) ticks.push({ at: t, left: pct(t, axisStart, span), label: formatShortDay(day) });
    day = addDays(day, 1);
  }
  return ticks;
}

export function ganttLayout(order: GanttOrderInput, steps: GanttStepInput[], now: number): Gantt {
  const inProgress = order.status === "in_progress";
  const orderStart = parse(order.startAt) ?? now;
  const packed = parse(order.packedAt);
  const forecast = inProgress ? parse(order.forecastReadyAt) : null;

  const spans = steps.map((s) => {
    const start = parse(s.startAt);
    if (start == null) return null;
    const open = inProgress && s.isOpen;
    const end = open ? Math.max(now, parse(s.endAt) ?? now) : (parse(s.endAt) ?? start);
    return { start, end: Math.max(start, end), open };
  });

  let axisStart = orderStart;
  let axisEnd = inProgress ? now : (packed ?? orderStart);
  for (const s of spans) {
    if (!s) continue;
    axisStart = Math.min(axisStart, s.start);
    axisEnd = Math.max(axisEnd, s.end);
  }
  if (forecast != null) axisEnd = Math.max(axisEnd, forecast);
  // Some air at the end, and never a zero span.
  const span0 = Math.max(axisEnd - axisStart, HOUR);
  axisEnd = axisStart + span0 * 1.02;
  const span = axisEnd - axisStart;

  const lanes: GanttLane[] = steps.map((s, i) => {
    const t = spans[i];
    if (!t) return { step: s.step, label: s.label, kind: s.kind, source: s.source, bar: null };
    const left = pct(t.start, axisStart, span);
    const width = Math.max(MIN_WIDTH, Math.min(100 - left, pct(t.end, axisStart, span) - left));
    const tone: GanttTone = s.kind === "wait" ? "wait" : "work";
    // A stretch of a minute still shows, and never runs off the axis.
    const place = (from: number, to: number) => {
      const w = Math.max(MIN_WIDTH, pct(to, axisStart, span) - pct(from, axisStart, span));
      return { left: Math.min(pct(from, axisStart, span), 100 - w), width: w };
    };
    const segments =
      s.workSpans == null
        ? null
        : s.workSpans.flatMap((w): GanttSegment[] => {
            const rawFrom = parse(w.startAt);
            const rawTo = parse(w.endAt);
            if (rawFrom == null || rawTo == null || rawTo < rawFrom) return [];
            // A segment is cut to the bar, as a mark is: an open pass runs to
            // `now`, the bar of a packed or cancelled order does not.
            const from = Math.max(t.start, rawFrom);
            const to = Math.min(t.end, rawTo);
            // Outside the bar, or only touching its edge: not drawn.
            if (to < from || (to === from && rawTo > rawFrom)) return [];
            return [{ ...place(from, to), tone: "work", start: from, end: to, label: w.label ?? null }];
          });
    // A mark is cut to the bar: what lies outside the step is not drawn on it.
    const marks = (s.marks ?? [])
      .flatMap((m): GanttMark[] => {
        const from = Math.max(t.start, parse(m.startAt) ?? t.start);
        const to = Math.min(t.end, parse(m.endAt) ?? t.end);
        if (to < from) return [];
        return [{ ...place(from, to), kind: m.kind, start: from, end: to, key: m.key }];
      })
      .sort((a, b) => a.start - b.start);
    return {
      step: s.step,
      label: s.label,
      kind: s.kind,
      source: s.source,
      // Between the stretches of work the step waits: the bar under them is waiting.
      bar: { left, width, tone: segments ? "wait" : tone, open: t.open, start: t.start, end: t.end, segments, marks },
    };
  });

  return {
    axisStart,
    axisEnd,
    lanes,
    ticks: ganttTicks(axisStart, axisEnd),
    nowAt: inProgress && now >= axisStart && now <= axisEnd ? pct(now, axisStart, span) : null,
    forecastAt: forecast != null ? pct(forecast, axisStart, span) : null,
  };
}
