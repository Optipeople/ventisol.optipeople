// The two order lists of the Ordrer tab. Sorted and paged on the server: the
// headers are links (lib/orders-view/params.ts), each row opens the order.

import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@optipeople/ui";
import { SortHeader, TableFrame } from "@optipeople/ui/blocks";
import {
  formatDayTime,
  formatDuration,
  formatForecast,
  formatNumber,
  NO_DATA,
  restSeconds,
} from "@/lib/reports/format";
import type { AllOrderRow, FinishedOrderRow, InProgressOrderRow } from "@/lib/reports/types";
import {
  orderHref,
  sortHref,
  type AllSort,
  type AllView,
  type FinishedSort,
  type FinishedView,
  type InProgressSort,
  type InProgressView,
} from "@/lib/orders-view/params";
import { NO_MANUAL_STATE, type MoveTarget, type OrderManualState } from "@/lib/manual-events/labels";
import { DeliveryStatusTag } from "./delivery-status-tag";
import { ManualBadges, OrderManualMenu, type ManualOrderStatus } from "./manual-actions";

/** The manual events of the rows on the page (lib/manual-events), and whether the user may set them. */
export interface ManualProps {
  states: Readonly<Record<number, OrderManualState>>;
  targets: ReadonlyArray<MoveTarget>;
  canEdit: boolean;
}

/** The narrow column right after the order number: the row's menu of manual events. */
function ManualCell({ manual, orderNo, status }: { manual?: ManualProps; orderNo: number; status: ManualOrderStatus }) {
  if (!manual?.canEdit) return null;
  return (
    <DataTableCell className="w-[40px] !px-0 text-center">
      <OrderManualMenu
        orderNo={orderNo}
        status={status}
        state={manual.states[orderNo] ?? NO_MANUAL_STATE}
        targets={manual.targets}
      />
    </DataTableCell>
  );
}

function ManualHeader({ manual }: { manual?: ManualProps }) {
  return manual?.canEdit ? <DataTableHeader className="w-[40px] !px-0">{""}</DataTableHeader> : null;
}

function Badges({ manual, orderNo }: { manual?: ManualProps; orderNo: number }) {
  const state = manual?.states[orderNo];
  return state ? (
    <span className="ml-2 align-middle">
      <ManualBadges state={state} />
    </span>
  ) : null;
}

const muted = "text-[var(--ds-grey-medium-05)]";

function Customer({ customer, caseName }: { customer: string | null; caseName: string | null }) {
  return (
    <div className="min-w-[160px] max-w-[280px]">
      <div className="truncate" title={customer ?? undefined}>
        {customer ?? <span className={muted}>Ukendt kunde</span>}
      </div>
      {caseName && (
        <div className={`truncate text-[12px] leading-[16px] ${muted}`} title={caseName}>
          {caseName}
        </div>
      )}
    </div>
  );
}

function Elements({ row, packed }: { row: { elements: number; expectedSource: string }; packed?: number }) {
  const noList = row.expectedSource === "scans";
  return (
    <span title={noList ? "Uden produktionsliste: kun de scannede elementer" : undefined}>
      {packed != null ? `${formatNumber(packed)} af ${formatNumber(row.elements)}` : formatNumber(row.elements)}
      {noList && <span className={muted}>*</span>}
    </span>
  );
}

/** "Uge 47" (or "Uge 47, 2026" given the year) with the deadline as a tooltip, or "Ingen leveringsuge". */
function DeliveryWeek({ week, dueAt, year }: { week: number | null; dueAt: string | null; year?: number | null }) {
  if (week == null) return <span className={muted}>Ingen leveringsuge</span>;
  return (
    <span title={dueAt ? `Frist ${formatDayTime(dueAt)}` : undefined}>
      Uge {week}
      {year != null && `, ${year}`}
    </span>
  );
}

export function FinishedOrdersTable({
  rows,
  view,
  manual,
}: {
  rows: FinishedOrderRow[];
  view: FinishedView;
  manual?: ManualProps;
}) {
  const head = (key: FinishedSort, label: string, align?: "right") => (
    <SortHeader href={sortHref(view, key)} active={view.sort === key} direction={view.dir} align={align}>
      {label}
    </SortHeader>
  );
  return (
    <TableFrame>
      <DataTable stickyHeader>
        <DataTableHead>
          {head("order", "Ordre")}
          <ManualHeader manual={manual} />
          {head("customer", "Kunde")}
          {head("elements", "Elementer", "right")}
          <DataTableHeader>Leveringsuge</DataTableHeader>
          {head("start", "Start")}
          {head("packed", "Pakket")}
          {head("status", "Status")}
          {head("work", "Produktionstid", "right")}
          {head("lead", "Gennemløbstid", "right")}
          {head("wait", "Heraf ventetid", "right")}
        </DataTableHead>
        <DataTableBody>
          {rows.map((r) => (
            <DataTableRow key={r.orderNo} href={orderHref(r.orderNo, view.clock)}>
              <DataTableCell className="font-bold tabular-nums">{r.orderNo}</DataTableCell>
              <ManualCell manual={manual} orderNo={r.orderNo} status="packed" />
              <DataTableCell>
                <Customer customer={r.customer} caseName={r.caseName} />
              </DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                <Elements row={r} />
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap">
                <DeliveryWeek week={r.deliveryWeek} dueAt={r.dueAt} />
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">{formatDayTime(r.startAt)}</DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">{formatDayTime(r.packedAt)}</DataTableCell>
              <DataTableCell className="whitespace-nowrap">
                <DeliveryStatusTag status={r.status} label={r.statusLabel} />
                <Badges manual={manual} orderNo={r.orderNo} />
              </DataTableCell>
              <DataTableCell
                align="right"
                className="whitespace-nowrap tabular-nums"
                title="Produktionstid: gennemløbstid minus ventetid"
              >
                {formatDuration(restSeconds(r.lead.seconds, r.wait.seconds, r.work.seconds))}
              </DataTableCell>
              <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                {formatDuration(r.lead.seconds)}
              </DataTableCell>
              <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                {formatDuration(r.wait.seconds)}
              </DataTableCell>
            </DataTableRow>
          ))}
        </DataTableBody>
      </DataTable>
    </TableFrame>
  );
}

export function AllOrdersTable({ rows, view, manual }: { rows: AllOrderRow[]; view: AllView; manual?: ManualProps }) {
  const head = (key: AllSort, label: string, align?: "right") => (
    <SortHeader href={sortHref(view, key)} active={view.sort === key} direction={view.dir} align={align}>
      {label}
    </SortHeader>
  );
  const day = (iso: string | null) => (iso ? formatDayTime(iso) : <span className={muted}>{NO_DATA}</span>);
  return (
    <TableFrame>
      <DataTable stickyHeader>
        <DataTableHead>
          {head("order", "Ordre")}
          <ManualHeader manual={manual} />
          {head("customer", "Kunde")}
          {head("elements", "Elementer", "right")}
          {head("delivery", "Leveringsuge")}
          {head("first_scan", "Start")}
          {head("last_scan", "Seneste scanning")}
          {head("status", "Status")}
        </DataTableHead>
        <DataTableBody>
          {rows.map((r) => (
            <DataTableRow key={r.orderNo} href={orderHref(r.orderNo, view.clock)}>
              <DataTableCell className="font-bold tabular-nums">{r.orderNo}</DataTableCell>
              <ManualCell manual={manual} orderNo={r.orderNo} status={r.status} />
              <DataTableCell>
                <Customer customer={r.customer} caseName={r.caseName} />
              </DataTableCell>
              <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                {r.elements == null ? (
                  <span className={muted}>{NO_DATA}</span>
                ) : r.status === "in_progress" && r.elementsPacked != null ? (
                  `${formatNumber(r.elementsPacked)} af ${formatNumber(r.elements)}`
                ) : (
                  formatNumber(r.elements)
                )}
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap">
                <DeliveryWeek week={r.deliveryWeek} dueAt={r.dueAt} year={r.deliveryYear} />
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">{day(r.firstScanAt)}</DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">{day(r.lastScanAt)}</DataTableCell>
              <DataTableCell
                className={r.status === "not_started" ? `whitespace-nowrap ${muted}` : "whitespace-nowrap"}
                title={r.hasDocument ? undefined : "Uden produktionsliste"}
              >
                {r.statusLabel}
                {!r.hasDocument && <span className={muted}>*</span>}
                <Badges manual={manual} orderNo={r.orderNo} />
              </DataTableCell>
            </DataTableRow>
          ))}
        </DataTableBody>
      </DataTable>
    </TableFrame>
  );
}

export function InProgressOrdersTable({
  rows,
  view,
  manual,
}: {
  rows: InProgressOrderRow[];
  view: InProgressView;
  manual?: ManualProps;
}) {
  const head = (key: InProgressSort, label: string, align?: "right") => (
    <SortHeader href={sortHref(view, key)} active={view.sort === key} direction={view.dir} align={align}>
      {label}
    </SortHeader>
  );
  return (
    <TableFrame>
      <DataTable stickyHeader>
        <DataTableHead>
          {head("order", "Ordre")}
          <ManualHeader manual={manual} />
          {head("customer", "Kunde")}
          {head("elements", "Pakket", "right")}
          {head("start", "Start")}
          <DataTableHeader>Er nu ved</DataTableHeader>
          {head("elapsed", "Tid indtil nu", "right")}
          {head("forecast", "Forventet klar")}
          {head("due", "Leveringsuge")}
          <DataTableHeader>Status</DataTableHeader>
        </DataTableHead>
        <DataTableBody>
          {rows.map((r) => (
            <DataTableRow key={r.orderNo} href={orderHref(r.orderNo, view.clock)}>
              <DataTableCell className="font-bold tabular-nums">{r.orderNo}</DataTableCell>
              <ManualCell manual={manual} orderNo={r.orderNo} status="in_progress" />
              <DataTableCell>
                <Customer customer={r.customer} caseName={r.caseName} />
              </DataTableCell>
              <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                <Elements row={r} packed={r.elementsPacked} />
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">{formatDayTime(r.startAt)}</DataTableCell>
              <DataTableCell className="max-w-[220px]">
                <span className="line-clamp-2" title={`Seneste scanning ${formatDayTime(r.lastScanAt)}`}>
                  {r.currentLabel}
                </span>
              </DataTableCell>
              <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                {formatDuration(r.elapsed.seconds)}
              </DataTableCell>
              <DataTableCell
                className="whitespace-nowrap"
                title={
                  r.forecastBasis === "seen_elements" ? "Kun for de scannede elementer: der er ingen produktionsliste" : undefined
                }
              >
                {r.forecastReadyAt ? formatForecast(r.forecastReadyAt) : <span className={muted}>{NO_DATA}</span>}
                {r.forecastBasis === "seen_elements" && <span className={muted}>*</span>}
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap">
                <DeliveryWeek week={r.deliveryWeek} dueAt={r.dueAt} />
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap">
                <DeliveryStatusTag status={r.status} label={r.statusLabel} />
                <Badges manual={manual} orderNo={r.orderNo} />
              </DataTableCell>
            </DataTableRow>
          ))}
        </DataTableBody>
      </DataTable>
    </TableFrame>
  );
}
