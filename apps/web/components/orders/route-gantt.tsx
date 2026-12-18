// The route of one order as a Gantt: a lane per step, coloured by the kind of
// time (Produktionstid, Ventetid), the "Nu" line while in progress and the forecast.
// Schirmer, Montage and Pakning show their stretches of work on a bar of
// waiting (docs/machine-data.md §4, docs/reports.md "Afvigelsesnoter"). A
// deviation is a red mark under the stretch it is about, a warning mark by the
// step's name, and one line of reason that links to the note. The geometry is
// lib/orders-view/gantt.ts, the row texts lib/orders-view/route-notes.ts and
// the hover texts lib/orders-view/route-titles.ts; this file only draws them.
// A table with the same numbers can be opened under it (StepsTable), so
// nothing is in the chart alone.

import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
} from "@optipeople/ui";
import { TableFrame } from "@optipeople/ui/blocks";
import { TriangleAlert } from "lucide-react";
import { ganttLayout, type GanttMark, type GanttTone } from "@/lib/orders-view/gantt";
import { noteAnchor, notesByStep, passesApart, rowReason, stepFigure, stepMarks } from "@/lib/orders-view/route-notes";
import { barTitle, markTitle, segmentTitle, TONE_LABEL } from "@/lib/orders-view/route-titles";
import { formatDayTime, formatDuration, formatForecast, NO_DATA } from "@/lib/reports/format";
import type { DeviationNote, OrderHeader, OrderStep } from "@/lib/reports/types";

const TONE_CLASS: Record<GanttTone, string> = {
  work: "bg-[var(--ds-midnight-green)] border-[var(--ds-midnight-green)]",
  wait: "bg-[var(--ds-tag-orange-light)] border-[var(--ds-tag-orange-dark)]",
};

function sourceText(step: OrderStep): string {
  if (step.source === "none") return "Ingen data endnu";
  if (step.source === "assumed") return "Antaget, ikke målt";
  return "Ikke nået endnu";
}

/** A deviating stretch: the bar's own height to hover on, and the red line under it. */
function Mark({ mark, title }: { mark: GanttMark; title: string }) {
  return (
    <span
      title={title}
      data-mark={mark.kind}
      className="absolute top-[8px] h-[24px]"
      style={{ left: `${mark.left}%`, width: `${mark.width}%` }}
    >
      <span aria-hidden className="absolute inset-x-0 bottom-0 h-[4px] rounded-[2px] bg-[var(--ds-red)]" />
    </span>
  );
}

export function RouteGantt({
  order,
  steps,
  notes,
  now,
}: {
  order: OrderHeader;
  steps: OrderStep[];
  notes: DeviationNote[];
  now: number;
}) {
  const byNote = notesByStep(notes);
  const g = ganttLayout(
    order,
    steps.map((s) => ({ ...s, marks: stepMarks(byNote.get(s.step)) })),
    now
  );
  const byStep = new Map(steps.map((s) => [s.step, s]));
  // Every cell is placed by hand: the reason of a row lies across its name and its bar.
  const lastRow = g.lanes.length + 2;

  return (
    <div className="rounded-[var(--ds-radius-surface)] border border-[var(--ds-grey-light-02)] bg-[var(--color-surface)] p-6 shadow-sm">
      <div className="grid grid-cols-[150px_1fr_150px] gap-x-3 text-[14px] leading-[20px]">
        {/* Tick row */}
        <div
          className="relative h-[20px] text-[11px] text-[var(--ds-grey-medium-05)]"
          style={{ gridRow: 1, gridColumn: 2 }}
        >
          {g.ticks.map((t) => (
            <span key={t.at} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `${t.left}%` }}>
              {t.label}
            </span>
          ))}
        </div>

        {g.lanes.map((lane, i) => {
          const step = byStep.get(lane.step as OrderStep["step"])!;
          const bar = lane.bar;
          const row = i + 2;
          const reason = rowReason(byNote.get(lane.step));
          const figure = stepFigure(step);
          // Pakning beside Montage: the time between its passes is not its
          // own, so they sit on a thin line, not on a bar of waiting.
          const apart = bar != null && passesApart(step);
          const title = bar ? barTitle(lane.label, step, bar, apart) : `${lane.label}: ${sourceText(step)}`;
          const height = reason ? "h-[56px]" : "h-[34px]";
          const marks = bar?.marks ?? [];
          const mark = (m: GanttMark) => <Mark key={`${m.key}-${m.start}`} mark={m} title={markTitle(lane.label, m, notes[m.key])} />;
          return (
            <div key={lane.step} className="contents">
              <div className={height} style={{ gridRow: row, gridColumn: 1 }}>
                <div
                  className={`flex h-[34px] items-center gap-[6px] ${lane.kind === "wait" ? "text-[var(--ds-grey-medium-05)]" : "font-bold text-[var(--ds-grey-dark-09)]"}`}
                >
                  <span className="truncate">{lane.label}</span>
                  {reason && <TriangleAlert aria-hidden size={14} className="shrink-0 text-[var(--ds-red-dark)]" />}
                </div>
              </div>
              <div
                className={`relative border-b border-[var(--ds-grey-light-02)] ${height}`}
                style={{ gridRow: row, gridColumn: 2 }}
              >
                {g.ticks.map((t) => (
                  <span
                    key={t.at}
                    aria-hidden
                    className="absolute inset-y-0 w-px bg-[var(--ds-grey-light-02)]"
                    style={{ left: `${t.left}%` }}
                  />
                ))}
                {bar ? (
                  <>
                    {apart ? (
                      <span title={title} className="absolute top-[8px] h-[18px]" style={{ left: `${bar.left}%`, width: `${bar.width}%` }}>
                        <span aria-hidden className="absolute inset-x-0 top-1/2 h-px bg-[var(--ds-grey-medium-05)]" />
                      </span>
                    ) : (
                      <span
                        title={title}
                        className={`absolute top-[8px] h-[18px] rounded-[2px] border ${TONE_CLASS[bar.tone]} ${bar.open ? "border-r-0 opacity-80" : ""}`}
                        style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
                      />
                    )}
                    {/* Work is drawn on top of a marked wait, and a marked pass on top of the work. */}
                    {marks.filter((m) => m.kind === "wait").map(mark)}
                    {bar.segments?.map((seg) => (
                      <span
                        key={seg.start}
                        title={seg.label ? segmentTitle(lane.label, seg) : title}
                        className={`absolute top-[8px] h-[18px] rounded-[2px] border ${TONE_CLASS[seg.tone]}`}
                        style={{ left: `${seg.left}%`, width: `${seg.width}%` }}
                      />
                    ))}
                    {marks.filter((m) => m.kind === "work").map(mark)}
                  </>
                ) : (
                  <span className="absolute left-1 top-[8px] text-[12px] leading-[18px] text-[var(--ds-grey-medium-05)]" title={title}>
                    {sourceText(step)}
                  </span>
                )}
                {g.nowAt != null && (
                  <span aria-hidden className="absolute inset-y-0 w-[2px] bg-[var(--ds-blue-primary)]" style={{ left: `${g.nowAt}%` }} />
                )}
                {g.forecastAt != null && (
                  <span
                    aria-hidden
                    className="absolute inset-y-0 border-l-2 border-dashed border-[var(--ds-grey-medium-05)]"
                    style={{ left: `${g.forecastAt}%` }}
                  />
                )}
              </div>
              <div
                className="flex h-[34px] flex-col items-end justify-center whitespace-nowrap tabular-nums text-[var(--ds-grey-dark-09)]"
                style={{ gridRow: row, gridColumn: 3 }}
              >
                {figure.split ? (
                  <>
                    <span className="text-[13px] leading-[17px]">{formatDuration(figure.workSeconds)} produktionstid</span>
                    <span className="text-[13px] leading-[17px] text-[var(--ds-grey-medium-05)]">
                      {formatDuration(figure.waitSeconds)} ventetid
                    </span>
                  </>
                ) : figure.seconds != null && figure.waiting ? (
                  <span className="text-[13px] leading-[17px] text-[var(--ds-grey-medium-05)]">
                    {formatDuration(figure.seconds)} ventetid
                  </span>
                ) : figure.seconds != null ? (
                  formatDuration(figure.seconds)
                ) : (
                  ""
                )}
              </div>
              {reason && (
                // The reason, across the name and the bar: one line, and the way to the note.
                <a
                  href={`#${noteAnchor(reason.index)}`}
                  aria-label={`${lane.label}, afvigelse: ${reason.text}.${reason.more > 0 ? ` Og ${reason.more} flere.` : ""} Gå til noten under Afvigelser.`}
                  title={`${reason.text}.${reason.more > 0 ? `\nOg ${reason.more} flere under Afvigelser.` : ""}`}
                  className="z-10 mb-[3px] flex max-w-full items-baseline gap-[6px] self-end justify-self-start rounded-[2px] bg-[var(--color-surface)] pr-2 text-[12px] leading-[18px] text-[var(--ds-red-dark)] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ds-midnight-green)]"
                  style={{ gridRow: row, gridColumn: "1 / 3" }}
                >
                  <span className="truncate">{reason.text}</span>
                  {reason.more > 0 && <span className="shrink-0 text-[var(--ds-grey-medium-05)]">+{reason.more} flere</span>}
                </a>
              )}
            </div>
          );
        })}

        {/* Marker labels */}
        {/* Two rows, so "Nu" and "Forventet klar" never print over each other. */}
        <div className="relative h-[36px] text-[11px] font-bold leading-[16px]" style={{ gridRow: lastRow, gridColumn: 2 }}>
          {g.nowAt != null && (
            <span className="absolute top-0 -translate-x-1/2 text-[var(--ds-blue-primary)]" style={{ left: `${g.nowAt}%` }}>
              Nu
            </span>
          )}
          {g.forecastAt != null && (
            <span
              className="absolute top-[18px] -translate-x-full whitespace-nowrap pr-1 text-[var(--ds-grey-medium-05)]"
              style={{ left: `${g.forecastAt}%` }}
            >
              Forventet klar {formatForecast(order.forecastReadyAt)}
            </span>
          )}
        </div>
      </div>

      <ul className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-[12px] leading-[18px] text-[var(--ds-grey-medium-05)]">
        {(["work", "wait"] as const).map((tone) => (
          <li key={tone} className="flex items-center gap-[6px]">
            <span aria-hidden className={`inline-block h-[10px] w-[16px] rounded-[2px] border ${TONE_CLASS[tone]}`} />
            {TONE_LABEL[tone]}
          </li>
        ))}
        <li className="flex items-center gap-[6px]">
          <span aria-hidden className="inline-block h-[4px] w-[16px] rounded-[2px] bg-[var(--ds-red)]" />
          Afvigelse
        </li>
        {g.nowAt != null && (
          <li className="flex items-center gap-[6px]">
            <span aria-hidden className="inline-block h-[12px] w-[2px] bg-[var(--ds-blue-primary)]" />
            Nu
          </li>
        )}
        <li>Hold musen over en bjælke for tider.</li>
      </ul>
      {order.status === "in_progress" && order.forecastReadyAt == null && (
        <p className="mt-2 text-[12px] leading-[18px] text-[var(--ds-grey-medium-05)]">
          Ingen prognose endnu: der mangler typiske tider for stationerne.
        </p>
      )}
    </div>
  );
}

/**
 * The same steps as a table: the chart's text equivalent, closed until asked
 * for. A step without a time says why once, in the last column, in the
 * chart's words.
 */
export function StepsTable({ steps }: { steps: OrderStep[] }) {
  return (
    <details className="mt-4">
      <summary className="cursor-pointer text-[14px] font-bold leading-[21px] text-[var(--ds-midnight-green)]">
        Vis trinene som tabel
      </summary>
      <div className="mt-4">
        <StepsTableBody steps={steps} />
      </div>
    </details>
  );
}

function StepsTableBody({ steps }: { steps: OrderStep[] }) {
  return (
    <TableFrame>
      <DataTable>
        <DataTableHead>
          <DataTableHeader>Trin</DataTableHeader>
          <DataTableHeader>Fra</DataTableHeader>
          <DataTableHeader>Til</DataTableHeader>
          <DataTableHeader align="right">Tid</DataTableHeader>
          <DataTableHeader align="right">Produktionstid</DataTableHeader>
          <DataTableHeader align="right">Ventetid</DataTableHeader>
          <DataTableHeader>Kilde</DataTableHeader>
        </DataTableHead>
        <DataTableBody>
          {steps.map((s) => {
            const reached = s.duration.seconds != null || s.startAt != null;
            return (
              <DataTableRow key={s.step} className={s.deviation ? "bg-[var(--ds-red-bg)]" : undefined}>
                <DataTableCell className={s.kind === "work" ? "font-bold" : undefined}>
                  {s.label}
                  {s.isOpen && <span className="ml-2 text-[12px] text-[var(--ds-blue-primary)]">i gang</span>}
                  {s.deviation && <span className="ml-2 text-[12px] text-[var(--ds-red-dark)]">afvigelse</span>}
                </DataTableCell>
                <DataTableCell className="whitespace-nowrap tabular-nums">{s.startAt ? formatDayTime(s.startAt) : ""}</DataTableCell>
                <DataTableCell className="whitespace-nowrap tabular-nums">
                  {s.isOpen ? "nu" : s.endAt ? formatDayTime(s.endAt) : ""}
                </DataTableCell>
                <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                  {s.duration.seconds != null ? formatDuration(s.duration.seconds) : ""}
                </DataTableCell>
                <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                  {s.kind === "work" && s.work.seconds != null ? formatDuration(s.work.seconds) : ""}
                </DataTableCell>
                <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                  {s.wait.seconds != null ? formatDuration(s.wait.seconds) : ""}
                </DataTableCell>
                <DataTableCell className="text-[var(--ds-grey-medium-05)]">
                  {!reached
                    ? sourceText(s)
                    : s.source === "scans"
                      ? "Scanninger"
                      : s.source === "machine"
                        ? "Maskine"
                        : s.source === "assumed"
                          ? "Antaget"
                          : NO_DATA}
                </DataTableCell>
              </DataTableRow>
            );
          })}
        </DataTableBody>
      </DataTable>
    </TableFrame>
  );
}
