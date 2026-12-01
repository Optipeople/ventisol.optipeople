import { code128Bars } from "@/lib/barcode/code128";
import type { CardSheet, CardTone, CommandCard } from "@/lib/barcode/command-cards";

// The printable command cards. A4 portrait, three cards a sheet. The print
// styles hide the portal around the sheets, so what prints is the cards only.

const TONES: Record<CardTone, string> = {
  green: "var(--ds-green)",
  amber: "var(--ds-orange)",
  red: "var(--ds-red)",
  neutral: "var(--ds-grey-dark-09)",
};

/** A Code 128 barcode as an SVG: one module a unit, stretched to the width given. */
export function Code128({ value, className }: { value: string; className?: string }) {
  const { bars, width } = code128Bars(value);
  return (
    <svg
      viewBox={`0 0 ${width} 40`}
      preserveAspectRatio="none"
      shapeRendering="crispEdges"
      role="img"
      aria-label={`Stregkode ${value}`}
      className={className}
    >
      <rect x={0} y={0} width={width} height={40} fill="#fff" />
      {bars.map((b) => (
        <rect key={b.x} x={b.x} y={0} width={b.width} height={40} fill="#000" />
      ))}
    </svg>
  );
}

function Card({ card, station }: { card: CommandCard; station: string | null }) {
  return (
    <div
      className="command-card flex flex-col items-center rounded-[12px] border-[3px] bg-white px-8 py-5 text-black"
      style={{ borderColor: TONES[card.tone] }}
    >
      <div className="flex w-full items-baseline justify-between text-[12px] text-[var(--ds-grey-medium-05)]">
        <span>{station ?? "Kommandokort"}</span>
        <span>{card.meaning}</span>
      </div>
      <div
        className={`mt-1 max-w-full text-center leading-none font-bold break-all ${
          card.word.length > 14 ? "text-[28px] tracking-[0.04em]" : "text-[56px] tracking-[0.08em]"
        }`}
        style={{ color: TONES[card.tone], printColorAdjust: "exact", WebkitPrintColorAdjust: "exact" }}
      >
        {card.word}
      </div>
      <Code128 value={card.payload} className="mt-4 h-[22mm] w-[90mm]" />
      <div className="mt-1 font-mono text-[14px] tracking-[0.1em]">{card.payload}</div>
    </div>
  );
}

export function CommandCardSheets({ sheets }: { sheets: CardSheet[] }) {
  return (
    <div className="command-cards-print flex flex-col gap-8">
      <style>{`
        @media print {
          @page { size: A4 portrait; margin: 12mm; }
          body * { visibility: hidden; }
          .command-cards-print, .command-cards-print * { visibility: visible; }
          .command-cards-print { position: absolute; left: 0; top: 0; width: 100%; gap: 0; }
          .command-sheet { break-after: page; gap: 6mm; }
          .command-sheet:last-child { break-after: auto; }
          .command-card { break-inside: avoid; height: 76mm; justify-content: center; }
        }
      `}</style>
      {sheets.map((sheet, i) => (
        <section key={sheet.station ?? i} className="command-sheet flex flex-col gap-4">
          {sheet.station && <h2 className="text-[18px] font-semibold">{sheet.station}</h2>}
          {sheet.cards.map((card, j) => (
            <Card key={`${j}-${card.payload}`} card={card} station={sheet.station} />
          ))}
        </section>
      ))}
    </div>
  );
}
