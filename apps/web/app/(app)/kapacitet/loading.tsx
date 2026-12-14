import { PageHeaderSkeleton, PageShell } from "@optipeople/ui/blocks";

const block = "rounded-[4px] bg-[var(--ds-grey-light-02)]";
const card = "rounded-[var(--ds-radius-surface)] border border-[var(--ds-grey-light-02)] bg-[var(--color-surface)] shadow-sm";

// While the Kapacitet page loads: the header, the week, the chart and the table.
export default function Loading() {
  return (
    <PageShell width="wide" aria-busy>
      <PageHeaderSkeleton titleWidth="w-32" />
      <div className={`${card} h-[90px] animate-pulse`} />
      <div className={`mt-8 h-[24px] w-48 animate-pulse ${block}`} />
      <div className="mt-3 h-[320px] animate-pulse rounded-[var(--ds-radius-surface)] bg-[var(--ds-grey-light-02)]" />
      <div className={`mt-8 h-[24px] w-40 animate-pulse ${block}`} />
      <div className={`${card} mt-3 animate-pulse p-4`}>
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className={`mt-3 h-[18px] first:mt-0 ${block}`} />
        ))}
      </div>
      <p className="sr-only">Henter kapaciteten…</p>
    </PageShell>
  );
}
