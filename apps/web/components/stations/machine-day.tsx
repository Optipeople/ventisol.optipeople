// One machine's day on the station page (Schirmer, KMW Svejser, KMW Buffer):
// running and stopped as a band, the stops with their reasons, and the
// counters hour by hour. The figures come from getMachineDay in lib/reports;
// the drawing is @optipeople/ui. Every chart has a table with the same
// numbers beside or under it.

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
import { StateTimeline, type WidgetInterval } from "@optipeople/ui/reports";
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

/** Running and stopped over the day as one band. Hover or click a segment for the time and reason. */
export function MachineStateBand({ machine }: { machine: MachineDay }) {
  const intervals: WidgetInterval[] = machine.states.map((s, i) => {
    const reason = s.state === "stopped" ? reasonFor(s.startAt, s.endAt, machine.stops) : null;
    return {
      id: `${s.state}-${i}`,
      kind: s.state === "running" ? "runtime" : "stop",
      label: s.state === "running" ? "Kører" : reason ? `Stod stille: ${reason}` : "Stod stille",
      start: s.startAt,
      end: s.endAt,
    };
  });
  return (
    <StateTimeline
      payload={{ intervals }}
      timeZone="Europe/Copenhagen"
      height={56}
      title={`${machine.station.name}: kører og stod stille`}
    />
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

const hourLabel = (iso: string) => formatClock(Date.parse(iso)).slice(0, 2);

/** The main counter as columns per hour, and every counter in a table under it. */
export function CounterHours({ machine }: { machine: MachineDay }) {
  if (machine.counters.length === 0) {
    return <EmptyState>Ingen tællere denne dag.</EmptyState>;
  }
  // From the first hour that counted anything to the last: the quiet night hours say nothing.
  const all = [...new Set(machine.counters.map((c) => c.hourStart))].sort();
  const busy = all.filter((h) => machine.counters.some((c) => c.hourStart === h && (c.produced > 0 || c.rejected > 0)));
  if (busy.length === 0) {
    return <p className="text-[14px] leading-[21px] text-[var(--ds-grey-medium-05)]">Tællerne stod på 0 hele dagen.</p>;
  }
  const hours = all.filter((h) => h >= busy[0] && h <= busy[busy.length - 1]);
  const names = machine.counterTotals.map((t) => t.counter);
  const value = (counter: string, hour: string) =>
    machine.counters.find((c) => c.counter === counter && c.hourStart === hour)?.produced ?? 0;
  const main = machine.mainCounter;
  const mainLabel = machine.counterTotals.find((t) => t.counter === main)?.label ?? main ?? "";
  return (
    <div className="grid gap-4">
      {main && (
        <StackedColumnChart
          series={[{ label: mainLabel, color: CHART_BLUE }]}
          points={hours.map((h) => ({
            label: hourLabel(h),
            tooltipLabel: `${formatClock(Date.parse(h))}-${formatClock(Date.parse(h) + 3_600_000)}`,
            values: [value(main, h)],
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
            {hours.map((h) => (
              <DataTableRow key={h}>
                <DataTableCell className="whitespace-nowrap tabular-nums">{formatClock(Date.parse(h))}</DataTableCell>
                {names.map((n) => (
                  <DataTableCell key={n} align="right" className="tabular-nums">
                    {formatNumber(value(n, h))}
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
