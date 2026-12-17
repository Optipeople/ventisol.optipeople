// The capacity page's charts and tables. Figures from lib/reports
// (getCapacityWeeks); the drawing is @optipeople/ui.

import { Fragment } from "react";
import Link from "next/link";
import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
  Tag,
} from "@optipeople/ui";
import { TableFrame } from "@optipeople/ui/blocks";
import {
  formatNumber,
  type CapacityOrder,
  type CapacityProducedWeek,
  type CapacityWeek,
} from "@/lib/reports";
import { formatDisplayDay } from "@/lib/time";
import type { WeldAxis } from "@/lib/reports/weld-axis";
import { WeldChart } from "./weld-chart";

const muted = "text-[var(--ds-grey-medium-05)]";

/** Where a week's welds stand against the two lines: over max, over planned (a warning), or within. */
export type CapacityLevel = "over_max" | "over_planned" | "ok";

/** A line without a figure (the setting is missing) is never passed. */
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

function LevelTag({ level }: { level: CapacityLevel }) {
  if (level === "over_max") {
    return (
      <Tag size="small" variant="issue">
        Over kapacitet
      </Tag>
    );
  }
  if (level === "over_planned") {
    return (
      <Tag size="small" variant="warning">
        Over planlagt
      </Tag>
    );
  }
  return null;
}

/**
 * Welds still to make per delivery week against the planned and the max
 * capacity, on the fixed axis.
 */
export function CapacityChart({ weeks, axis }: { weeks: CapacityWeek[]; axis: WeldAxis }) {
  return (
    <WeldChart
      weeks={weeks.map((w) => ({ ...w, welds: w.loadWelds }))}
      axis={axis}
      title="Svejsninger der mangler mod kapacitet, pr. leveringsuge"
      valueLabel="Mangler at blive svejset"
    />
  );
}

/** Welds made per production week against the same two lines, on the same axis. */
export function ProducedChart({
  weeks,
  axis,
  currentWeekStart,
}: {
  weeks: CapacityProducedWeek[];
  axis: WeldAxis;
  currentWeekStart: string;
}) {
  return (
    <WeldChart
      weeks={weeks.map((w) => ({ ...w, hint: w.weekStart === currentWeekStart ? "indtil nu" : undefined }))}
      axis={axis}
      title="Svejsninger lavet mod kapacitet, pr. produktionsuge"
      valueLabel="Svejset"
      noDataLabel="Ingen data fra KMW"
    />
  );
}

const percent = (part: number, whole: number | null) =>
  whole == null || whole <= 0 ? null : `${formatNumber(Math.round((part / whole) * 100))} %`;

/** What KMW Weld made, week by week. `currentWeekStart` is the week still running. */
export function ProducedTable({
  weeks,
  currentWeekStart,
}: {
  weeks: CapacityProducedWeek[];
  currentWeekStart: string;
}) {
  return (
    <TableFrame>
      <DataTable>
        <DataTableHead>
          <DataTableHeader>Uge</DataTableHeader>
          <DataTableHeader align="right">Arbejdsdage</DataTableHeader>
          <DataTableHeader align="right">Svejsninger</DataTableHeader>
          <DataTableHeader align="right">Elementer</DataTableHeader>
          <DataTableHeader align="right">Planlagt</DataTableHeader>
          <DataTableHeader align="right">Maks.</DataTableHeader>
          <DataTableHeader align="right">Af planlagt</DataTableHeader>
        </DataTableHead>
        <DataTableBody>
          {weeks.map((w) => (
            <DataTableRow key={w.weekStart}>
              <DataTableCell className="whitespace-nowrap">
                <span className="font-bold">Uge {w.isoWeek}</span>
                {w.weekStart === currentWeekStart && <span className={`ml-2 ${muted}`}>indtil nu</span>}
              </DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                {formatNumber(w.workingDays)}
              </DataTableCell>
              {w.welds == null ? (
                <DataTableCell colSpan={2} align="right" className={muted}>
                  Ingen data fra KMW
                </DataTableCell>
              ) : (
                <>
                  <DataTableCell align="right" className="font-bold tabular-nums">
                    {formatNumber(w.welds)}
                  </DataTableCell>
                  <DataTableCell align="right" className="tabular-nums">
                    {formatNumber(w.elements ?? 0)}
                  </DataTableCell>
                </>
              )}
              <DataTableCell align="right" className="tabular-nums">
                {w.plannedWelds == null ? <span className={muted}>Ikke sat</span> : formatNumber(w.plannedWelds)}
              </DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                {w.maxWelds == null ? <span className={muted}>Ikke sat</span> : formatNumber(w.maxWelds)}
              </DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                {(w.welds == null ? null : percent(w.welds, w.plannedWelds)) ?? <span className={muted}>-</span>}
              </DataTableCell>
            </DataTableRow>
          ))}
        </DataTableBody>
      </DataTable>
    </TableFrame>
  );
}

const SOURCE_LABELS: Record<NonNullable<CapacityOrder["finishedSource"]>, string> = {
  packed: "pakket",
  weld: "svejset",
  scan: "scannet",
};

/** "450 planlagt, 600 maks." for the lines that are set. */
function linesText(w: { plannedWelds: number | null; maxWelds: number | null }): string {
  return [
    w.plannedWelds != null ? `${formatNumber(w.plannedWelds)} planlagt` : null,
    w.maxWelds != null ? `${formatNumber(w.maxWelds)} maks.` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** The orders behind each week's load, one group per week. */
export function CapacityOrdersTable({ weeks, orders }: { weeks: CapacityWeek[]; orders: CapacityOrder[] }) {
  return (
    <TableFrame>
      <DataTable>
        <DataTableHead>
          <DataTableHeader>Ordre</DataTableHeader>
          <DataTableHeader>Navn</DataTableHeader>
          <DataTableHeader>Levering</DataTableHeader>
          <DataTableHeader align="right">Elementer</DataTableHeader>
          <DataTableHeader align="right">Færdige</DataTableHeader>
          <DataTableHeader align="right">Svejsninger</DataTableHeader>
          <DataTableHeader align="right">Svejset</DataTableHeader>
          <DataTableHeader align="right">Mangler</DataTableHeader>
          <DataTableHeader>Status</DataTableHeader>
        </DataTableHead>
        <DataTableBody>
          {weeks.map((w) => {
            const inWeek = orders.filter((o) => o.weekStart === w.weekStart);
            const lines = linesText(w);
            return (
              <Fragment key={w.weekStart}>
                <DataTableRow>
                  <DataTableCell colSpan={9} className="bg-[var(--ds-grey-light-01)]">
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="font-bold">Uge {w.isoWeek}</span>
                      <span className={`tabular-nums ${muted}`}>
                        {w.loadWelds === 1 ? "1 svejsning mangler" : `${formatNumber(w.loadWelds)} svejsninger mangler`}
                        {lines ? ` mod ${lines}` : ""}
                        {`, ${w.loadElements === 1 ? "1 element" : `${formatNumber(w.loadElements)} elementer`}`}
                        {`, ${w.orders === 1 ? "1 ordre" : `${formatNumber(w.orders)} ordrer`}`}
                      </span>
                      <LevelTag level={loadLevel(w)} />
                    </span>
                  </DataTableCell>
                </DataTableRow>
                {inWeek.length === 0 ? (
                  <DataTableRow>
                    <DataTableCell colSpan={9} className={muted}>
                      Ingen ordrer med levering i ugen.
                    </DataTableCell>
                  </DataTableRow>
                ) : (
                  inWeek.map((o) => (
                    <DataTableRow key={`${w.weekStart}-${o.orderNo}`}>
                      <DataTableCell className="tabular-nums">
                        <Link href={`/ordre/${o.orderNo}`} className="font-bold hover:underline">
                          {o.orderNo}
                        </Link>
                      </DataTableCell>
                      <DataTableCell>{o.name ?? <span className={muted}>Ukendt</span>}</DataTableCell>
                      <DataTableCell className="whitespace-nowrap tabular-nums">
                        {o.deliveryDate ? formatDisplayDay(o.deliveryDate) : <span className={muted}>Ukendt</span>}
                      </DataTableCell>
                      <DataTableCell align="right" className="tabular-nums">
                        {formatNumber(o.elements)}
                      </DataTableCell>
                      <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                        {o.finishedElements > 0 ? (
                          <>
                            {formatNumber(o.finishedElements)}
                            {o.finishedSource && <span className={`ml-1 ${muted}`}>{SOURCE_LABELS[o.finishedSource]}</span>}
                          </>
                        ) : (
                          <span className={muted}>0</span>
                        )}
                      </DataTableCell>
                      <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                        {o.weldsEstimated && <span className={muted}>ca. </span>}
                        {formatNumber(o.welds)}
                      </DataTableCell>
                      <DataTableCell align="right" className="tabular-nums">
                        {o.weldedWelds > 0 ? formatNumber(o.weldedWelds) : <span className={muted}>0</span>}
                      </DataTableCell>
                      <DataTableCell align="right" className="whitespace-nowrap font-bold tabular-nums">
                        {o.weldsEstimated && o.remainingWelds > 0 && <span className={`font-normal ${muted}`}>ca. </span>}
                        {formatNumber(o.remainingWelds)}
                      </DataTableCell>
                      <DataTableCell>
                        <span className="flex flex-wrap gap-1">
                          {o.overdue && (
                            <Tag size="small" variant="issue">
                              Forsinket
                            </Tag>
                          )}
                          {o.started && <Tag size="small">Startet</Tag>}
                        </span>
                      </DataTableCell>
                    </DataTableRow>
                  ))
                )}
              </Fragment>
            );
          })}
        </DataTableBody>
      </DataTable>
    </TableFrame>
  );
}
