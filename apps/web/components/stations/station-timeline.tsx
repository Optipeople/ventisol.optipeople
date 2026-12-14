import { Timeline, type TimelineBlock, type TimelineLegendItem, type TimelineTone } from "@optipeople/ui/blocks";
import type { WorkCalendar } from "@/lib/derive";
import type { TimelineInterval } from "@/lib/reports/types";
import { formatDuration } from "@/lib/reports/format";
import { positionLabel } from "@/lib/scans";
import { buildStationTimeline, type StationLaneBar } from "@/lib/stations-view/timeline";
import { dayEnd, dayStart, formatClock, formatLongDay } from "@/lib/time";

// One station's day as a timeline: a lane per element type, a bar per pass
// from In to Out. The axis follows the day's working hours; the part of a
// pass outside them is its own piece, marked as overtime. The drawing is
// Timeline from @optipeople/ui/blocks; the bar's title carries the details
// on hover. The passes table below it is the timeline's table twin.

// The Timeline block has three tones. Overtime borrows the striped "active"
// look: "alert" is rework. A tone of its own needs optipeople.ui.
const UI_TONE: Record<StationLaneBar["tone"], TimelineTone> = {
  default: "default",
  alert: "alert",
  active: "active",
  overtime: "active",
};

export function elementLabel(iv: Pick<TimelineInterval, "position" | "subPosition" | "piece">): string {
  if (iv.position == null) return "Uden position";
  return `${positionLabel(iv.position, iv.subPosition)}${iv.piece != null ? `, stk. ${iv.piece}` : ""}`;
}

function barTitle(iv: TimelineInterval, end: number, bar: StationLaneBar): string {
  const lines = [
    ...(bar.tone === "overtime" ? [`Overarbejde ${formatClock(bar.start)} til ${formatClock(bar.end)}, uden for arbejdstiden`] : []),
    `Ordre ${iv.orderNo}, ${elementLabel(iv)} (${iv.barcode})`,
    `${iv.elementTypeName ?? "Uden type"}`,
    `${formatClock(Date.parse(iv.startAt))} til ${iv.status === "open" ? "nu" : formatClock(end)}, ${formatDuration(iv.duration.seconds)}`,
  ];
  if (iv.waitBefore.seconds != null) lines.push(`Ventede ${formatDuration(iv.waitBefore.seconds)} før stationen`);
  if (iv.isRework) lines.push(`Omarbejde (gang nr. ${iv.visit ?? 2} på stationen)`);
  if (iv.status === "open") lines.push("I gang");
  if (iv.startEstimated) lines.push("Starttid regnet ud fra varigheden");
  return lines.join("\n");
}

/** Where the pass of a piece ends on the drawing: the end of its last piece. */
function passEnd(bars: ReadonlyArray<StationLaneBar>, iv: TimelineInterval): number {
  return bars.reduce((end, b) => (b.interval === iv ? Math.max(end, b.end) : end), -Infinity);
}

export function StationTimeline({
  day,
  intervals,
  now,
  calendar,
}: {
  day: string;
  intervals: TimelineInterval[];
  now: number;
  /** The working hours. Left out: no shift hours and no overtime. */
  calendar?: WorkCalendar;
}) {
  const data = buildStationTimeline(intervals, { dayStart: dayStart(day), dayEnd: dayEnd(day), now, calendar });
  if (!data || data.lanes.length === 0) return null;

  const hours = calendar
    ? data.shifts.length > 0
      ? `Arbejdstid ${data.shifts.map(([a, b]) => `${formatClock(a)} til ${formatClock(b)}`).join(" og ")}`
      : "Ingen arbejdstid"
    : `${formatClock(data.axisStart)} til ${formatClock(data.axisEnd)}`;
  const summary = [
    hours,
    `${data.passes} ${data.passes === 1 ? "passage" : "passager"}`,
    ...(data.overtimeSeconds > 0 ? [`Overarbejde ${formatDuration(data.overtimeSeconds)}`] : []),
  ].join(" · ");

  const block: TimelineBlock = {
    id: day,
    title: formatLongDay(day),
    summary,
    axisStart: data.axisStart,
    axisEnd: data.axisEnd,
    lanes: data.lanes.map((lane) => ({
      id: lane.id,
      label: lane.label,
      total: formatDuration(lane.totalSeconds),
      bars: lane.bars.map((bar, i) => ({
        id: `${bar.interval.intervalId}:${i}`,
        start: bar.start,
        end: bar.end,
        tone: UI_TONE[bar.tone],
        title: barTitle(bar.interval, passEnd(lane.bars, bar.interval), bar),
      })),
    })),
  };

  const tones = new Set(data.lanes.flatMap((lane) => lane.bars.map((b) => b.tone)));
  const legend: TimelineLegendItem[] = [
    { tone: "default", label: "Ind til ud" },
    ...(tones.has("alert") ? [{ tone: "alert" as const, label: "Omarbejde" }] : []),
  ];
  // Overtime and "I gang" share a look until the block has a tone for overtime.
  if (tones.has("active") && tones.has("overtime")) legend.push({ tone: "active", label: "I gang eller overarbejde" });
  else if (tones.has("active")) legend.push({ tone: "active", label: "I gang" });
  else if (tones.has("overtime")) legend.push({ tone: "active", label: "Overarbejde" });

  return (
    <Timeline
      blocks={[block]}
      legend={legend}
      hint="Hold musen over en bjælke for detaljer."
      formatTick={formatClock}
    />
  );
}
