// "Pakkeliste" on the order page: the order's positions with a chip per
// piece, lit when it is checked out at a Pakning station, the time on hover.
// The same shape as the station's widget (docs/plan-packing-checklist.md §2.2).

import { formatDayTime } from "@/lib/reports/format";
import type { PackingChip, PackingList } from "@/lib/orders-view/packing";

const muted = "text-[var(--ds-grey-medium-05)]";

function chipTitle(c: PackingChip): string {
  const what =
    c.state === "checked"
      ? `Tjekket ud ${formatDayTime(c.checkedOutAt)}`
      : c.state === "back"
        ? "Tilbage i produktion efter den blev tjekket ud"
        : "Ikke tjekket ud endnu";
  return `Stk. ${c.piece}: ${what}${c.extra ? " (ikke på produktionslisten)" : ""}`;
}

function chipClass(c: PackingChip): string {
  if (c.state === "back") return "border-2 border-[var(--ds-red-dark)] text-[var(--ds-red-dark)]";
  if (c.state === "checked" && c.extra) return "border border-[var(--ds-tag-orange-dark)] bg-[var(--ds-tag-orange-light)] text-[var(--ds-orange-text)]";
  if (c.state === "checked") return "border border-[var(--ds-tag-green-dark)] bg-[var(--ds-tag-green-light)] text-[var(--ds-tag-green-dark)] font-bold";
  return `border border-dashed border-[var(--ds-grey-medium-05)] ${muted}`;
}

export function PackingListPanel({ list }: { list: PackingList }) {
  return (
    <section
      aria-label="Pakkeliste"
      className="overflow-hidden rounded-[var(--ds-radius-surface)] bg-[var(--color-surface)] border border-[var(--ds-grey-light-02)]"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-5 py-4">
        <p className="text-[14px] leading-[20px]">
          {list.complete ? (
            <span className="font-bold text-[var(--ds-tag-green-dark)]">Alle elementer er tjekket ud · klar til transport</span>
          ) : list.source === "scans" ? (
            <span className={muted}>Uden produktionsliste: kun de scannede elementer</span>
          ) : (
            <span className={muted}>Ordren kan ikke forlade pakning, før alle elementer er tjekket ud</span>
          )}
        </p>
        <p className="text-[24px] font-bold leading-[30px] tabular-nums">{list.counter}</p>
      </div>
      <ul>
        {list.rows.map((r) => (
          <li
            key={r.key}
            className={`flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-[var(--ds-grey-light-02)] px-5 py-3 ${
              r.done ? "bg-[var(--ds-tag-green-light)]" : !r.onList ? "bg-[var(--ds-tag-orange-light)]" : ""
            }`}
          >
            <span className="w-[72px] shrink-0 font-bold tabular-nums">{r.label}</span>
            <span className="min-w-[160px] flex-1 text-[14px]">
              {r.onList ? (
                <>
                  {r.description ?? <span className={muted}>Uden beskrivelse</span>}
                  {r.size && <span className={`ml-2 tabular-nums ${muted}`}>{r.size}</span>}
                </>
              ) : (
                <span className="text-[var(--ds-orange-text)]">Ikke på produktionslisten</span>
              )}
            </span>
            <span className="flex flex-wrap gap-1">
              {r.chips.map((c) => (
                <span
                  key={`${c.piece}-${c.extra}`}
                  title={chipTitle(c)}
                  className={`inline-flex h-7 min-w-7 items-center justify-center rounded-[var(--ds-radius-control)] px-1 text-[12px] tabular-nums ${chipClass(c)}`}
                >
                  {c.state === "open" ? "" : c.piece}
                  <span className="sr-only">{chipTitle(c)}</span>
                </span>
              ))}
            </span>
            <span className="w-[72px] shrink-0 text-right text-[14px] tabular-nums">
              {!r.onList ? (
                <span className="text-[var(--ds-orange-text)]">ekstra</span>
              ) : r.quantity == null ? (
                <span className={muted}>Antal ukendt</span>
              ) : (
                `${r.checked} af ${r.quantity}`
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
