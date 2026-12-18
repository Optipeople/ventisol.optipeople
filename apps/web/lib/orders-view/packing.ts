// The Pakkeliste panel of the order page: the order's positions from its 3E
// list, a chip per piece, lit when it is checked out at a Pakning station
// (docs/plan-packing-checklist.md §2.2, §7). The same shape as the station's
// widget. Pure.
//
// Expected pieces: pieces 1 to Antal of every position, matched on (position,
// sub-position, piece) as the read model does: the printed sub-number is the
// barcode's sub-position ("5" and "5.1" are 05.01, "5.2" is 05.02,
// subPositionOfListed); a position listed twice is one row with the Antal
// summed. An element checked out that the list does not hold (a position or
// sub-position not on it, or a piece above Antal) is an extra: shown, amber,
// and never counted in "12 af 18", here, on the station or in the read model.
// So a check-out of 01.03 on a list that prints "1.1" and "1.2" is a row
// "Pos. 1.3" of extras, and the order is complete without it. Without a list
// the rows are the positions seen in scans and the count is never complete.

import { subPositionOfListed } from "@/lib/orderdoc/position";
import type { OrderPosition } from "@/lib/orderdoc/types";
import type { OrderElement, OrderInterval } from "@/lib/reports/types";

/** checked: a standing check-out. back: checked out once, then scanned in at assembly (rework). open: not yet. */
export type PackingChipState = "checked" | "back" | "open";

export interface PackingChip {
  piece: number;
  state: PackingChipState;
  /** Not on the list (a piece above Antal, or a position the list does not have). */
  extra: boolean;
  /** When it was checked out (state checked). */
  checkedOutAt: string | null;
  barcode: string | null;
}

export interface PackingRow {
  key: string;
  /** "Pos. 2", "Pos. 5.1". */
  label: string;
  /** The list's own text (System), when there is one. */
  description: string | null;
  /** "1485 x 1380", from Mål u/kobling. */
  size: string | null;
  /** Antal; null when unreadable, or without a list. */
  quantity: number | null;
  /** On the list at all. */
  onList: boolean;
  chips: PackingChip[];
  /** Expected pieces checked out (extras left out). */
  checked: number;
  /** Every expected piece checked out (never when Antal is unknown). */
  done: boolean;
}

export interface PackingList {
  /** document: from the 3E list. scans: no list, the pieces seen. */
  source: "document" | "scans";
  rows: PackingRow[];
  /** Expected pieces checked out. */
  checked: number;
  /** Expected pieces; null when not known (no list, or an Antal unreadable). */
  expected: number | null;
  /** Checked-out pieces the list does not hold. */
  extras: number;
  complete: boolean;
  /** "12 af 18 tjekket ud" or "5 tjekket ud · listen kendes ikke". */
  counter: string;
}

const subOf = (s: number | null | undefined) => (s == null || s < 1 ? 1 : s);
const posKey = (position: number, sub: number) => `${position}:${sub}`;
/** A row the list has: as printed, "Pos. 5" or "Pos. 5.1". */
const listedLabel = (p: OrderPosition, sub: number) => `Pos. ${p.number}${p.subNumber == null ? "" : `.${sub}`}`;
/** A row from scans alone: sub-position 01 is the position, 02 is "Pos. 5.2". */
const scannedLabel = (position: number, sub: number) => `Pos. ${position}${sub > 1 ? `.${sub}` : ""}`;

function chipOf(e: OrderElement | undefined, piece: number, extra: boolean, everChecked: Set<string>): PackingChip {
  if (!e) return { piece, state: "open", extra, checkedOutAt: null, barcode: null };
  const state: PackingChipState = e.checkedOutAt ? "checked" : everChecked.has(e.barcode) ? "back" : "open";
  return { piece, state, extra, checkedOutAt: e.checkedOutAt, barcode: e.barcode };
}

/**
 * The checklist of one order. Null when nothing on the order was ever checked
 * out: the order is not packed with the checklist, and the panel is not shown.
 */
export function packingList(
  positions: OrderPosition[],
  elements: OrderElement[],
  intervals: Pick<OrderInterval, "barcode" | "isCheckout">[]
): PackingList | null {
  const everChecked = new Set(intervals.filter((i) => i.isCheckout).map((i) => i.barcode));
  if (everChecked.size === 0 && !elements.some((e) => e.checkedOutAt)) return null;

  // Elements by position and piece.
  const byPos = new Map<string, Map<number, OrderElement>>();
  for (const e of elements) {
    if (e.position == null || e.piece == null) continue;
    const key = posKey(e.position, subOf(e.subPosition));
    const pieces = byPos.get(key) ?? new Map<number, OrderElement>();
    pieces.set(e.piece, e);
    byPos.set(key, pieces);
  }
  const shown = (e: OrderElement) => e.checkedOutAt != null || everChecked.has(e.barcode);

  const rows: PackingRow[] = [];
  const taken = new Set<string>();
  const source: PackingList["source"] = positions.length > 0 ? "document" : "scans";
  let unknownCount = source === "scans";

  // A position the list has twice (same number and sub-position) is one row
  // with the Antal summed, as the read model's groups and the station's
  // Expected count it.
  const antal = (p: OrderPosition) => (typeof p.quantity === "number" && p.quantity > 0 ? Math.round(p.quantity) : null);
  const quantities = new Map<string, number | null>();
  for (const p of positions) {
    if (!p || typeof p.number !== "number") continue;
    const key = posKey(p.number, subPositionOfListed(p.subNumber));
    const q = antal(p);
    if (!quantities.has(key)) quantities.set(key, q);
    else {
      // An unreadable Antal on either makes the row's unknown.
      const before = quantities.get(key) ?? null;
      quantities.set(key, before == null || q == null ? null : before + q);
    }
  }

  for (const p of positions) {
    if (!p || typeof p.number !== "number") continue;
    const sub = subPositionOfListed(p.subNumber);
    const key = posKey(p.number, sub);
    if (taken.has(key)) continue;
    taken.add(key);
    const seen = byPos.get(key) ?? new Map<number, OrderElement>();
    const quantity = quantities.get(key) ?? null;
    if (quantity == null) unknownCount = true;
    const chips: PackingChip[] = [];
    const upTo = quantity ?? Math.max(0, ...seen.keys());
    for (let piece = 1; piece <= upTo; piece++) chips.push(chipOf(seen.get(piece), piece, false, everChecked));
    for (const [piece, e] of [...seen.entries()].sort((a, b) => a[0] - b[0])) {
      if (piece > upTo && shown(e)) chips.push(chipOf(e, piece, true, everChecked));
    }
    const checked = chips.filter((c) => !c.extra && c.state === "checked").length;
    rows.push({
      key,
      label: listedLabel(p, sub),
      description: typeof p.system === "string" && p.system.trim() ? p.system.trim() : null,
      size: p.sizeWithoutCoupling ? `${Math.round(p.sizeWithoutCoupling.width)} x ${Math.round(p.sizeWithoutCoupling.height)}` : null,
      quantity,
      onList: true,
      chips,
      checked,
      done: quantity != null && checked >= quantity,
    });
  }

  // Positions and sub-positions the list does not have: with a list only what
  // was checked out (extras), without one every position seen.
  const rest = [...byPos.entries()]
    .filter(([key]) => !taken.has(key))
    .map(([key, pieces]) => {
      const [position, sub] = key.split(":").map(Number);
      const list = [...pieces.entries()].sort((a, b) => a[0] - b[0]);
      const extra = source === "document";
      const chips = list.filter(([, e]) => !extra || shown(e)).map(([piece, e]) => chipOf(e, piece, extra, everChecked));
      const checked = extra ? 0 : chips.filter((c) => c.state === "checked").length;
      return {
        position,
        sub,
        row: {
          key,
          label: scannedLabel(position, sub),
          description: null,
          size: null,
          quantity: null,
          onList: !extra,
          chips,
          checked,
          done: false,
        } satisfies PackingRow,
      };
    })
    .filter((r) => r.row.chips.length > 0)
    .sort((a, b) => a.position - b.position || a.sub - b.sub)
    .map((r) => r.row);
  rows.push(...rest);

  const checked = rows.reduce((n, r) => n + r.checked, 0);
  const expected = unknownCount ? null : rows.reduce((n, r) => n + (r.onList ? (r.quantity ?? 0) : 0), 0);
  const extras = rows.reduce((n, r) => n + r.chips.filter((c) => c.extra && c.state === "checked").length, 0);
  const complete = expected != null && checked >= expected;
  return {
    source,
    rows,
    checked,
    expected,
    extras,
    complete,
    counter: expected != null ? `${checked} af ${expected} tjekket ud` : `${checked} tjekket ud · listen kendes ikke`,
  };
}
