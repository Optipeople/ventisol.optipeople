"use client";

// One machine's day on the station page (Schirmer, KMW Svejser, KMW Buffer):
// running and stopped as a band, the stops with their reasons, and the
// counters hour by hour. The figures come from getMachineDay in lib/reports;
// the drawing is @optipeople/ui. Every chart has a table with the same
// numbers beside or under it. The axis follows the day's shifts, and running
// outside them shows as overtime (amber). A client module, because the band
// names its overtime pieces with a function (labelFor).

import {
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
  Tag,
} from "@optipeople/ui";
import { BarList, CHART_BLUE, CHART_RED, EmptyState, StackedColumnChart, TableFrame } from "@optipeople/ui/blocks";
import { CHART_PALETTE, StateTimeline, type WidgetInterval } from "@optipeople/ui/reports";
import { bandPieces, counterHourSlots, dayAxis, type Span } from "@/lib/machines/shift-day";
import type { MachineDay, MachineStop, MachineStopReason } from "@/lib/reports/types";
import { formatDuration, formatNumber } from "@/lib/reports/format";
import { dayKey, formatClock, formatDateTime } from "@/lib/time";

function time(iso: string, day: string): string {
  const ms = Date.parse(iso);
  return dayKey(ms) === day ? formatClock(ms) : formatDateTime(ms);
}

/** The stop that overlaps a stopped period the most, for its label. */
function reasonFor(startAt: string, endAt: string, stops: MachineStop[]): string | null {
  const s = Date.parse(startAt);
  const e = Date.parse(endAt);
  let best: MachineStop | null = null;
  let bestOverlap = 0;
  for (const stop of stops) {
    const overlap = Math.min(e, Date.parse(stop.endAt)) - Math.max(s, Date.parse(stop.startAt));
    if (overlap > bestOverlap) {
      best = stop;
      bestOverlap = overlap;
    }
  }
  return best?.reason ?? null;
}

/** Running outside the shifts: amber, as overtime is elsewhere on the page. */
const OVERTIME_COLOR = CHART_PALETTE.amber;

const shiftSpans = (machine: MachineDay): Span[] =>
  machine.shifts.map((s) => [Date.parse(s.startAt), Date.parse(s.endAt)] as const);

/** "06:00-14:00", or "06:00-10:00 og 10:30-14:00" for a day with a break. */
function shiftText(shifts: Span[]): string {
  const parts = shifts.map(([s, e]) => `${formatClock(s)}-${formatClock(e)}`);
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} og ${parts.at(-1)}`;
}

/**
 * Running and stopped over the day as one band, on an axis from the first
 * shift start to the last shift end (wider when the machine ran outside).
 * Running outside a shift is overtime. Hover or click a segment for the
 * time and reason.
 */
export function MachineStateBand({ machine }: { machine: MachineDay }) {
  const shifts = shiftSpans(machine);
  const activity = machine.states.map((s) => [Date.parse(s.startAt), Date.parse(s.endAt)] as const);
  const axis = dayAxis(shifts, activity);
  const intervals: WidgetInterval[] = bandPieces(machine.states, shifts, axis).map((p, i) => {
    const base = { id: `${p.kind}-${i}`, start: new Date(p.start).toISOString(), end: new Date(p.end).toISOString() };
    switch (p.kind) {
      case "running":
        return { ...base, kind: "runtime", label: "Kører" };
      case "overtime":
        return { ...base, kind: "runtime", label: "Overarbejde", colorKey: OVERTIME_COLOR, meta: { overtime: true } };
      case "stopped": {
        const s = machine.states[p.stateIndex ?? 0];
        const reason = s ? reasonFor(s.startAt, s.endAt, machine.stops) : null;
        return { ...base, kind: "stop", label: reason ? `Stod stille: ${reason}` : "Stod stille" };
      }
      case "outOfShift":
        return { ...base, kind: "outOfShift", label: "Uden for skift" };
      default:
        return { ...base, kind: "unknown", label: "Ingen data" };
    }
  });
  const overtime = machine.overtimeSeconds ?? 0;
  return (
    <div className="grid gap-3">
      <p className="text-[14px] leading-[21px] text-[var(--ds-grey-medium-05)]">
        {shifts.length > 0 ? `Skift ${shiftText(shifts)}. ` : "Ingen skift denne dag, så al kørsel er overarbejde. "}
        Overarbejde:{" "}
        <span className={overtime > 0 ? "font-bold text-[var(--ds-orange-text)]" : "font-bold text-[var(--ds-grey-dark-09)]"}>
          {overtime > 0 ? formatDuration(overtime) : "ingen"}
        </span>
        {overtime > 0 && " kørsel uden for skiftet"}
      </p>
      <StateTimeline
        payload={{ intervals }}
        timeZone="Europe/Copenhagen"
        height={56}
        labelFor={(iv) => (iv.meta?.overtime ? "Overarbejde" : null)}
        title={`${machine.station.name}: kører og stod stille`}
      />
    </div>
  );
}

export function StopReasonBars({ reasons }: { reasons: MachineStopReason[] }) {
  return (
    <BarList
      color={CHART_RED}
      items={reasons.map((r) => ({
        label: r.planned ? `${r.reason} (planlagt)` : r.reason,
        value: r.seconds,
        title: `${r.reason}: ${r.stops === 1 ? "1 stop" : `${formatNumber(r.stops)} stop`}, i alt ${formatDuration(r.seconds)}${
          r.longestSeconds != null && r.stops > 1 ? `, længste ${formatDuration(r.longestSeconds)}` : ""
        }`,
      }))}
      formatValue={(v) => formatDuration(v)}
      emptyLabel="Ingen stop"
    />
  );
}

export function StopsTable({ stops, day }: { stops: MachineStop[]; day: string }) {
  return (
    <TableFrame>
      <DataTable>
        <DataTableHead>
          <DataTableHeader>Fra</DataTableHeader>
          <DataTableHeader>Til</DataTableHeader>
          <DataTableHeader align="right">Varighed</DataTableHeader>
          <DataTableHeader>Årsag</DataTableHeader>
          <DataTableHeader>Kategori</DataTableHeader>
        </DataTableHead>
        <DataTableBody>
          {/* Two stops can share start and reason: the position keeps the key unique (a static, server-sorted list). */}
          {stops.map((s, i) => (
            <DataTableRow key={`${i}-${s.startAt}-${s.reason}`}>
              <DataTableCell className="whitespace-nowrap tabular-nums">{time(s.startAt, day)}</DataTableCell>
              <DataTableCell className="whitespace-nowrap tabular-nums">{s.open ? "nu" : time(s.endAt, day)}</DataTableCell>
              <DataTableCell align="right" className="whitespace-nowrap tabular-nums">
                {s.open ? <Tag variant="warning" size="small">Står stille nu</Tag> : formatDuration(s.seconds)}
              </DataTableCell>
              <DataTableCell>
                <span className={s.reason === "Ikke registreret" ? "text-[var(--ds-grey-medium-05)]" : "font-bold"}>
                  {s.reason}
                </span>
                {s.planned && (
                  <Tag size="small" className="ml-2">
                    Planlagt
                  </Tag>
                )}
              </DataTableCell>
              <DataTableCell className="text-[var(--ds-grey-medium-05)]">{s.category ?? ""}</DataTableCell>
            </DataTableRow>
          ))}
        </DataTableBody>
      </DataTable>
    </TableFrame>
  );
}

const hourLabel = (ms: number) => formatClock(ms).slice(0, 2);

/** The main counter as columns per hour, and every counter in a table under it. */
export function CounterHours({ machine }: { machine: MachineDay }) {
  if (machine.counters.length === 0) {
    return <EmptyState>Ingen tællere denne dag.</EmptyState>;
  }
  // Every shift hour, and the hours outside it from the first that counted anything to the last.
  const busy = machine.counters.filter((c) => c.produced > 0 || c.rejected > 0).map((c) => Date.parse(c.hourStart));
  if (busy.length === 0) {
    return <p className="text-[14px] leading-[21px] text-[var(--ds-grey-medium-05)]">Tællerne stod på 0 hele dagen.</p>;
  }
  const hours = counterHourSlots(busy, shiftSpans(machine));
  const anyOvertime = hours.some((h) => h.overtime);
  const names = machine.counterTotals.map((t) => t.counter);
  const value = (counter: string, hour: number) =>
    machine.counters.find((c) => c.counter === counter && Date.parse(c.hourStart) === hour)?.produced ?? 0;
  const main = machine.mainCounter;
  const mainLabel = machine.counterTotals.find((t) => t.counter === main)?.label ?? main ?? "";
  return (
    <div className="grid gap-4">
      {main && (
        <StackedColumnChart
          series={[
            { label: mainLabel, color: CHART_BLUE },
            ...(anyOvertime ? [{ label: "Overarbejde", color: OVERTIME_COLOR }] : []),
          ]}
          points={hours.map(({ start, overtime }) => ({
            label: hourLabel(start),
            tooltipLabel: `${formatClock(start)}-${formatClock(start + 3_600_000)}${overtime ? " (overarbejde)" : ""}`,
            values: overtime ? [0, value(main, start)] : anyOvertime ? [value(main, start), 0] : [value(main, start)],
          }))}
          formatValue={(v) => formatNumber(v)}
          integerTicks
          height={180}
          emptyLabel="Ingen tællinger"
        />
      )}
      <TableFrame>
        <DataTable stickyFirstColumn>
          <DataTableHead>
            <DataTableHeader>Time</DataTableHeader>
            {machine.counterTotals.map((t) => (
              <DataTableHeader key={t.counter} align="right">
                {t.label}
              </DataTableHeader>
            ))}
          </DataTableHead>
          <DataTableBody>
            {hours.map(({ start, overtime }) => (
              <DataTableRow key={start}>
                <DataTableCell className="whitespace-nowrap tabular-nums">
                  {formatClock(start)}
                  {overtime && <span className="ml-2 text-[var(--ds-orange-text)]">overarbejde</span>}
                </DataTableCell>
                {names.map((n) => (
                  <DataTableCell
                    key={n}
                    align="right"
                    className={overtime ? "tabular-nums text-[var(--ds-orange-text)]" : "tabular-nums"}
                  >
                    {formatNumber(value(n, start))}
                  </DataTableCell>
                ))}
              </DataTableRow>
            ))}
            <DataTableRow>
              <DataTableCell className="font-bold">I alt</DataTableCell>
              {machine.counterTotals.map((t) => (
                <DataTableCell key={t.counter} align="right" className="font-bold tabular-nums">
                  {formatNumber(t.produced)}
                  {t.rejected > 0 && (
                    <span className="ml-1 font-normal text-[var(--ds-grey-medium-05)]">({formatNumber(t.rejected)} kasseret)</span>
                  )}
                </DataTableCell>
              ))}
            </DataTableRow>
          </DataTableBody>
        </DataTable>
      </TableFrame>
    </div>
  );
}
