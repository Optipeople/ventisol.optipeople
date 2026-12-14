// The capacity page's chart and order table. Figures from lib/reports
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
import { SeriesChart, type SeriesPayload } from "@optipeople/ui/reports";
import { formatNumber, type CapacityOrder, type CapacityWeek } from "@/lib/reports";
import { formatDisplayDay } from "@/lib/time";
import { weekOfDay } from "@/lib/weekplan/week";

const muted = "text-[var(--ds-grey-medium-05)]";

/** Load above capacity. A week without a capacity figure is never over. */
export function isOverCapacity(w: CapacityWeek): boolean {
  return w.capacityElements != null && w.loadElements > w.capacityElements;
}

/**
 * Load and capacity per week as columns side by side. Capacity becomes a
 * line over the load columns once @optipeople/ui ships SeriesChart's
 * seriesType prop (seriesType={{ capacity: "line" }}).
 */
export function CapacityChart({ weeks }: { weeks: CapacityWeek[] }) {
  const hasCapacity = weeks.some((w) => w.capacityElements != null);
  const payload: SeriesPayload = {
    unit: "stk.",
    buckets: weeks.map((w) => ({
      start: `${w.weekStart}T00:00:00Z`,
      isoYear: weekOfDay(w.weekStart).year,
      isoWeek: w.isoWeek,
    })),
    series: [
      { id: "load", label: "Belastning", kind: "metric", values: weeks.map((w) => w.loadElements) },
      ...(hasCapacity
        ? [{ id: "capacity", label: "Kapacitet", kind: "metric" as const, values: weeks.map((w) => w.capacityElements) }]
        : []),
    ],
  };
  return (
    <SeriesChart
      payload={payload}
      type="column"
      height={280}
      title="Belastning mod kapacitet uge for uge"
    />
  );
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
          <DataTableHeader align="right">Tilbage</DataTableHeader>
          <DataTableHeader>Status</DataTableHeader>
        </DataTableHead>
        <DataTableBody>
          {weeks.map((w) => {
            const inWeek = orders.filter((o) => o.weekStart === w.weekStart);
            const over = isOverCapacity(w);
            return (
              <Fragment key={w.weekStart}>
                <DataTableRow>
                  <DataTableCell colSpan={7} className="bg-[var(--ds-grey-light-01)]">
                    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="font-bold">Uge {w.isoWeek}</span>
                      <span className={`tabular-nums ${muted}`}>
                        {formatNumber(w.loadElements)} elementer
                        {w.capacityElements != null ? ` mod ${formatNumber(w.capacityElements)} i kapacitet` : ""}
                        {`, ${w.orders === 1 ? "1 ordre" : `${formatNumber(w.orders)} ordrer`}`}
                      </span>
                      {over && (
                        <Tag size="small" variant="issue">
                          Over kapacitet
                        </Tag>
                      )}
                    </span>
                  </DataTableCell>
                </DataTableRow>
                {inWeek.length === 0 ? (
                  <DataTableRow>
                    <DataTableCell colSpan={7} className={muted}>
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
                      <DataTableCell align="right" className="tabular-nums">
                        {o.finishedElements > 0 ? formatNumber(o.finishedElements) : <span className={muted}>0</span>}
                      </DataTableCell>
                      <DataTableCell align="right" className="font-bold tabular-nums">
                        {formatNumber(o.remainingElements)}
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
