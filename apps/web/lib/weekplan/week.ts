// The week of the plan in the URL: ?uge=2026-48 (ISO year and week). Pure.

import { addDays, dayKey, isoWeek, startOfWeek } from "@/lib/time";

export interface PlanWeek {
  year: number;
  week: number;
}

/** "2026-48" to { year: 2026, week: 48 }, else null. */
export function parseWeekParam(value: string | null | undefined): PlanWeek | null {
  const m = /^(\d{4})-(\d{1,2})$/.exec((value ?? "").trim());
  if (!m) return null;
  const year = Number(m[1]);
  const week = Number(m[2]);
  if (year < 2000 || year > 2100 || week < 1 || week > weeksIn(year)) return null;
  return { year, week };
}

export function weekParam(w: PlanWeek): string {
  return `${w.year}-${String(w.week).padStart(2, "0")}`;
}

/** The ISO week a day is in: the year is the year of its Thursday. */
export function weekOfDay(isoDay: string): PlanWeek {
  const thursday = addDays(startOfWeek(isoDay), 3);
  return { year: Number(thursday.slice(0, 4)), week: isoWeek(isoDay) };
}

/** 52 or 53: the week of 28 December is the year's last. */
export function weeksIn(year: number): number {
  return isoWeek(`${year}-12-28`);
}

/** The Monday of an ISO week, yyyy-MM-dd. */
export function mondayOf(w: PlanWeek): string {
  // 4 January is always in week 1.
  return addDays(startOfWeek(`${w.year}-01-04`), (w.week - 1) * 7);
}

export function shiftWeek(w: PlanWeek, weeks: number): PlanWeek {
  return weekOfDay(addDays(mondayOf(w), weeks * 7));
}

/** The plan's default: the week that starts next, as the office plans ahead. */
export function defaultPlanWeek(now: number): PlanWeek {
  return shiftWeek(weekOfDay(dayKey(now)), 1);
}

/** "23/11" for 2026-11-23. */
export function shortDate(isoDay: string): string {
  return `${isoDay.slice(8, 10)}/${isoDay.slice(5, 7)}`;
}

/** "23/11–29/11", Monday to Sunday; "28/12–03/01" across New Year. */
export function weekRange(w: PlanWeek): string {
  const monday = mondayOf(w);
  return `${shortDate(monday)}–${shortDate(addDays(monday, 6))}`;
}

/** "23/11–29/11 2026", or "28/12 2026–03/01 2027" when the week spans New Year. */
export function weekRangeWithYear(w: PlanWeek): string {
  const monday = mondayOf(w);
  const sunday = addDays(monday, 6);
  return monday.slice(0, 4) === sunday.slice(0, 4)
    ? `${weekRange(w)} ${monday.slice(0, 4)}`
    : `${shortDate(monday)} ${monday.slice(0, 4)}–${shortDate(sunday)} ${sunday.slice(0, 4)}`;
}

/** "Uge 48 (23/11–29/11)"; the ISO year after the number when it is not `year`. */
export function weekChoiceLabel(w: PlanWeek, year: number): string {
  return `Uge ${w.week}${w.year === year ? "" : `, ${w.year}`} (${weekRange(w)})`;
}

/**
 * The weeks the week picker offers: `before` weeks before `around` to `after`
 * weeks after it, oldest first, with `selected` added in its place when it
 * falls outside.
 */
export function weekChoices(around: PlanWeek, selected: PlanWeek, before = 12, after = 26): PlanWeek[] {
  const weeks: PlanWeek[] = [];
  for (let i = -before; i <= after; i++) weeks.push(shiftWeek(around, i));
  const key = (w: PlanWeek) => w.year * 100 + w.week;
  if (!weeks.some((w) => key(w) === key(selected))) {
    weeks.push(selected);
    weeks.sort((a, b) => key(a) - key(b));
  }
  return weeks;
}
