import { PageHeaderSkeleton, PageShell } from "@optipeople/ui/blocks";

// While the Buffer page loads: the header, the day field, the tiles and the chart.
export default function Loading() {
  return (
    <PageShell width="wide" aria-busy>
      <PageHeaderSkeleton titleWidth="w-32" withActions />
      <div className="mb-4 h-[30px] w-64 animate-pulse rounded-[var(--ds-radius-control)] bg-[var(--ds-grey-light-02)]" />
      <div className="grid animate-pulse grid-cols-2 gap-6 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-[117px] rounded-[var(--ds-radius-surface)] bg-[var(--ds-grey-light-02)]" />
        ))}
      </div>
      <div className="mt-8 h-[300px] animate-pulse rounded-[var(--ds-radius-surface)] bg-[var(--ds-grey-light-02)]" />
      <p className="sr-only">Henter bufferen…</p>
    </PageShell>
  );
}
