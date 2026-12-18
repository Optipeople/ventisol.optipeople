import { CHART_BLUE, CHART_GREY } from "@optipeople/ui/blocks";
import { Tag } from "@optipeople/ui";
import { formatDuration, NO_DATA, type StepTime } from "@/lib/reports";

type StepKey = StepTime["step"];

/** Diagonal stripes for an assumed step, so it reads as a bar and not an empty field. */
const HATCH =
  "repeating-linear-gradient(135deg, color-mix(in srgb, var(--ds-grey-medium-04) 40%, transparent) 0 2px, transparent 2px 6px)";

/**
 * The seven steps of an order as averages per order: one bar per step, work
 * and waiting side by side, on one shared scale. Assumed steps (a setting,
 * not measured) are hatched and do not count in the lead time; steps with no
 * data say so.
 */
export function StepBreakdown({ steps, bottleneck }: { steps: StepTime[]; bottleneck: StepKey | null }) {
  const max = Math.max(0, ...steps.map((s) => s.duration.seconds ?? 0));
  return (
    <div>
      <div className="mb-4 flex flex-wrap gap-x-5 gap-y-2 text-[12px] leading-[14px] text-[var(--ds-grey-medium-05)]">
        <Legend color={CHART_BLUE} label="Produktionstid" />
        <Legend color={CHART_GREY} label="Ventetid" />
        <span className="flex items-center gap-[6px]">
          <span
            aria-hidden
            className="h-[10px] w-[10px] rounded-[2px] border border-dashed border-[var(--ds-grey-medium-04)]"
            style={{ background: HATCH }}
          />
          Antaget, tæller ikke med
        </span>
      </div>
      <ol className="flex flex-col gap-4">
        {steps.map((s) => (
          <StepRow key={s.step} step={s} max={max} isBottleneck={s.step === bottleneck} />
        ))}
      </ol>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-[6px]">
      <span aria-hidden className="h-[10px] w-[10px] rounded-[2px]" style={{ background: color }} />
      {label}
    </span>
  );
}

function StepRow({ step, max, isBottleneck }: { step: StepTime; max: number; isBottleneck: boolean }) {
  const total = step.duration.seconds;
  const work = step.work.seconds ?? 0;
  const wait = step.wait.seconds ?? 0;
  const assumed = step.source === "assumed";
  // A non-zero step keeps at least 4px, so a minute next to nine hours still reads as a bar.
  const scale = (v: number) => (max > 0 ? `max(4px, ${(v / max) * 100}%)` : "0%");

  let value: string;
  if (total == null) value = NO_DATA;
  else if (step.countsInLead && work > 0 && wait > 0) value = `${formatDuration(total)} (venter ${formatDuration(wait)})`;
  else value = formatDuration(total);

  return (
    <li
      className={
        isBottleneck
          ? "-mx-3 rounded-[var(--ds-radius-control)] border border-[var(--ds-tag-orange-dark)] bg-[var(--ds-tag-orange-light)] px-3 py-2"
          : undefined
      }
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="flex items-center gap-2 text-[13px] leading-[18px] text-[var(--ds-grey-dark-09)]">
          <span className={isBottleneck ? "font-bold" : undefined}>{step.label}</span>
          {isBottleneck && <Tag variant="warning" size="small">Flaskehals</Tag>}
          {assumed && <Tag size="small">Antaget</Tag>}
          {step.source === "machine" && <Tag size="small">Maskine</Tag>}
        </span>
        <span className="text-[12px] leading-[18px] tabular-nums text-[var(--ds-grey-medium-05)]">{value}</span>
      </div>
      <div className="mt-2 h-[12px] w-full" aria-hidden>
        {total != null && total > 0 &&
          (assumed || !step.countsInLead ? (
            <div
              className="h-full rounded-[3px] border border-dashed border-[var(--ds-grey-medium-04)]"
              style={{ width: scale(total), background: HATCH }}
            />
          ) : (
            <div className="flex h-full gap-[2px]" style={{ width: scale(total) }}>
              {work > 0 && <div className="h-full" style={{ flexGrow: work, flexBasis: 0, background: CHART_BLUE }} />}
              {wait > 0 && (
                <div className="h-full rounded-r-[3px]" style={{ flexGrow: wait, flexBasis: 0, background: CHART_GREY }} />
              )}
            </div>
          ))}
      </div>
    </li>
  );
}
