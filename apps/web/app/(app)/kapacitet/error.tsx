"use client";

import { useEffect } from "react";
import { AutoRetry } from "@/components/live/live-refresh";
import { Button } from "@optipeople/ui";
import { Notice, PageHeader, PageShell } from "@optipeople/ui/blocks";

/** When the capacity figures cannot be read (the database is down, a query failed). */
export default function CapacityPageError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const digest = error instanceof Error ? (error as Error & { digest?: string }).digest : undefined;

  return (
    <PageShell width="wide">
      <AutoRetry retry={retry} />
      <PageHeader title="Kapacitet" />
      <Notice tone="error" prominent>
        Kapaciteten kunne ikke hentes lige nu. Prøv igen om lidt.
        {digest ? <span className="mt-2 block text-[12px] opacity-70">Fejlkode {digest}</span> : null}
      </Notice>
      <div className="mt-6 flex justify-center">
        <Button variant="secondary" onClick={() => retry()}>
          Prøv igen
        </Button>
      </div>
    </PageShell>
  );
}
