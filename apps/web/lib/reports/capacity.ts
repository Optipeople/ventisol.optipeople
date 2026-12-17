// Small rules of the capacity page (/kapacitet) that are not drawing: where a
// week stands against the two capacity lines, and the note under a production
// week. Figures from getCapacityWeeks (lists.ts).

import type { CapacityProducedWeek, CapacityWeek } from "./types";

/** Where a week's welds stand against the two lines: over max, over planned (a warning), or within. */
export type CapacityLevel = "over_max" | "over_planned" | "ok";

/**
 * A line without a figure (the setting is missing) is never passed. Max is
 * checked first, so with settings stored the wrong way round (planned above
 * max, which Indstillinger refuses to save) a week over max is still over
 * capacity, never only a warning.
 */
export function capacityLevel(
  welds: number | null,
  lines: { maxWelds: number | null; plannedWelds: number | null }
): CapacityLevel {
  if (welds == null) return "ok";
  if (lines.maxWelds != null && welds > lines.maxWelds) return "over_max";
  if (lines.plannedWelds != null && welds > lines.plannedWelds) return "over_planned";
  return "ok";
}

/** The level of a delivery week's load. */
export function loadLevel(w: CapacityWeek): CapacityLevel {
  return capacityLevel(w.loadWelds, w);
}

const dayMonth = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", timeZone: "UTC" });

/**
 * The note on a production week: "data fra 1. dec." for the week KMW data
 * starts in (not a whole week), "indtil nu" for the week still running.
 * `dataFromDay` is the factory's day of the first KMW frame.
 */
export function producedHint(
  w: Pick<CapacityProducedWeek, "weekStart" | "partial">,
  currentWeekStart: string,
  dataFromDay: string | null
): string | undefined {
  const parts = [
    w.partial
      ? dataFromDay
        ? `data fra ${dayMonth.format(new Date(`${dataFromDay}T00:00:00Z`))}`
        : "ikke hele ugen"
      : null,
    w.weekStart === currentWeekStart ? "indtil nu" : null,
  ].filter(Boolean);
  return parts.length === 0 ? undefined : parts.join(", ");
}
