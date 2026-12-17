// The way of each element of an order through the machines before the
// stations: labelled on the Schirmer, welded and corner cleaned on the KMW,
// in and out of the buffer, and the first scan at a station. From
// getOrderDetail().partPaths (rpt.order_part_paths).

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
import type { OrderPartPath } from "@/lib/reports/types";
import { formatDayTime, formatDuration } from "@/lib/reports/format";
import { positionLabel } from "@/lib/scans";

const MISSING = <span className="text-[var(--ds-grey-medium-05)]">–</span>;

function when(iso: string | null) {
  return iso ? formatDayTime(iso) : MISSING;
}

function elementName(p: OrderPartPath): string {
  if (p.position == null) return p.barcode;
  return `${positionLabel(p.position, p.subPosition)}${p.piece != null ? `, stk. ${p.piece}` : ""}`;
}

export function PartPathsTable({ paths }: { paths: OrderPartPath[] }) {
  return (
    <TableFrame>
      <DataTable stickyFirstColumn>
        <DataTableHead>
          <DataTableHeader>Element</DataTableHeader>
          <DataTableHeader>Schirmer</DataTableHeader>
          <DataTableHeader>Svejst</DataTableHeader>
          <DataTableHeader>Hjørnerenset</DataTableHeader>
          <DataTableHeader>Ind i buffer</DataTableHeader>
          <DataTableHeader>Ud af buffer</DataTableHeader>
          <DataTableHeader align="right">Tid i buffer</DataTableHeader>
          <DataTableHeader>Første station</DataTableHeader>
        </DataTableHead>
        <DataTableBody>
          {paths.map((p) => (
            <DataTableRow key={p.barcode}>
              <DataTableCell className="whitespace-nowrap">
                <span className="font-bold">{elementName(p)}</span>
                {/* Without a position the name is the barcode already: not twice. */}
                {(p.elementTypeName != null || p.position != null) && (
                  <span className="block text-[12px] text-[var(--ds-grey-medium-05)]">
                    {p.elementTypeName ?? p.barcode}
                  </span>
                )}
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">
                {when(p.labelledFirstAt)}
                {p.schirmerParts > 1 && (
                  <span className="block text-[12px] text-[var(--ds-grey-medium-05)]">{p.schirmerParts} dele</span>
                )}
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">
                {when(p.weldStartAt)}
                {p.weldSeconds != null && (
                  <span className="block text-[12px] text-[var(--ds-grey-medium-05)]">{formatDuration(p.weldSeconds)}</span>
                )}
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">{when(p.cleanedAt)}</DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">{when(p.bufferInAt)}</DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">
                {p.bufferOpen > 0 ? (
                  <Tag variant="warning" size="small">
                    {p.bufferOpen === p.bufferParts ? "I bufferen" : `${p.bufferOpen} af ${p.bufferParts} dele i bufferen`}
                  </Tag>
                ) : (
                  when(p.bufferOutAt)
                )}
              </DataTableCell>
              <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                {p.bufferSeconds != null ? formatDuration(p.bufferSeconds) : MISSING}
              </DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">
                {p.stationAt ? (
                  <>
                    {formatDayTime(p.stationAt)}
                    <span className="block text-[12px] text-[var(--ds-grey-medium-05)]">{p.stationName}</span>
                  </>
                ) : (
                  MISSING
                )}
              </DataTableCell>
            </DataTableRow>
          ))}
        </DataTableBody>
      </DataTable>
    </TableFrame>
  );
}
