// Welds per week as columns on a fixed axis, with the planned and the max
// capacity as lines. Only this page needs it: @optipeople/ui's SeriesChart
// scales its axis to the data and has no lines over columns, and here the
// same number of welds must have the same height in every week and in both
// charts (lib/reports/weld-axis.ts). Plain markup, no client code.

import type { CSSProperties } from "react";
import { formatNumber } from "@/lib/reports";
import { axisHeight, type WeldAxis } from "@/lib/reports/weld-axis";

export interface WeldChartWeek {
  weekStart: string;
  isoWeek: number;
  /** Null: no data for the week, no column. */
  welds: number | null;
  plannedWelds: number | null;
  maxWelds: number | null;
  /** Small text under the week, e.g. "indtil nu". */
  hint?: string;
}

const PLOT_HEIGHT = 240;
const BAR = "var(--ds-blue-primary)";
const PLANNED = "var(--ds-orange)";
const MAX = "var(--ds-red)";
const muted = "text-[var(--ds-grey-medium-05)]";

/** A capacity line across one week's slot, at its height on the axis. Off the axis: not drawn. */
function Line({ value, axis, color, dashed }: { value: number | null; axis: WeldAxis; color: string; dashed?: boolean }) {
  if (value == null || value <= 0 || value > axis.max) return null;
  return (
    <span
      aria-hidden
      className="absolute inset-x-0 z-10"
      style={{
        bottom: `${(value / axis.max) * 100}%`,
        borderTop: `2px ${dashed ? "dashed" : "solid"} ${color}`,
        transform: "translateY(50%)",
      }}
    />
  );
}

function LegendItem({ label, swatch }: { label: string; swatch: CSSProperties }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden className="inline-block w-4" style={swatch} />
      {label}
    </span>
  );
}

export function WeldChart({
  weeks,
  axis,
  title,
  valueLabel,
  noDataLabel = "Ingen data",
}: {
  weeks: WeldChartWeek[];
  axis: WeldAxis;
  /** For screen readers. */
  title: string;
  /** Legend name of the columns. */
  valueLabel: string;
  noDataLabel?: string;
}) {
  const hasPlanned = weeks.some((w) => w.plannedWelds != null);
  const hasMax = weeks.some((w) => w.maxWelds != null);
  const summary = weeks
    .map((w) => `uge ${w.isoWeek}: ${w.welds == null ? noDataLabel.toLowerCase() : formatNumber(w.welds)}`)
    .join(", ");
  return (
    <figure className="m-0" role="img" aria-label={`${title}. ${summary}.`}>
      <div className="flex text-[12px] leading-[16px]">
        {/* Axis labels */}
        <div aria-hidden className={`relative w-10 shrink-0 tabular-nums ${muted}`} style={{ height: PLOT_HEIGHT, marginTop: 24 }}>
          {axis.ticks.map((t) => (
            <span
              key={t}
              className="absolute right-2"
              style={{ bottom: `${(t / axis.max) * 100}%`, transform: "translateY(50%)" }}
            >
              {formatNumber(t)}
            </span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          {/* Plot: 24px above the axis top for the value of a full or cut-off column. */}
          <div className="relative" style={{ height: PLOT_HEIGHT + 24, paddingTop: 24 }}>
            <div aria-hidden className="absolute inset-x-0 bottom-0" style={{ height: PLOT_HEIGHT }}>
              {axis.ticks.map((t) => (
                <span
                  key={t}
                  className="absolute inset-x-0 border-t border-[var(--ds-grey-light-02)]"
                  style={{ bottom: `${(t / axis.max) * 100}%` }}
                />
              ))}
            </div>
            <div className="relative flex h-full" aria-hidden>
              {weeks.map((w) => {
                const h = w.welds == null ? null : axisHeight(w.welds, axis);
                return (
                  <div key={w.weekStart} className="relative h-full min-w-0 flex-1">
                    <Line value={w.plannedWelds} axis={axis} color={PLANNED} dashed />
                    <Line value={w.maxWelds} axis={axis} color={MAX} />
                    {h == null ? (
                      <span className={`absolute inset-x-0 bottom-2 text-center ${muted}`}>{noDataLabel}</span>
                    ) : (
                      <div
                        className="absolute bottom-0 left-1/2 w-[46%] max-w-[72px] -translate-x-1/2"
                        style={{ height: `${h.percent}%` }}
                      >
                        <span
                          className={`absolute inset-x-[-24px] bottom-full mb-1 whitespace-nowrap text-center tabular-nums ${
                            h.cut ? "font-bold text-[var(--ds-red-dark)]" : "text-[var(--ds-grey-dark-09)]"
                          }`}
                        >
                          {formatNumber(w.welds ?? 0)}
                        </span>
                        <div className="h-full w-full rounded-t-[2px]" style={{ background: BAR, minHeight: w.welds ? 2 : 0 }} />
                        {h.cut && (
                          // Break mark: the column goes on above the axis.
                          <span
                            className="absolute inset-x-[-3px] top-[10px] h-[7px] bg-[var(--ds-white,#fff)]"
                            style={{ transform: "skewY(-12deg)" }}
                          />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          {/* Week labels */}
          <div aria-hidden className="flex border-t border-[var(--ds-grey-medium-04)] pt-1">
            {weeks.map((w) => (
              <div key={w.weekStart} className="min-w-0 flex-1 text-center">
                <div className="text-[var(--ds-grey-dark-09)]">Uge {w.isoWeek}</div>
                {w.hint && <div className={muted}>{w.hint}</div>}
              </div>
            ))}
          </div>
        </div>
      </div>
      <figcaption className={`mt-3 flex flex-wrap gap-x-4 gap-y-1 pl-10 text-[12px] leading-[16px] ${muted}`}>
        <LegendItem label={valueLabel} swatch={{ height: 10, background: BAR }} />
        {hasPlanned && <LegendItem label="Planlagt" swatch={{ borderTop: `2px dashed ${PLANNED}` }} />}
        {hasMax && <LegendItem label="Maks." swatch={{ borderTop: `2px solid ${MAX}` }} />}
        <span>Fast skala: 0 til {formatNumber(axis.max)} svejsninger. En søjle over skalaen er skåret af, tallet står over.</span>
      </figcaption>
    </figure>
  );
}
