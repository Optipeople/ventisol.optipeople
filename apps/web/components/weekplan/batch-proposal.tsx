// The Ugeplan page's batch proposal: the week's batches per day, in the
// proposed order, with why each batch is as it is. The same proposal is the
// sheet "Batchforslag" in the workbook, both through weekPlanProposal in
// lib/weekplan/batches.ts.

import Link from "next/link";
import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@optipeople/ui";
import { EmptyState, Note, Notice, SectionTitle, TableFrame } from "@optipeople/ui/blocks";
import { orderHref } from "@/lib/orders-view/params";
import { dayLabel, type BatchProposal, type ProposedBatch } from "@/lib/weekplan/batches";

const countFormat = new Intl.NumberFormat("da-DK");

function BatchTable({ batches }: { batches: readonly ProposedBatch[] }) {
  return (
    <TableFrame>
      <DataTable>
        <DataTableHead>
          <DataTableHeader align="right">Nr.</DataTableHeader>
          <DataTableHeader>Kategori</DataTableHeader>
          <DataTableHeader>Ordrer</DataTableHeader>
          <DataTableHeader>System</DataTableHeader>
          <DataTableHeader>Farve</DataTableHeader>
          <DataTableHeader align="right">Døre</DataTableHeader>
          <DataTableHeader align="right">Vinduer</DataTableHeader>
          <DataTableHeader align="right">Svejs.</DataTableHeader>
          <DataTableHeader>Begrundelse</DataTableHeader>
        </DataTableHead>
        <DataTableBody>
          {batches.map((b) => (
            <DataTableRow key={b.no}>
              <DataTableCell align="right" className="tabular-nums font-bold">
                {b.no}
              </DataTableCell>
              <DataTableCell>{b.category}</DataTableCell>
              <DataTableCell className="whitespace-normal">
                <ul className="flex flex-col gap-0.5">
                  {b.orders.map((o) => (
                    <li key={o.orderNo}>
                      <Link href={orderHref(o.orderNo)} className="font-bold tabular-nums hover:underline">
                        {o.orderNo}
                      </Link>{" "}
                      {o.customer || "Ukendt kunde"}
                    </li>
                  ))}
                </ul>
              </DataTableCell>
              <DataTableCell>{b.system}</DataTableCell>
              <DataTableCell className="whitespace-normal">
                {b.colour}
                {b.foil ? ` (folie ${b.foil})` : ""}
              </DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                {countFormat.format(b.doors)}
              </DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                {countFormat.format(b.windows)}
              </DataTableCell>
              <DataTableCell align="right" className="tabular-nums">
                {countFormat.format(b.welds)}
              </DataTableCell>
              <DataTableCell className="max-w-sm whitespace-normal text-[13px]">{b.reasons.join(". ")}</DataTableCell>
            </DataTableRow>
          ))}
        </DataTableBody>
      </DataTable>
    </TableFrame>
  );
}

/**
 * `proposal` and `monday` come from weekPlanProposal, as the sheet's do;
 * `basis` (proposalBasis) says what the proposal was made from;
 * `assumptions` is batchAssumptions of the rules the proposal was made by.
 */
export function BatchProposalSection({
  proposal,
  monday,
  basis,
  assumptions,
}: {
  proposal: BatchProposal;
  monday: string | null;
  basis: string;
  assumptions: readonly string[];
}) {
  return (
    <>
      <SectionTitle title="Batchforslag" aside={`${basis} Ret og flyt frit.`} />
      <Note>
        Arket Batchforslag i Excel-filen er det samme forslag, regnet når filen hentes. Er der kommet produktionslister til
        siden, eller er 3E-filen trukket ind (dens optælling gælder kun for ordrer uden produktionsliste), kan det afvige
        fra forslaget her. Arket siger selv, hvor mange ordrer det er lavet ud fra.
      </Note>
      {proposal.batches.length === 0 ? (
        <EmptyState title="Intet forslag endnu.">Forslaget laves, når ugen har produktionslister.</EmptyState>
      ) : (
        <div className="flex flex-col gap-6">
          {proposal.notes.length > 0 && (
            <Notice tone="warning" icon>
              <ul className="list-disc pl-5">
                {proposal.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </Notice>
          )}
          {proposal.days
            .filter((d) => d.batches.length > 0)
            .map((d) => (
              <section key={d.day} className="flex flex-col gap-2">
                <h3 className="flex flex-wrap items-baseline justify-between gap-x-4 font-bold">
                  <span>{dayLabel(d.day, monday)}</span>
                  <span className="text-[13px] font-normal text-[var(--ds-grey-medium-05)]">
                    {countFormat.format(d.batches.length)} batches, {countFormat.format(d.doors)} døre,{" "}
                    {countFormat.format(d.units)} enheder, ca. {countFormat.format(d.welds)} svejsninger
                  </span>
                </h3>
                <BatchTable batches={d.batches} />
              </section>
            ))}
          {proposal.overflow.length > 0 && (
            <section className="flex flex-col gap-2">
              <h3 className="font-bold">Ikke plads i ugen</h3>
              <BatchTable batches={proposal.overflow} />
            </section>
          )}
          <details>
            <summary className="cursor-pointer text-[13px] font-bold">Sådan er forslaget lavet</summary>
            {assumptions.map((line) => (
              <Note key={line}>{line}</Note>
            ))}
          </details>
        </div>
      )}
    </>
  );
}
