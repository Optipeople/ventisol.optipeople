// One machine's availability and production today, for the station app's
// "Maskineffektivitet" widget (GET /api/station/machine-efficiency). Schirmer
// (901), KMW Svejser (902) and KMW Buffer (904): any config.stations row of
// kind machine or buffer.
//
// The same sources as the machine day on the portal (getMachineDay in
// lib/reports/machines.ts): rpt.machine_timeline and rpt.machine_counters,
// clipped with clipMachineTimeline, and the work calendar. The counters are
// read once for the lookback (LOOKBACK_DAYS up to today, to find producing
// days off the calendar), the timeline once for the oldest of the five days
// to the end of today; shaped per day here, so a poll costs five small
// queries rather than five machine days. core.station_day_facts is not used for `days`: its
// count is not the main counter (Schirmer parts labelled, welder frames) and
// it has no stopped seconds, so its days would not match today's figures.
//
// Definitions:
//   - availability: running / (running + stopped) seconds inside the day's
//     shift blocks (the work calendar under Indstillinger), up to now. Time in
//     a shift with neither state reported counts in neither. Null when no
//     shift time has elapsed yet (before the first shift, a day without a
//     shift) or when there is no state data in it. runningSeconds and
//     stoppedSeconds are those same in-shift seconds, so the widget's figures
//     add up; running outside the shifts (overtime) shows in `states` only.
//   - main counter: mainCounterOf over every counter the machine sent in the
//     lookback (snit for Schirmer, welded for the welder, ud for the buffer), so
//     today and the earlier days count the same thing. Without any counter in
//     the lookback, label "Produceret" and zeros.
//   - days: the last five workdays, oldest first, today always last (shift or
//     not). A workday is a day with a shift block in the work calendar
//     (closed days excluded), or any other day (weekend, closed) on which the
//     main counter produced more than 0. Looking back at most LOOKBACK_DAYS.
//     Without any shift in the calendar at all, plain calendar days. Each
//     day's `produced` is the whole local day's main-counter total (overtime
//     hours included); its `availability` is the in-shift one, so null on a
//     day without shift time.
//   - state: the period around now, as rpt.today counts machines running: a
//     period that started by now and ends after now, or one still open that
//     started less than a day ago with no later period. Otherwise "unknown".
//     stateSince is that period's own start (not clipped to today).
//   - topStops: registered stops that started today, not planned, per reason,
//     an open stop counted up to now.
//   - hours: counterHourSlots (as the portal's counter chart): every hour that
//     touches a shift, widened to any hour that counted; zero-filled.
//
// The station has no portal login, so this runs as service (withService, as
// week-progress does). None of the functions read here checks app.has_role,
// so no viewer claim is needed.

import { withService } from "@/lib/db";
import { shiftBlocksOn } from "@/lib/derive/calendar";
import { mainCounterOf } from "@/lib/derive/machine";
import type { WorkCalendar } from "@/lib/derive/types";
import { counterHourSlots, type Span } from "@/lib/machines/shift-day";
import { loadCalendar } from "@/lib/readmodel/config";
import { clipMachineTimeline, counterLabel } from "@/lib/reports/machines";
import { rows } from "@/lib/reports/shared";
import { addDays, dayEnd, dayKey, dayStart } from "@/lib/time";

export type MachineState = "running" | "stopped";

export interface MachineEfficiency {
  stationNo: number;
  name: string;
  now: string;
  day: string;
  state: MachineState | "unknown";
  stateSince: string | null;
  shiftStart: string | null;
  shiftEnd: string | null;
  availability: number | null;
  runningSeconds: number;
  stoppedSeconds: number;
  counterLabel: string;
  produced: number;
  rejected: number;
  hours: { hourStart: string; produced: number }[];
  states: { startAt: string; endAt: string; state: MachineState }[];
  topStops: { reason: string; seconds: number; count: number }[];
  days: { day: string; availability: number | null; produced: number }[];
}

/** A row of rpt.machine_timeline. */
export interface TimelineRow {
  eventType: "running" | "stopped" | "stop";
  startAt: string;
  endAt: string | null;
  seconds: number | null;
  reason: string | null;
  category: string | null;
  planned: boolean | null;
}

/** A row of rpt.machine_counters. */
export interface CounterRow {
  counter: string;
  hourStart: string;
  produced: number;
  rejected: number;
}

const DAY_MS = 86_400_000;
const WORKING_DAYS = 5;
const LOOKBACK_DAYS = 21;
const TOP_STOPS = 3;
const NO_COUNTER_LABEL = "Produceret";

// ---------------------------------------------------------------------------
// Pure pieces
// ---------------------------------------------------------------------------

/** The machine's main counter among the counters it sent; null with none. */
export function mainCounter(counters: CounterRow[]): string | null {
  return mainCounterOf([...new Set(counters.map((c) => c.counter))]);
}

/** The local days on which the main counter produced more than 0. */
export function producingDays(counters: CounterRow[], main: string | null): Set<string> {
  const out = new Set<string>();
  for (const c of counters) if (c.counter === main && c.produced > 0) out.add(dayKey(Date.parse(c.hourStart)));
  return out;
}

/**
 * The last `count` workdays up to and including `today`, oldest first. Today
 * always; before it days with a shift block, and days off the calendar on
 * which the machine produced (`producing`), looking back at most
 * LOOKBACK_DAYS. A calendar without any shift: plain calendar days.
 */
export function workingDays(
  today: string,
  calendar: WorkCalendar,
  producing: ReadonlySet<string> = new Set(),
  count = WORKING_DAYS
): string[] {
  const hasShifts = Object.values(calendar.shifts).some((s) => s.length > 0);
  const out = [today];
  for (let i = 1; i <= LOOKBACK_DAYS && out.length < count; i++) {
    const d = addDays(today, -i);
    if (!hasShifts || shiftBlocksOn(d, calendar).length > 0 || producing.has(d)) out.push(d);
  }
  return out.reverse();
}

const overlap = (a: number, b: number, spans: Span[]) =>
  spans.reduce((n, [s, e]) => n + Math.max(0, Math.min(b, e) - Math.max(a, s)), 0);

/**
 * Running and stopped seconds inside the shift blocks up to now, and the
 * availability running / (running + stopped). Null availability when no
 * shift time has elapsed or neither state was reported in it.
 */
export function shiftAvailability(
  states: { state: string; startAt: string; endAt: string }[],
  shifts: Span[],
  now: number
): { availability: number | null; runningSeconds: number; stoppedSeconds: number } {
  const elapsed: Span[] = shifts.map(([s, e]): Span => [s, Math.min(e, now)]).filter(([s, e]) => e > s);
  let running = 0;
  let stopped = 0;
  for (const st of states) {
    const ms = overlap(Date.parse(st.startAt), Date.parse(st.endAt), elapsed);
    if (st.state === "running") running += ms;
    else if (st.state === "stopped") stopped += ms;
  }
  const runningSeconds = Math.round(running / 1000);
  const stoppedSeconds = Math.round(stopped / 1000);
  const total = runningSeconds + stoppedSeconds;
  return {
    availability: elapsed.length > 0 && total > 0 ? Math.round((runningSeconds / total) * 1000) / 1000 : null,
    runningSeconds,
    stoppedSeconds,
  };
}

/**
 * The state around now, as rpt.today counts a machine running: a period that
 * started by now and ends after it, or an open one (no end, no later period)
 * started less than a day ago.
 */
export function currentState(
  raw: TimelineRow[],
  now: number
): { state: MachineState | "unknown"; since: string | null } {
  const periods = raw
    .filter((r): r is TimelineRow & { eventType: MachineState } => r.eventType !== "stop")
    .filter((r) => Date.parse(r.startAt) <= now)
    .sort((a, b) => Date.parse(b.startAt) - Date.parse(a.startAt));
  const p = periods.find((r) =>
    r.endAt != null ? Date.parse(r.endAt) > now : Date.parse(r.startAt) > now - DAY_MS
  );
  // rpt.machine_timeline ends an open period where the next starts, so an
  // open row is always the newest; a closed row after it would end it.
  if (!p || (p.endAt == null && periods[0] !== p)) return { state: "unknown", since: null };
  return { state: p.eventType, since: new Date(Date.parse(p.startAt)).toISOString() };
}

/** Unplanned stops that started in [from, now], per reason, the longest first, at most `limit`. */
export function topStops(
  raw: TimelineRow[],
  from: number,
  now: number,
  limit = TOP_STOPS
): { reason: string; seconds: number; count: number }[] {
  const byReason = new Map<string, { reason: string; seconds: number; count: number }>();
  for (const r of raw) {
    if (r.eventType !== "stop" || r.planned === true) continue;
    const start = Date.parse(r.startAt);
    if (start < from || start > now) continue;
    const seconds =
      r.seconds ??
      Math.max(0, Math.round(((r.endAt != null ? Date.parse(r.endAt) : now) - start) / 1000));
    const reason = r.reason?.trim() || "Ikke registreret";
    const t = byReason.get(reason) ?? { reason, seconds: 0, count: 0 };
    t.seconds += seconds;
    t.count += 1;
    byReason.set(reason, t);
  }
  return [...byReason.values()]
    .sort((a, b) => b.seconds - a.seconds || b.count - a.count || a.reason.localeCompare(b.reason))
    .slice(0, limit);
}

/** The main counter's hours of the day, zero-filled over the shift hours and any hour that counted. */
export function hourBuckets(
  counters: CounterRow[],
  main: string | null,
  shifts: Span[]
): { hourStart: string; produced: number }[] {
  const byHour = new Map<number, number>();
  for (const c of counters) {
    if (c.counter !== main) continue;
    const h = Date.parse(c.hourStart);
    byHour.set(h, (byHour.get(h) ?? 0) + c.produced);
  }
  const busy = [...byHour].filter(([, n]) => n > 0).map(([h]) => h);
  return counterHourSlots(busy, shifts).map((s) => ({
    hourStart: new Date(s.start).toISOString(),
    produced: byHour.get(s.start) ?? 0,
  }));
}

export interface ShapeInput {
  stationNo: number;
  name: string;
  now: number;
  calendar: WorkCalendar;
  /** The workdays (workingDays), oldest first, the last one today. */
  days: string[];
  /** rpt.machine_timeline over the days. */
  timeline: TimelineRow[];
  /** rpt.machine_counters over the days or longer (the lookback). */
  counters: CounterRow[];
}

/** The widget's answer from the rows of the window. */
export function shapeMachineEfficiency(input: ShapeInput): MachineEfficiency {
  const { now, calendar, timeline, counters } = input;
  const today = input.days[input.days.length - 1];
  const main = mainCounter(counters);

  const perDay = input.days.map((day) => {
    const from = dayStart(day);
    const to = dayEnd(day);
    const shifts = shiftBlocksOn(day, calendar);
    const { states } = clipMachineTimeline(timeline, from, to, now);
    const dayCounters = counters.filter((c) => {
      const h = Date.parse(c.hourStart);
      return h >= from && h < to;
    });
    const mainCounters = dayCounters.filter((c) => c.counter === main);
    return {
      day,
      from,
      shifts,
      states,
      dayCounters,
      avail: shiftAvailability(states, shifts, now),
      produced: mainCounters.reduce((n, c) => n + c.produced, 0),
      rejected: mainCounters.reduce((n, c) => n + c.rejected, 0),
    };
  });
  const t = perDay[perDay.length - 1];
  const state = currentState(timeline, now);

  return {
    stationNo: input.stationNo,
    name: input.name,
    now: new Date(now).toISOString(),
    day: today,
    state: state.state,
    stateSince: state.since,
    shiftStart: t.shifts.length > 0 ? new Date(t.shifts[0][0]).toISOString() : null,
    shiftEnd: t.shifts.length > 0 ? new Date(t.shifts[t.shifts.length - 1][1]).toISOString() : null,
    availability: t.avail.availability,
    runningSeconds: t.avail.runningSeconds,
    stoppedSeconds: t.avail.stoppedSeconds,
    counterLabel: main != null ? counterLabel(main) : NO_COUNTER_LABEL,
    produced: t.produced,
    rejected: t.rejected,
    hours: hourBuckets(t.dayCounters, main, t.shifts),
    states: t.states.map((s) => ({ startAt: s.startAt, endAt: s.endAt, state: s.state })),
    topStops: topStops(timeline, t.from, now),
    days: perDay.map((d) => ({ day: d.day, availability: d.avail.availability, produced: d.produced })),
  };
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/** The widget's answer for one machine or buffer station; null when the station is no such station. */
export async function getMachineEfficiency(
  stationNo: number,
  now: number = Date.now()
): Promise<MachineEfficiency | null> {
  const today = dayKey(now);
  return withService(async (db) => {
    const [station] = await db.query<{ name: string }>(
      "select name from config.stations where station_no = $1 and kind in ('machine', 'buffer')",
      [stationNo]
    );
    if (!station) return null;
    const calendar = await loadCalendar(db);
    const to = new Date(dayEnd(today));
    const counters = await rows<CounterRow>(
      db,
      "select * from rpt.machine_counters($1::integer, $2::timestamptz, $3::timestamptz)",
      [stationNo, new Date(dayStart(addDays(today, -LOOKBACK_DAYS))), to]
    );
    const days = workingDays(today, calendar, producingDays(counters, mainCounter(counters)));
    const timeline = await rows<TimelineRow>(
      db,
      "select * from rpt.machine_timeline($1::integer, $2::timestamptz, $3::timestamptz)",
      [stationNo, new Date(dayStart(days[0])), to]
    );
    return shapeMachineEfficiency({ stationNo, name: station.name, now, calendar, days, timeline, counters });
  });
}
