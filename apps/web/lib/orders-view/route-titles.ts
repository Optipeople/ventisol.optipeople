// The hover texts of the route Gantt: what a bar, one pass on it and a marked
// stretch say. Pure: the step and its geometry in, the text out. The component
// only puts them in `title`.

import { SCHIRMER_CUT_CAP_SECONDS } from "@/lib/derive";
import { formatCount, formatDayTime, formatDuration } from "@/lib/reports/format";
import { formatDateTime } from "@/lib/time";
import type { GanttTone } from "./gantt";

export const TONE_LABEL: Record<GanttTone, string> = { work: "Produktionstid", wait: "Ventetid" };

interface TitleStep {
  kind: "work" | "wait";
  source: string;
  duration: { seconds: number | null };
  work: { seconds: number | null };
  wait: { seconds: number | null };
  labels: { firstAt: string; lastAt: string; count: number } | null;
}

interface TitleBar {
  tone: GanttTone;
  open: boolean;
  start: number;
  end: number;
  segments: unknown[] | null;
}

const lines = (parts: string[]) => parts.filter(Boolean).join("\n");

/**
 * The hover text of a bar. A step drawn as stretches of work says what it is
 * made from: the work and the waiting between, and on Schirmer the labels.
 * `apart` (passesApart): Pakning beside Montage, with no time between its
 * passes that is its own.
 */
export function barTitle(label: string, step: TitleStep, bar: TitleBar, apart: boolean): string {
  const going = bar.open ? ", i gang" : "";
  const period = `${formatDateTime(bar.start)} til ${bar.open ? "nu" : formatDateTime(bar.end)}`;
  if (apart) {
    return lines([
      `${label}: Produktionstid${going}`,
      period,
      `Tid: ${formatDuration(step.duration.seconds)}`,
      "Mellem passagerne var ordren ved andre trin.",
    ]);
  }
  if (bar.segments && bar.segments.length === 0) {
    // No pass that counts as work: the step is all waiting.
    return lines([`${label}: Ventetid${going}`, period, `Ventetid: ${formatDuration(step.wait.seconds)}`]);
  }
  if (bar.segments) {
    return lines([
      `${label}: Produktionstid og ventetid${going}`,
      period,
      step.labels
        ? `Første label: ${formatDayTime(step.labels.firstAt)}. Sidste label: ${formatDayTime(step.labels.lastAt)} (${formatCount(step.labels.count, "del", "dele")})`
        : "",
      `Produktionstid: ${formatDuration(step.work.seconds)}`,
      `${step.labels ? "Ventetid mellem delene" : "Ventetid"}: ${formatDuration(step.wait.seconds)}`,
      step.labels
        ? `Målt af maskinen ud fra labeltiderne. Hver del regnes fra forrige label på maskinen, højst ${SCHIRMER_CUT_CAP_SECONDS / 60} min.`
        : "",
    ]);
  }
  return lines([
    `${label}: ${TONE_LABEL[bar.tone]}${going}`,
    period,
    `Tid: ${formatDuration(step.duration.seconds)}`,
    step.source === "machine" ? "Målt af maskinen" : "",
    step.kind === "work" && step.wait.seconds ? `Heraf ventetid: ${formatDuration(step.wait.seconds)}` : "",
  ]);
}

/**
 * The hover text of one pass at the stations: where, when and how long. The
 * length is from its two instants, so it is on the wall clock whichever clock
 * the page prints, and says so.
 */
export function segmentTitle(label: string, seg: { start: number; end: number; label: string | null }): string {
  return lines([
    `${label}: ${seg.label ?? "Produktionstid"}`,
    `${formatDateTime(seg.start)} til ${formatDateTime(seg.end)}`,
    `Produktionstid: ${formatDuration((seg.end - seg.start) / 1000)} (hele døgnet)`,
  ]);
}

/** The hover text of a marked stretch: the reason, and its times. */
export function markTitle(label: string, mark: { kind: GanttTone; start: number; end: number }, note: { text: string } | undefined): string {
  return lines([
    `${label}: Afvigelse`,
    note?.text ?? "",
    mark.end > mark.start
      ? `${formatDateTime(mark.start)} til ${formatDateTime(mark.end)} (${TONE_LABEL[mark.kind].toLowerCase()})`
      : formatDateTime(mark.start),
  ]);
}
