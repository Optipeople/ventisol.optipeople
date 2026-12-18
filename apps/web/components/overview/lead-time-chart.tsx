"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { CHART_BLUE, CHART_GREY, StackedColumnChart, type ColumnPoint } from "@optipeople/ui/blocks";
import { formatDuration, monthTitle, NO_DATA, weekTitle } from "@/lib/reports/format";
import type { LeadTimePoint } from "@/lib/reports/types";

const SERIES = [
  { label: "Produktionstid", color: CHART_BLUE },
  { label: "Ventetid", color: CHART_GREY },
];

/** Plot height at the least. Also the height before the first measurement. */
const MIN_HEIGHT = 260;
/** Legend (14 + 12) and the x labels (4 + 14) around the plot. */
const CHROME = 44;

const hours = (seconds: number | null) => (seconds == null ? 0 : seconds / 3600);

function tick(h: number): string {
  if (h === 0) return "0";
  return h >= 1 ? `${Math.round(h * 10) / 10} t`.replace(".", ",") : `${Math.round(h * 60)} min`;
}

/**
 * "Gennemløbstid pr. ordre, uge for uge": average lead time per bucket,
 * stacked as work and waiting. Values are hours on the chart, the tooltip and
 * the screen reader table say them as "11 t 20 min".
 *
 * The chart fills the height its parent gives it (the card sits in a grid row
 * next to the taller bottleneck card), never less than MIN_HEIGHT. The chart
 * is absolutely placed so it never adds to the row's height itself.
 */
export function LeadTimeChart({ points }: { points: LeadTimePoint[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(MIN_HEIGHT);

  const columns: ColumnPoint[] = points.map((p) => {
    const title = p.bucket === "week" ? weekTitle(p.bucketStart) : monthTitle(p.bucketStart);
    const orders = p.ordersPacked === 1 ? "1 ordre" : `${p.ordersPacked} ordrer`;
    return {
      label: p.bucket === "week" ? `Uge ${p.label}` : p.label,
      tooltipLabel: `${title} (${orders}, i alt ${formatDuration(p.lead.seconds)})`,
      values: [hours(p.work.seconds), hours(p.wait.seconds)],
    };
  });
  const hasData = columns.some((c) => c.values.some((v) => v > 0));

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setHeight(Math.max(MIN_HEIGHT, Math.floor(el.clientHeight - CHROME)));
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasData]);

  const chart = (
    <StackedColumnChart
      series={SERIES}
      points={columns}
      height={height}
      formatValue={(h) => formatDuration(Math.round(h * 3600))}
      formatTick={tick}
      tableCaption="Gennemløbstid pr. ordre, produktionstid og ventetid"
      rowHeader="Periode"
      emptyLabel={`${NO_DATA}: ingen ordrer er pakket i perioden.`}
    />
  );

  if (!hasData) return chart;

  return (
    <div ref={box} className="relative flex-1" style={{ minHeight: MIN_HEIGHT + CHROME }}>
      <div className="absolute inset-0">{chart}</div>
    </div>
  );
}
