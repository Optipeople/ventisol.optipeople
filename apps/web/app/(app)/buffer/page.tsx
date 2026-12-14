import type { Metadata } from "next";
import Link from "next/link";
import {
  EmptyState,
  KpiRow,
  KpiTile,
  Note,
  PageHeader,
  PageShell,
  SectionCard,
  SectionTitle,
} from "@optipeople/ui/blocks";
import { BufferFillChart, BufferOrdersTable } from "@/components/buffer/buffer-views";
import { DayField } from "@/components/day-field";
import { ExportMenu } from "@/components/export/export-menu";
import { requireCapability } from "@/lib/auth";
import {
  formatDayTime,
  formatDuration,
  formatNumber,
  formatPercent,
  getBufferDay,
  getBufferNow,
  NO_DATA,
} from "@/lib/reports";
import { hrefWith, parseDay } from "@/lib/stations-view/params";
import { LiveRefresh } from "@/components/live/live-refresh";
import { dayKey, formatLongDay, requestTime } from "@/lib/time";

export const metadata: Metadata = { title: "Buffer" };

type Search = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

// The buffer before assembly (KMW Buffer, docs/machine-data.md): how full it
// is now against its capacity, how that moved over the day, and which orders
// have waited longest. The numbers come from lib/reports (getBufferNow,
// getBufferDay), which read core.machine_events.
export default async function BufferPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const raw = { day: first(sp.day) };
  const ctx = await requireCapability(hrefWith("/buffer", raw), "reports.view");
  const now = requestTime();
  const today = dayKey(now);
  const { day, clamped } = parseDay(raw.day, today);
  const isToday = day === today;

  const [current, fill] = await Promise.all([
    getBufferNow(ctx.claims, { now, limit: 50 }),
    getBufferDay(ctx.claims, { day }),
  ]);
  const oldestSeconds = current.oldestPartMinutes != null ? Math.round(current.oldestPartMinutes * 60) : null;

  return (
    <PageShell width="wide">
      {isToday && <LiveRefresh renderedAt={now} />}
      <PageHeader
        title="Buffer"
        intro="Bufferen før montage: hvor fyldt den er, og hvilke ordrer der har ventet længst."
        actions={<ExportMenu entries={[{ report: "buffer_now", params: { now, limit: 50 }, name: "Ordrer i bufferen" }]} />}
      />

      {!current.hasData ? (
        <EmptyState title="Ingen data endnu" className="mt-6">
          Bufferen har ikke sendt noget endnu. Tallene kommer, når forbindelsen til KMW Buffer leverer data.
        </EmptyState>
      ) : (
        <>
          <SectionTitle
            title="Nu"
            aside={current.at ? `Senest målt ${formatDayTime(current.at)}.` : undefined}
          />
          <KpiRow>
            <KpiTile
              label="Fyldt"
              value={formatPercent(current.percentOccupied)}
              hint={
                current.freeCompartments != null ? `${formatNumber(current.freeCompartments)} pladser fri` : undefined
              }
              explain="Bufferens pladser der er optaget lige nu"
            />
            <KpiTile
              label="Elementer"
              value={
                current.capacity != null
                  ? `${formatNumber(current.elements)} af ${formatNumber(current.capacity)}`
                  : formatNumber(current.elements)
              }
              hint={
                [
                  current.capacityPercent != null ? `${current.capacityPercent} % af kapaciteten` : null,
                  current.parts != null ? (current.parts === 1 ? "1 del" : `${formatNumber(current.parts)} dele`) : null,
                ]
                  .filter(Boolean)
                  .join(", ") || undefined
              }
              bad={current.capacityPercent != null && current.capacityPercent >= 100}
              explain="Elementer i bufferen mod bufferens kapacitet, sat under Indstillinger"
            />
            <KpiTile
              label="Dele over 4 timer"
              value={formatNumber(current.partsOver4h)}
              hint={
                current.partsOver24h != null
                  ? current.partsOver24h > 0
                    ? `${formatNumber(current.partsOver24h)} over 24 timer`
                    : "Ingen over 24 timer"
                  : undefined
              }
              bad={(current.partsOver24h ?? 0) > 0}
              explain="Dele der har ligget i bufferen i mere end 4 og 24 timer"
            />
            <KpiTile
              label="Ældste del"
              value={oldestSeconds != null ? formatDuration(oldestSeconds) : NO_DATA}
              hint={current.oldestOrderNo != null ? `Ordre ${current.oldestOrderNo}` : undefined}
              explain="Den del der har ligget længst i bufferen"
            />
          </KpiRow>
        </>
      )}

      <div className="mt-8 flex flex-wrap items-end justify-between gap-4">
        <SectionTitle
          title={`Fyldning, ${formatLongDay(day)}`}
          aside={
            fill.peakElements != null
              ? `Højst ${formatNumber(fill.peakElements)} elementer${
                  fill.capacity != null ? ` af ${formatNumber(fill.capacity)}` : ""
                }, i snit ${formatPercent(fill.averagePercent)} optaget.`
              : undefined
          }
        />
        <DayField day={day} today={today} />
      </div>
      {clamped && <Note>Datoen lå i fremtiden og er rettet til i dag.</Note>}
      <SectionCard>
        <BufferFillChart day={fill} />
      </SectionCard>

      {current.hasData && (
        <>
          <SectionTitle
            title="Ordrer der har ventet længst"
            aside={
              current.waitingTotal > 0
                ? `${formatNumber(current.waitingTotal)} ${current.waitingTotal === 1 ? "ordre har" : "ordrer har"} dele i bufferen nu. Ventet regnes fra den første del kom ind.`
                : undefined
            }
          />
          {current.waiting.length > 0 ? (
            <BufferOrdersTable orders={current.waiting} />
          ) : (
            <EmptyState>Ingen ordrer har dele i bufferen lige nu.</EmptyState>
          )}
        </>
      )}

      <Note>
        Bufferen sender sin fyldning hvert 5. minut. Kapaciteten sættes under{" "}
        <Link href="/indstillinger" className="underline">
          Indstillinger
        </Link>
        . Maskinens kørsel og stop står på{" "}
        <Link href={current.stationNo != null ? `/stationer/${current.stationNo}` : "/stationer"} className="underline">
          bufferens stationsside
        </Link>
        .
      </Note>
    </PageShell>
  );
}
