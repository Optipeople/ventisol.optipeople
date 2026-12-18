import type { OrderDocument, OrderPosition } from "./types";

/**
 * The barcode sub-position of a list position: its printed sub-number ("5.1" is 1, "5.2" is 2),
 * and 1 for a position printed without one ("5"). So "3" is 03.01, "1.1" is 01.01, "2.2" is 02.02,
 * and a gap in the printed sub-numbers stays a gap. Antal counts up the piece, never the
 * sub-position: "5.1" with Antal 4 is 05.01.01 to 05.01.04. Checked against the live data on
 * 2026-12-18 (docs/order-documents.md, Barcode and sub-position). The one rule for the whole web
 * app: the read model, the Pakkeliste panel and positionFor all go through it.
 */
export function subPositionOfListed(subNumber: number | null | undefined): number {
  return typeof subNumber === "number" && Number.isFinite(subNumber) && subNumber >= 1 ? Math.round(subNumber) : 1;
}

/**
 * The position of a document for a barcode's position and sub-position: the line whose printed
 * sub-number is the sub-position (01 is "5" or "5.1", 02 is "5.2"). A sub-position 02 or more that
 * no line prints falls back on the position printed without a sub-number, so its pieces still get
 * the position's type and text. A position printed with sub-numbers ("1.1", "1.2") names its parts
 * itself: a sub-position it does not print is on no line (null), as in lib/readmodel/orderinfo.ts.
 */
export function positionFor(doc: Pick<OrderDocument, "positions">, position: number, subPosition = 1): OrderPosition | null {
  const sub = subPosition >= 1 ? subPosition : 1;
  return (
    doc.positions.find((p) => p.number === position && subPositionOfListed(p.subNumber) === sub) ??
    doc.positions.find((p) => p.number === position && p.subNumber == null) ??
    null
  );
}

export interface BarcodeParts {
  orderNumber: number;
  position: number;
  subPosition: number;
  piece: number;
}

/**
 * The label barcode "058556050103": a 0, order 58556, position 05, sub-position 01, piece 03.
 * A scan that lost its leading 0 (11 digits, not starting with 0) is taken too. Null for anything
 * else, also the 14-digit profile labels, which need the station app's order hints to read.
 */
export function parseElementBarcode(barcode: string): BarcodeParts | null {
  let raw = barcode.trim();
  if (!/^\d+$/.test(raw)) return null;
  if (raw.length === 11 && raw[0] !== "0") raw = `0${raw}`;
  if (raw.length !== 12) return null;
  return {
    orderNumber: Number(raw.slice(1, 6)),
    position: Number(raw.slice(6, 8)),
    subPosition: Number(raw.slice(8, 10)),
    piece: Number(raw.slice(10, 12)),
  };
}

/**
 * The position an element's barcode belongs to, or null: not a barcode, no such position, or a
 * barcode of another order than the document's.
 */
export function positionForBarcode(doc: Pick<OrderDocument, "positions" | "header">, barcode: string): OrderPosition | null {
  const parts = parseElementBarcode(barcode);
  if (!parts) return null;
  if (doc.header.orderNumber !== null && doc.header.orderNumber !== parts.orderNumber) return null;
  return positionFor(doc, parts.position, parts.subPosition);
}
