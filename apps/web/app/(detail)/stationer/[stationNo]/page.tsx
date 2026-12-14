import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import {
  EmptyState,
  KpiRow,
  KpiTile,
  Note,
  Notice,
  PageHeader,
  PageHeaderSkeleton,
  PageShell,
  SectionCard,
  SectionTitle,
} from "@optipeople/ui/blocks";
import { ExportMenu } from "@/components/export/export-menu";
import { GapsList, PassesTable } from "@/components/stations/passes-table";
import { StationStatusTag } from "@/components/stations/station-status";
import { StationTimeline } from "@/components/stations/station-timeline";
import { StationTrendChart, StationTrendTable } from "@/components/stations/station-trend";
import { TypeDistributionTable } from "@/components/stations/type-distribution";
import { CounterHours, MachineStateBand, StopReasonBars, StopsTable } from "@/components/stations/machine-day";
import { BufferFillChart, BufferOrdersTable } from "@/components/buffer/buffer-views";
import { DayField } from "@/components/day-field";
import { ClockToggle, PageControls } from "@/components/page-controls";
import { requireCapability } from "@/lib/auth";
import {
  formatDuration,
  formatMinutes,
  formatNumber,
  formatSignedPercent,
  formatPercent,
  getBufferNow,
  getMachineDay,
  getStationDetail,
  NO_DATA,
  type BufferNow,
  type MachineDay,
  type TimelineInterval,
} from "@/lib/reports";
import { hrefWith, parseClock, parseDay, parseStationNo } from "@/lib/stations-view/params";
import { LiveRefresh } from "@/components/live/live-refresh";
import { capitalize, dayKey, formatLongDay, formatShortDay, requestTime } from "@/lib/time";

type Search = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const TREND_WEEKS = 12;

type Claims = Parameters<typeof getStationDetail>[0];

/** "39 passager", or "40 passager, 1 uden ud-scanning". */
/** The timeline's own header counts the passes, so this only adds what it does not say. */
function passesAside(timeline: TimelineInterval[]): string | undefined {
  const missing = timeline.filter((iv) => iv.status === "missing_out").length;
  return missing > 0 ? `${missing} uden ud-scanning` : undefined;
}

export async function generateMetadata({ params }: { params: Promise<{ stationNo: string }> }): Promise<Metadata> {
  const { stationNo } = await params;
  return { title: `Station ${stationNo}` };
}

export default async function StationDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ stationNo: string }>;
  searchParams: Promise<Search>;
}) {
  const [{ stationNo: rawNo }, sp] = await Promise.all([params, searchParams]);
  const raw = { day: first(sp.day), clock: first(sp.clock) };
  const ctx = await requireCapability(hrefWith(`/stationer/${rawNo}`, raw), "reports.view");
  const stationNo = parseStationNo(rawNo);
  if (stationNo == null) notFound();

  // Everything that can answer 404 runs above this line: the Suspense below
  // starts the stream, and the status is 200 from then on.
  return (
    <Suspense fallback={<StationDetailSkeleton />}>
      <StationDetail claims={ctx.claims} stationNo={stationNo} rawDay={raw.day} clock={parseClock(raw.clock)} />
    </Suspense>
  );
}

/** The station's day, trend and type times: the slow part, streamed after the 404 check. */
async function StationDetail({
  claims,
  stationNo,
  rawDay,
  clock,
}: {
  claims: Claims;
  stationNo: number;
  rawDay: string | undefined;
  clock: ReturnType<typeof parseClock>;
}) {
  const now = requestTime();
  const today = dayKey(now);
  const { day, clamped } = parseDay(rawDay, today);
  const isToday = day === today;

  const detail = await getStationDetail(claims, { stationNo, day, weeks: TREND_WEEKS, clock });
  const { station, timeline, distribution, trend } = detail;
  // A machine or the buffer: its own day (state, stops, counters, fill level) instead of passes.
  const isMachine = station.kind === "machine" || station.kind === "buffer";
  const [machine, bufferNow] = isMachine
    ? await Promise.all([
        getMachineDay(claims, { stationNo, day, now, clock }),
        station.kind === "buffer" && isToday ? getBufferNow(claims, { now }) : Promise.resolve(null),
      ])
    : [null, null];
  const backHref = hrefWith("/stationer", { day: isToday ? undefined : day, clock });
  const period = detail.distributionPeriod;

  // Three cases. The day has passes: everything. The day is empty but the
  // trend weeks are not: one line for the day, then the weeks. The trend weeks
  // are empty too: one empty state, and the day picker to look elsewhere.
  const hasDay =
    station.hasData ||
    timeline.length > 0 ||
    (machine != null &&
      (machine.states.length > 0 ||
        machine.stops.length > 0 ||
        machine.counters.length > 0 ||
        (machine.buffer?.fill.length ?? 0) > 0));
  const hasTrend = trend.some((p) => p.countThrough != null);
  const hasWeeks = hasTrend || distribution.length > 0;
  const awaitsConnection = station.kind === "machine" || station.kind === "buffer";

  return (
    <PageShell width="wide">
      <PageHeader
        breadcrumbs={[{ label: "Stationer", href: backHref }, { label: station.name }]}
        eyebrow={station.kindLabel}
        title={station.name}
        intro={`${capitalize(formatLongDay(day))}.`}
        actions={
          (hasDay || hasWeeks) && (
            <ExportMenu
              entries={[
                ...(isMachine ? [{ report: "machine_day" as const, params: { stationNo, day, now, clock }, name: "Dagen" }] : []),
                {
                  report: "station_performance",
                  params: { from: period.from, to: period.to, stationNo, clock },
                  name: `${TREND_WEEKS} uger`,
                },
              ]}
            />
          )
        }
      >
        <StationStatusTag status={station.status} standstillSeconds={station.standstillSeconds} />
      </PageHeader>

      {!station.configured && (
        <Notice className="mb-6">
          Station nr. {stationNo} er ikke sat op under Indstillinger. Siden viser kun det, scanningerne siger.
        </Notice>
      )}

      <PageControls
        clock={
          <ClockToggle clock={detail.clock} path={`/stationer/${stationNo}`} params={{ day: isToday ? undefined : day }} />
        }
      >
        <DayField
          day={day}
          today={today}
          preserve={{ clock }}
        >
          {isToday && <LiveRefresh renderedAt={now} />}
        </DayField>
      </PageControls>
      {clamped && <Note>Datoen lå i fremtiden og er rettet til i dag.</Note>}

      {machine && hasDay ? (
        <MachineDayView machine={machine} bufferNow={bufferNow} isToday={isToday} />
      ) : hasDay ? (
        <>
          <div className="mt-6">
            <KpiRow>
              <KpiTile
                label={isToday ? "Gennem i dag" : "Gennem"}
                value={formatNumber(station.countThrough)}
                hint={
                  station.hasData
                    ? [
                        (station.openCount ?? 0) > 0 ? `${station.openCount} i gang` : null,
                        (station.reworkPasses ?? 0) > 0 ? `${station.reworkPasses} omarbejde` : null,
                      ]
                        .filter(Boolean)
                        .join(", ") || undefined
                    : undefined
                }
                explain="Færdige passager, der sluttede denne dag"
              />
              <KpiTile
                label="Tid pr. stk."
                value={formatMinutes(station.timePerPiece.seconds)}
                hint={
                  station.normalSeconds == null
                    ? station.hasData
                      ? "Intet normalt sat"
                      : undefined
                    : `Normalt ${formatMinutes(station.normalSeconds)}${
                        station.deviationPercent == null ? "" : `, ${formatSignedPercent(station.deviationPercent)}`
                      }`
                }
                bad={station.status === "slower"}
                explain="Medianen af elementernes tid fra ind til ud (et element med en pause undervejs tæller som ét stykke), mod normaltiderne vægtet efter elementtyperne"
              />
              <KpiTile
                label="Stod stille"
                value={station.standstillSeconds === 0 ? "Ingen" : formatDuration(station.standstillSeconds)}
                hint={
                  [
                    station.longestWaitBeforeSeconds != null
                      ? `Længste ventetid før: ${formatDuration(station.longestWaitBeforeSeconds)}`
                      : null,
                    (station.pausedSeconds ?? 0) > 0 ? `Pausetid: ${formatDuration(station.pausedSeconds)}` : null,
                  ]
                    .filter(Boolean)
                    .join(", ") || undefined
                }
                bad={station.status === "stood_still"}
                explain="Pauser i vagten over grænseværdien, lagt sammen. Pausetid (kommandokortet PAUSE) er ikke stilstand"
              />
              <KpiTile
                label="Udnyttelse"
                value={station.utilisationPercent == null ? NO_DATA : `${station.utilisationPercent} %`}
                hint={
                  [
                    (station.missingScanOutCount ?? 0) > 0 ? `${station.missingScanOutCount} mangler ud-scanning` : null,
                    (station.autoStoppedCount ?? 0) > 0 ? `${station.autoStoppedCount} auto-stop ved vagtskifte` : null,
                    (station.pausedCount ?? 0) > 0 ? `Pause: ${station.pausedCount} på pause nu` : null,
                  ]
                    .filter(Boolean)
                    .join(", ") || undefined
                }
                explain="Tid i arbejde i forhold til vagtens tid"
              />
            </KpiRow>
          </div>

          <SectionTitle title="Dagen" aside={timeline.length > 0 ? passesAside(timeline) : undefined} />
          {timeline.length === 0 ? (
            <EmptyState>Ingen passager på stationen denne dag.</EmptyState>
          ) : (
            <>
              <StationTimeline day={day} intervals={timeline} now={now} calendar={detail.calendar} />
              {station.gaps.length > 0 && (
                <div className="mt-6">
                  <p className="mb-3 text-[13px] font-bold leading-[18px] text-[var(--ds-grey-dark-09)]">
                    Pauser i vagten på mindst 5 min
                  </p>
                  <GapsList gaps={station.gaps} day={day} />
                </div>
              )}
              <div className="mt-6">
                <PassesTable day={day} intervals={timeline} />
              </div>
            </>
          )}
        </>
      ) : (
        <EmptyState
          className="mt-6"
          title={hasWeeks ? "Ingen passager denne dag" : `Ingen passager de ${TREND_WEEKS} uger op til denne dag`}
        >
          {awaitsConnection
            ? "Tallene kommer, når forbindelsen leverer data."
            : hasWeeks
              ? "Ugerne op til dagen står herunder."
              : "Vælg en anden dag for at se længere tilbage."}
        </EmptyState>
      )}

      {hasWeeks && (
        <div className="mt-8 grid gap-6">
          {hasTrend && (
            <SectionCard
              title={`Tid pr. stk. uge for uge, ${TREND_WEEKS} uger`}
              description="Medianen pr. uge mod det normale for den uges elementtyper."
            >
              <StationTrendChart points={trend} />
              <StationTrendTable points={trend} />
            </SectionCard>
          )}
          {distribution.length > 0 && (
            <SectionCard
              title="Tider pr. elementtype"
              description={`${capitalize(formatShortDay(period.from))} til ${formatShortDay(period.to)}`.replace(
                /\.?$/,
                "."
              )}
            >
              <TypeDistributionTable rows={distribution} />
            </SectionCard>
          )}
        </div>
      )}
    </PageShell>
  );
}

/** A machine's or the buffer's day: tiles, running and stopped, stops with reasons, counters, fill level. */
function MachineDayView({
  machine,
  bufferNow,
  isToday,
}: {
  machine: MachineDay;
  bufferNow: BufferNow | null;
  isToday: boolean;
}) {
  const { station, day } = machine;
  const buffer = station.kind === "buffer";
  const stopSeconds = machine.stopReasons.reduce((n, r) => n + r.seconds, 0);
  const stopCount = machine.stopReasons.reduce((n, r) => n + r.stops, 0);
  const stopsText = stopCount === 1 ? "1 stop" : `${formatNumber(stopCount)} stop`;
  return (
    <>
      <div className="mt-6">
        <KpiRow>
          <KpiTile
            label={buffer ? (isToday ? "Ud af bufferen i dag" : "Ud af bufferen") : isToday ? "Gennem i dag" : "Gennem"}
            value={formatNumber(station.countThrough)}
            hint={station.elementsThrough != null ? `${formatNumber(station.elementsThrough)} elementer` : undefined}
            explain={
              buffer ? "Dele der forlod bufferen denne dag" : "Schirmer: dele mærket. KMW Svejser: rammer der forlod svejseren"
            }
          />
          <KpiTile
            label={buffer ? "Tid i buffer" : "Tid pr. stk."}
            value={formatMinutes(station.timePerPiece.seconds)}
            hint={station.meanPieceSeconds != null ? `Gennemsnit ${formatMinutes(station.meanPieceSeconds)}` : undefined}
            explain={
              buffer
                ? "Medianen af delenes tid fra de kom ind i bufferen, til de forlod den. Ventetid, ikke arbejde"
                : "Schirmer: kørt tid delt på delene. KMW Svejser: medianen af rammernes tid i svejseren"
            }
          />
          <KpiTile
            label="Kørte"
            value={formatDuration(machine.runningSeconds)}
            hint={
              machine.stoppedSeconds != null && machine.stoppedSeconds > 0
                ? `Stod stille ${formatDuration(machine.stoppedSeconds)}`
                : undefined
            }
            explain="Tid hvor maskinen kørte ifølge OptiCloud"
          />
          {buffer && bufferNow?.hasData ? (
            <KpiTile
              label="Fyldt nu"
              value={formatPercent(bufferNow.percentOccupied)}
              hint={
                bufferNow.capacity != null
                  ? `${formatNumber(bufferNow.elements)} af ${formatNumber(bufferNow.capacity)} elementer`
                  : `${formatNumber(bufferNow.elements)} elementer`
              }
              bad={(bufferNow.partsOver24h ?? 0) > 0}
              explain="Pladserne i bufferen der er optaget, og elementerne mod bufferens kapacitet (Indstillinger)"
            />
          ) : (
            <KpiTile
              label="Stop"
              value={stopCount === 0 ? "Ingen" : formatDuration(stopSeconds)}
              hint={stopCount > 0 ? stopsText : undefined}
              bad={stopSeconds >= 1800}
              explain="Registrerede stop i OptiCloud, lagt sammen"
            />
          )}
        </KpiRow>
      </div>

      <SectionTitle title="Kørte og stod stille" />
      {machine.states.length > 0 ? (
        <SectionCard>
          <MachineStateBand machine={machine} />
        </SectionCard>
      ) : (
        <EmptyState>Ingen kørsel registreret denne dag.</EmptyState>
      )}

      <div className="mt-6 grid gap-6 xl:grid-cols-2">
        <SectionCard
          title="Stop pr. årsag"
          description={stopCount > 0 ? `${stopsText}, i alt ${formatDuration(stopSeconds)}` : undefined}
        >
          {stopCount > 0 ? (
            <StopReasonBars reasons={machine.stopReasons} />
          ) : (
            <p className="text-[14px] leading-[21px] text-[var(--ds-grey-medium-05)]">Ingen stop registreret denne dag.</p>
          )}
        </SectionCard>
        <SectionCard title="Tællere time for time">
          <CounterHours machine={machine} />
        </SectionCard>
      </div>

      {machine.stops.length > 0 && (
        <>
          <SectionTitle title="Stop" aside="Årsagen er den, operatøren valgte i OptiCloud." />
          <StopsTable stops={machine.stops} day={day} />
        </>
      )}

      {machine.buffer && (
        <>
          <SectionTitle
            title="Bufferens fyldning"
            aside={
              machine.buffer.peakElements != null
                ? `Højst ${formatNumber(machine.buffer.peakElements)} elementer${
                    machine.buffer.capacity != null ? ` af ${formatNumber(machine.buffer.capacity)}` : ""
                  }, i snit ${formatPercent(machine.buffer.averagePercent)} optaget.`
                : undefined
            }
          />
          <SectionCard>
            <BufferFillChart day={machine.buffer} />
          </SectionCard>
        </>
      )}

      {bufferNow && bufferNow.waiting.length > 0 && (
        <>
          <SectionTitle
            title="Ordrer der har ventet længst"
            aside={`${formatNumber(bufferNow.waitingTotal)} ordrer har dele i bufferen nu.`}
          />
          <BufferOrdersTable orders={bufferNow.waiting.slice(0, 10)} />
        </>
      )}
    </>
  );
}

/** While the station's numbers load: header, pickers, tiles and the day, in the same places as the page. */
function StationDetailSkeleton() {
  return (
    <PageShell width="wide" aria-busy>
      <PageHeaderSkeleton titleWidth="w-40" withActions />
      <div className="mb-4 ml-auto h-[30px] w-64 animate-pulse rounded-[var(--ds-radius-control)] bg-[var(--ds-grey-light-02)]" />
      <div className="h-[90px] animate-pulse rounded-[var(--ds-radius-surface)] bg-[var(--ds-grey-light-02)]" />
      <div className="mt-6 grid animate-pulse grid-cols-2 gap-6 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-[117px] rounded-[var(--ds-radius-surface)] bg-[var(--ds-grey-light-02)]" />
        ))}
      </div>
      <div className="mt-8 h-[240px] animate-pulse rounded-[var(--ds-radius-surface)] bg-[var(--ds-grey-light-02)]" />
      <p className="sr-only">Henter stationen…</p>
    </PageShell>
  );
}
