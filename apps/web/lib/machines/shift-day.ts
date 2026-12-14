// A machine's day against the factory's working hours (the work calendar
// under Indstillinger). Running time outside the shifts is overtime. Pure:
// the shift blocks come in as instants, so the page can use these too.

import { overtimeMsBetween, shiftBlocksOn } from "@/lib/derive/calendar";
import type { WorkCalendar } from "@/lib/derive/types";

const HOUR = 3_600_000;

/** A block of time as [start, end) epoch ms. */
export type Span = readonly [number, number];

/** The shift blocks of one local day as ISO instants, in order. Empty: no shift that day. */
export function shiftSpansOn(day: string, calendar: WorkCalendar): { startAt: string; endAt: string }[] {
  return shiftBlocksOn(day, calendar).map(([s, e]) => ({
    startAt: new Date(s).toISOString(),
    endAt: new Date(e).toISOString(),
  }));
}

/** Running time outside the shifts, in whole seconds. Null without any period at all. */
export function runningOvertimeSeconds(
  states: { state: string; startAt: string; endAt: string }[],
  calendar: WorkCalendar
): number | null {
  if (states.length === 0) return null;
  const ms = states
    .filter((s) => s.state === "running")
    .reduce((n, s) => n + overtimeMsBetween(Date.parse(s.startAt), Date.parse(s.endAt), calendar), 0);
  return Math.round(ms / 1000);
}

// Copenhagen is a whole number of hours off UTC, so a UTC hour is a local hour.
const floorHour = (ms: number) => Math.floor(ms / HOUR) * HOUR;
const ceilHour = (ms: number) => Math.ceil(ms / HOUR) * HOUR;

/**
 * The time axis of the day: first shift start to last shift end in whole
 * hours, widened to whole hours when there is activity outside it. Null
 * on a day without a shift: the axis then follows the activity alone.
 */
export function dayAxis(shifts: Span[], activity: Span[]): Span | null {
  if (shifts.length === 0) return null;
  let from = shifts[0][0];
  let to = shifts[shifts.length - 1][1];
  for (const [s, e] of activity) {
    if (e > s) {
      from = Math.min(from, s);
      to = Math.max(to, e);
    }
  }
  return [floorHour(from), ceilHour(to)];
}

/** [a, b) cut at the edges of the shift blocks, in order. */
export function cutByShifts(a: number, b: number, shifts: Span[]): { start: number; end: number; inShift: boolean }[] {
  if (!(b > a)) return [];
  const out: { start: number; end: number; inShift: boolean }[] = [];
  let at = a;
  for (const [s, e] of shifts) {
    const start = Math.max(s, a);
    const end = Math.min(e, b);
    if (end <= start) continue;
    if (start > at) out.push({ start: at, end: start, inShift: false });
    out.push({ start, end, inShift: true });
    at = end;
  }
  if (b > at) out.push({ start: at, end: b, inShift: false });
  return out;
}

/** One piece of the day's band. */
export interface BandPiece {
  kind: "running" | "overtime" | "stopped" | "outOfShift" | "noData";
  start: number;
  end: number;
  /** The state the piece comes from; null for the background between states. */
  stateIndex: number | null;
}

/**
 * The day's band: running cut at the shift edges (outside a shift it is
 * overtime), stopped as it is, and, when there is an axis, the time between
 * the periods as background: outside a shift, or in a shift without data.
 */
export function bandPieces(
  states: { state: "running" | "stopped"; startAt: string; endAt: string }[],
  shifts: Span[],
  axis: Span | null
): BandPiece[] {
  const pieces: BandPiece[] = [];
  const spans = states
    .map((s, i) => ({ state: s.state, start: Date.parse(s.startAt), end: Date.parse(s.endAt), i }))
    .sort((x, y) => x.start - y.start);
  let at = axis ? axis[0] : -Infinity;
  const gap = (a: number, b: number) => {
    for (const c of cutByShifts(a, b, shifts)) {
      pieces.push({ kind: c.inShift ? "noData" : "outOfShift", start: c.start, end: c.end, stateIndex: null });
    }
  };
  for (const s of spans) {
    if (axis && s.start > at) gap(at, s.start);
    if (s.state === "stopped") {
      pieces.push({ kind: "stopped", start: s.start, end: s.end, stateIndex: s.i });
    } else {
      for (const c of cutByShifts(s.start, s.end, shifts)) {
        pieces.push({ kind: c.inShift ? "running" : "overtime", start: c.start, end: c.end, stateIndex: s.i });
      }
    }
    at = Math.max(at, s.end);
  }
  if (axis && axis[1] > at) gap(at, axis[1]);
  return pieces;
}

/**
 * The hours the counter chart shows: every hour that touches a shift, and
 * every hour from the first that counted anything to the last. An hour that
 * touches no shift is overtime. Without a shift and without counts: none.
 */
export function counterHourSlots(busyHourStarts: number[], shifts: Span[]): { start: number; overtime: boolean }[] {
  const bounds: number[] = [];
  for (const h of busyHourStarts) bounds.push(floorHour(h), floorHour(h) + HOUR);
  if (shifts.length > 0) bounds.push(floorHour(shifts[0][0]), ceilHour(shifts[shifts.length - 1][1]));
  if (bounds.length === 0) return [];
  const from = Math.min(...bounds);
  const to = Math.max(...bounds);
  const out: { start: number; overtime: boolean }[] = [];
  for (let h = from; h < to; h += HOUR) {
    out.push({ start: h, overtime: !shifts.some(([s, e]) => s < h + HOUR && e > h) });
  }
  return out;
}
