// The station detail's day timeline and trend scale, as plain data. Pure:
// `now`, the day's bounds and the working hours come in. The drawing is the
// Timeline block of @optipeople/ui; components/stations/station-timeline.tsx
// adds the words.

import type { WorkCalendar } from "@/lib/derive";
import { overtimeMsBetween, shiftBlocksOn, splitByShift } from "@/lib/derive/calendar";
import type { StationTrendPoint, TimelineInterval } from "@/lib/reports/types";
import { dayKey } from "@/lib/time";

const HOUR = 3_600_000;

export interface StationLaneBar {
  interval: TimelineInterval;
  start: number;
  end: number;
  /** overtime: this piece of the pass lies outside the shifts. */
  tone: "default" | "alert" | "active" | "overtime";
}

export interface StationLane {
  id: string;
  label: string;
  /** One bar per piece of a pass: a pass across a shift edge is cut there. */
  bars: StationLaneBar[];
  /** Summed duration of the lane's passes on the headline clock, seconds. */
  totalSeconds: number;
}

export interface StationTimelineData {
  axisStart: number;
  axisEnd: number;
  lanes: StationLane[];
  /** Passes drawn. */
  passes: number;
  /** Passes with no Out scan: not drawn, listed in the table. */
  missingOut: number;
  /** The day's shift blocks as [start, end) instants. Empty: no shift that day, or no calendar given. */
  shifts: [number, number][];
  /** Station time outside the shifts, seconds: passes at the same time count once. */
  overtimeSeconds: number;
}

/**
 * One lane per element type (in order of first pass), one bar per pass from
 * In to Out. An open pass runs to `now`, capped at the end of the day. A pass
 * with a missing Out has no end and is left out of the drawing.
 *
 * With a calendar, a pass is cut at the shift edges and the pieces outside
 * the shifts get the tone "overtime". The axis runs over the day's shift
 * hours (whole hours), widened to any bar outside them. A day without
 * shifts (or no calendar) has its axis from the hour of the first bar to the
 * hour after the last. Always within the day. Null when there is nothing to
 * draw.
 */
export function buildStationTimeline(
  intervals: ReadonlyArray<TimelineInterval>,
  bounds: { dayStart: number; dayEnd: number; now: number; calendar?: WorkCalendar }
): StationTimelineData | null {
  const lanes = new Map<string, StationLane>();
  const shifts = bounds.calendar ? shiftBlocksOn(dayKey(bounds.dayStart), bounds.calendar) : [];
  const spans: [number, number][] = [];
  let missingOut = 0;
  let passes = 0;
  let first = Infinity;
  let last = -Infinity;

  for (const iv of intervals) {
    if (iv.status === "missing_out") {
      missingOut++;
      continue;
    }
    // On pause now: no time to draw; the table lists it.
    if (iv.status === "paused") continue;
    const start = Math.max(Date.parse(iv.startAt), bounds.dayStart);
    const rawEnd = iv.status === "open" || !iv.endAt ? Math.min(bounds.now, bounds.dayEnd) : Date.parse(iv.endAt);
    const end = Math.min(Math.max(rawEnd, start), bounds.dayEnd);
    const key = iv.elementTypeId ?? "";
    let lane = lanes.get(key);
    if (!lane) {
      lane = { id: key || "uden-type", label: iv.elementTypeName ?? "Uden type", bars: [], totalSeconds: 0 };
      lanes.set(key, lane);
    }
    const tone = iv.status === "open" ? "active" : iv.isRework ? "alert" : "default";
    const pieces = bounds.calendar && end > start ? splitByShift(start, end, bounds.calendar) : [];
    if (pieces.length === 0) lane.bars.push({ interval: iv, start, end, tone });
    for (const piece of pieces) {
      lane.bars.push({ interval: iv, start: piece.start, end: piece.end, tone: piece.inShift ? tone : "overtime" });
    }
    lane.totalSeconds += iv.duration.seconds ?? 0;
    passes++;
    spans.push([start, end]);
    first = Math.min(first, start);
    last = Math.max(last, end);
  }

  const overtimeSeconds = bounds.calendar ? Math.round(stationOvertimeMs(spans, bounds.calendar) / 1000) : 0;
  if (lanes.size === 0) {
    return { axisStart: bounds.dayStart, axisEnd: bounds.dayEnd, lanes: [], passes, missingOut, shifts, overtimeSeconds };
  }

  // The shift hours, widened to the bars.
  if (shifts.length > 0) {
    first = Math.min(first, shifts[0][0]);
    last = Math.max(last, shifts[shifts.length - 1][1]);
  }
  const axisStart = Math.max(bounds.dayStart, Math.floor(first / HOUR) * HOUR);
  let axisEnd = Math.min(bounds.dayEnd, Math.ceil(last / HOUR) * HOUR);
  if (axisEnd <= axisStart) axisEnd = Math.min(bounds.dayEnd, axisStart + HOUR);
  return { axisStart, axisEnd, lanes: [...lanes.values()], passes, missingOut, shifts, overtimeSeconds };
}

/**
 * Time outside the shifts covered by any of the spans, in milliseconds.
 * Overlapping spans count once: the station's overtime, not the passes'.
 */
export function stationOvertimeMs(spans: ReadonlyArray<readonly [number, number]>, calendar: WorkCalendar): number {
  const sorted = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curStart = NaN;
  let curEnd = NaN;
  for (const [a, b] of sorted) {
    if (a <= curEnd) {
      curEnd = Math.max(curEnd, b);
      continue;
    }
    if (curEnd > curStart) total += overtimeMsBetween(curStart, curEnd, calendar);
    curStart = a;
    curEnd = b;
  }
  if (curEnd > curStart) total += overtimeMsBetween(curStart, curEnd, calendar);
  return total;
}

/**
 * The top of the trend chart's scale: the largest weekly time per piece or
 * normal plus a tenth, rounded up to a whole minute (at least one). Null when no week
 * has a figure.
 */
export function trendScaleMax(points: ReadonlyArray<StationTrendPoint>): number | null {
  let max = 0;
  for (const p of points) {
    max = Math.max(max, p.timePerPiece.seconds ?? 0, p.normalSeconds ?? 0);
  }
  if (max <= 0) return null;
  // A tenth of headroom, so a normal mark at the top stays visible.
  return Math.max(60, Math.ceil((max * 1.1) / 60) * 60);
}
