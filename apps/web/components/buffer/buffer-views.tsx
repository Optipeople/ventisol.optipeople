// The buffer before assembly (KMW Buffer): the fill level over a day against
// the capacity, and the orders that have waited longest. Used on /buffer and
// on the buffer's station page. Figures from lib/reports (getBufferNow,
// getBufferDay); the drawing is @optipeople/ui.

import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@optipeople/ui";
import { EmptyState, TableFrame } from "@optipeople/ui/blocks";
import { TelemetryChart, type TelemetryPayload } from "@optipeople/ui/reports";
import type { BufferDay, BufferOrder } from "@/lib/reports/types";
import { formatDayTime, formatDuration, formatNumber } from "@/lib/reports/format";

/** Elements in the buffer slot by slot, with the capacity as a flat line. */
export function BufferFillChart({ day }: { day: BufferDay }) {
  if (day.fill.length === 0) return <EmptyState>Ingen fyldning registreret denne dag.</EmptyState>;
  const points = day.fill.map((f) => [Date.parse(f.at), f.elements] as [number, number | null]);
  const series: TelemetryPayload["series"] = [{ id: "elements", label: "Elementer i bufferen", unit: "stk.", points }];
  if (day.capacity != null) {
    const first = points[0][0];
    const last = points[points.length - 1][0];
    series.push({ id: "capacity", label: "Kapacitet", unit: "stk.", points: [[first, day.capacity], [last, day.capacity]] });
  }
  // overflow-clip: the chart's hidden table for screen readers has one row per
  // reading (288 a day). A table ignores the 1px height of sr-only, so it
  // stretched the page's scroll area by thousands of pixels. The tooltip stays
  // inside the plot, so clipping the figure hides nothing visible.
  return (
    <TelemetryChart
      payload={{ series }}
      timeZone="Europe/Copenhagen"
      height={260}
      title="Bufferens fyldning over dagen"
      className="overflow-clip"
    />
  );
}

function deliveryWeek(o: BufferOrder): string {
  return o.deliveryWeek == null ? "" : `Uge ${o.deliveryWeek}`;
}

/** The orders with parts in the buffer, the one waiting longest first. */
export function BufferOrdersTable({ orders }: { orders: BufferOrder[] }) {
  return (
    <TableFrame>
      <DataTable stickyFirstColumn>
        <DataTableHead>
          <DataTableHeader>Ordre</DataTableHeader>
          <DataTableHeader>Kunde</DataTableHeader>
          <DataTableHeader>Lev. uge</DataTableHeader>
          <DataTableHeader align="right">Dele</DataTableHeader>
          <DataTableHeader align="right">Elementer</DataTableHeader>
          <DataTableHeader>I bufferen siden</DataTableHeader>
          <DataTableHeader align="right">Ventet</DataTableHeader>
          <DataTableHeader align="right">Over 4 t</DataTableHeader>
          <DataTableHeader align="right">Over 24 t</DataTableHeader>
        </DataTableHead>
        <DataTableBody>
          {orders.map((o) => (
            <DataTableRow key={o.orderNo} href={`/ordre/${o.orderNo}`}>
              <DataTableCell className="font-bold tabular-nums">
                {o.orderNo}
              </DataTableCell>
              <DataTableCell>{o.customer ?? <span className="text-[var(--ds-grey-medium-05)]">Ukendt</span>}</DataTableCell>
              <DataTableCell className="whitespace-nowrap">{deliveryWeek(o)}</DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                {formatNumber(o.parts)}
              </DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                {formatNumber(o.elements)}
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">{formatDayTime(o.firstInAt)}</DataTableCell>
              <DataTableCell
                align="right"
                className={`whitespace-nowrap tabular-nums ${o.partsOver24h > 0 ? "font-bold text-[var(--ds-red-dark)]" : ""}`}
              >
                {formatDuration(o.waitingSeconds)}
              </DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                {o.partsOver4h > 0 ? formatNumber(o.partsOver4h) : <span className="text-[var(--ds-grey-medium-05)]">0</span>}
              </DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                {o.partsOver24h > 0 ? (
                  <span className="font-bold text-[var(--ds-red-dark)]">{formatNumber(o.partsOver24h)}</span>
                ) : (
                  <span className="text-[var(--ds-grey-medium-05)]">0</span>
                )}
              </DataTableCell>
            </DataTableRow>
          ))}
        </DataTableBody>
      </DataTable>
    </TableFrame>
  );
}
