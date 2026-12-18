// How a 3E list position becomes the (position, sub-position) derive matches
// barcodes on. The cases are real orders, lists and barcodes as they stood in
// raw.order_documents, raw.kmw_frames, raw.schirmer_parts and raw.scans on
// 2026-12-18.

import { describe, expect, it } from "vitest";
import { subPositionOfListed } from "@/lib/orderdoc/position";
import { orderInfoFromDocument, type SeenElement } from "./orderinfo";

/** A list position by its printed label: "3", or "1.2". */
function listed(label: string, quantity: number | null = 1) {
  const [number, sub] = label.split(".").map(Number);
  return { label, number, subNumber: sub ?? null, quantity, system: "Rationel", fields: [] };
}

/** A scanned element by the middle of its barcode: "01.02" is position 1, sub-position 2, piece 1. */
function seen(orderNo: number, ...keys: string[]): SeenElement[] {
  return keys.map((key) => {
    const [position, subPosition, piece = 1] = key.split(".").map(Number);
    const pair = (n: number) => String(n).padStart(2, "0");
    return { barcode: `0${String(orderNo).padStart(5, "0")}${pair(position)}${pair(subPosition)}${pair(piece)}`, position, subPosition };
  });
}

function expectedOf(orderNo: number, labels: ReturnType<typeof listed>[], scans: SeenElement[] = []) {
  const info = orderInfoFromDocument(orderNo, { header: {}, positions: labels }, scans);
  return (info?.expectedElements ?? []).map((e) => `${e.position}:${e.subPosition}x${e.quantity}`);
}

const total = (lines: string[]) => lines.reduce((sum, line) => sum + Number(line.split("x")[1]), 0);

describe("subPositionOfListed", () => {
  it("is the printed sub-number, and 1 for a position printed without one", () => {
    expect(subPositionOfListed(null)).toBe(1);
    expect(subPositionOfListed(undefined)).toBe(1);
    expect(subPositionOfListed(1)).toBe(1);
    expect(subPositionOfListed(2)).toBe(2);
    expect(subPositionOfListed(4)).toBe(4);
    // Never a sub-position a label cannot carry.
    expect(subPositionOfListed(0)).toBe(1);
    expect(subPositionOfListed(Number.NaN)).toBe(1);
  });
});

describe("orderInfoFromDocument: expected elements", () => {
  it("a plain position is sub-position 01", () => {
    expect(expectedOf(59002, [listed("3")], seen(59002, "03.01"))).toEqual(["3:1x1"]);
  });

  it("Antal above 1 is one line with that many pieces (58898: position 2, Antal 2)", () => {
    // The barcodes are 02.01.01 and 02.01.02: the piece counts up, not the sub-position.
    const lines = expectedOf(58898, [listed("2", 2)], seen(58898, "02.01.01", "02.01.02"));
    expect(lines).toEqual(["2:1x2"]);
  });

  it("a coupled element: 1.1 and 1.2 are sub-positions 01 and 02 (59057)", () => {
    const lines = expectedOf(59057, [listed("1.1"), listed("1.2")], seen(59057, "01.01", "01.02"));
    expect(lines).toEqual(["1:1x1", "1:2x1"]);
    expect(total(lines)).toBe(2);
  });

  it("a sub-position the list does not print is not expected (59057: 01.03 checked out at Pakning)", () => {
    // The station's checklist took "1.2" for sub-position 03 and checked that
    // out. No machine ever made a 01.03: it must not count as an element.
    const lines = expectedOf(59057, [listed("1.1"), listed("1.2")], seen(59057, "01.01", "01.02", "01.03"));
    expect(lines).toEqual(["1:1x1", "1:2x1"]);
  });

  it("sub-numbers need not start at 1 or run on: 1.1 and 2.2 beside plain positions (59013)", () => {
    const list = [listed("1.1"), listed("2.2"), listed("3"), listed("4"), listed("5")];
    const lines = expectedOf(59013, list, seen(59013, "01.01", "02.02", "03.01", "04.01", "05.01"));
    expect(lines).toEqual(["1:1x1", "2:2x1", "3:1x1", "4:1x1", "5:1x1"]);
    expect(total(lines)).toBe(5);
  });

  it("a gap in the sub-numbers stays a gap (58676: 1.1, 1.3, 2.1, 2.2)", () => {
    const list = [listed("1.1"), listed("1.3"), listed("2.1"), listed("2.2")];
    expect(expectedOf(58676, list, seen(58676, "01.01", "01.03", "02.01", "02.02"))).toEqual(["1:1x1", "1:3x1", "2:1x1", "2:2x1"]);
  });

  it("Antal above 1 on a sub-numbered position (58556: 5.1 and 5.2, Antal 4 each)", () => {
    // Scanned: 05.01.01 to 05.01.04, and 05.02.01 and 05.02.02.
    const scans = seen(58556, "05.01.01", "05.01.02", "05.01.03", "05.01.04", "05.02.01", "05.02.02");
    expect(expectedOf(58556, [listed("5.1", 4), listed("5.2", 4)], scans)).toEqual(["5:1x4", "5:2x4"]);
  });

  it("an unreadable Antal expects the pieces seen at that sub-position, at least one", () => {
    expect(expectedOf(59999, [listed("1.1", null), listed("1.2", null)], seen(59999, "01.01.01", "01.01.02"))).toEqual([
      "1:1x2",
      "1:2x1",
    ]);
  });

  it("a position printed without sub-numbers lends its line to a scanned sub-position 02", () => {
    expect(expectedOf(59999, [listed("5", 2)], seen(59999, "05.01", "05.02"))).toEqual(["5:1x2", "5:2x1"]);
  });

  it("a scanned position the list does not have gets no line", () => {
    expect(expectedOf(59999, [listed("1")], seen(59999, "01.01", "02.01"))).toEqual(["1:1x1"]);
  });
});
