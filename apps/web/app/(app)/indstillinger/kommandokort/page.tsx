import type { Metadata } from "next";
import Link from "next/link";
import { buttonClasses } from "@optipeople/ui";
import { SectionCard } from "@optipeople/ui/blocks";
import { CommandCardsWithExtras } from "@/components/settings/extra-command-cards";
import { PrintButton } from "@/components/settings/print-button";
import { requireCapability } from "@/lib/auth";
import { cardSheets, sheetLayout } from "@/lib/barcode/command-cards";
import { listExtraBarcodes } from "@/lib/barcode/extra-barcodes";
import { listStations } from "@/lib/settings/stations";

export const metadata: Metadata = { title: "Kommandokort" };

const PATH = "/indstillinger/kommandokort";

type Search = { ark?: string };

// The command cards START, PAUSE and HOLD for the stations that run
// Arbejdsform Session (docs/plan-scan-commands.md §8.4). Printed from the
// browser: one set of three on an A4 sheet, or one sheet per station with its
// name. The cards are the same at every station; the scanner says where.
export default async function CommandCardsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const layout = sheetLayout((await searchParams).ark);
  const ctx = await requireCapability(layout === "station" ? `${PATH}?ark=station` : PATH, "settings.view");
  const stations = layout === "station" ? await listStations(ctx.claims) : [];
  const sheets = cardSheets(layout, stations);
  const extras = await listExtraBarcodes();

  return (
    <div className="flex flex-col gap-6">
      <SectionCard
        className="print:hidden"
        title="Kommandokort"
        description="Til stationer med arbejdsformen Session. START starter eller fortsætter efter en pause, PAUSE stopper tiden, HOLD afslutter alle elementer. Kortene er ens på alle stationer: scanneren fortæller hvor. Prøv at scanne de udskrevne kort, før de hænges op."
        action={<PrintButton />}
      >
        <div className="flex flex-wrap gap-2">
          <Link
            href={PATH}
            aria-current={layout === "saet" ? "page" : undefined}
            className={buttonClasses({ variant: layout === "saet" ? "primary" : "secondary" })}
          >
            Ét sæt
          </Link>
          <Link
            href={`${PATH}?ark=station`}
            aria-current={layout === "station" ? "page" : undefined}
            className={buttonClasses({ variant: layout === "station" ? "primary" : "secondary" })}
          >
            Ét ark pr. station
          </Link>
        </div>
      </SectionCard>
      <CommandCardsWithExtras
        sheets={sheets}
        emptyText={sheets.length === 0 ? "Der er ingen aktive stationer." : null}
        codes={extras.ok ? extras.codes : []}
        loadError={extras.ok ? null : extras.error}
      />
    </div>
  );
}
