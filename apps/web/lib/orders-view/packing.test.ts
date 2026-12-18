import { describe, expect, it } from "vitest";
import type { OrderPosition } from "@/lib/orderdoc/types";
import type { OrderElement } from "@/lib/reports/types";
import { packingList } from "./packing";

const position = (number: number, quantity: number | null, over: Partial<OrderPosition> = {}): OrderPosition =>
  ({
    label: `Pos. ${number}`,
    number,
    subNumber: null,
    system: "Drej Kip",
    quantity,
    sizeWithoutCoupling: { width: 1485, height: 1380, text: "1485,0 * 1380,0" },
    ...over,
  }) as OrderPosition;

const element = (pos: number, piece: number, checkedOutAt: string | null = null, sub = 1): OrderElement =>
  ({
    barcode: `058830${String(pos).padStart(2, "0")}${String(sub).padStart(2, "0")}${String(piece).padStart(2, "0")}`,
    position: pos,
    subPosition: sub,
    piece,
    checkedOutAt,
  }) as OrderElement;

const T = "2026-11-30T09:00:00.000Z";
const checkout = (e: OrderElement) => ({ barcode: e.barcode, isCheckout: true });

describe("packingList", () => {
  it("is null for an order never checked out", () => {
    expect(packingList([position(1, 2)], [element(1, 1)], [{ barcode: "x", isCheckout: false }])).toBeNull();
  });

  it("a chip per piece of every position, lit when checked out, counted against the list", () => {
    const a = element(1, 1, T);
    const b = element(2, 2, T);
    const list = packingList([position(1, 2), position(2, 3, { subNumber: null })], [a, element(1, 2), b], [checkout(a), checkout(b)])!;
    expect(list).toMatchObject({ source: "document", checked: 2, expected: 5, complete: false, counter: "2 af 5 tjekket ud" });
    expect(list.rows.map((r) => [r.label, r.size, r.checked, r.done])).toEqual([
      ["Pos. 1", "1485 x 1380", 1, false],
      ["Pos. 2", "1485 x 1380", 1, false],
    ]);
    expect(list.rows[1].chips.map((c) => [c.piece, c.state, c.checkedOutAt])).toEqual([
      [1, "open", null],
      [2, "checked", T],
      [3, "open", null],
    ]);
  });

  it("every piece checked: complete", () => {
    const els = [element(1, 1, T), element(1, 2, T)];
    const list = packingList([position(1, 2)], els, els.map(checkout))!;
    expect(list).toMatchObject({ complete: true, counter: "2 af 2 tjekket ud" });
    expect(list.rows[0].done).toBe(true);
  });

  it("a piece back in production after its check-out is red, not lit", () => {
    const back = element(1, 1, null);
    const list = packingList([position(1, 1)], [back], [checkout(back)])!;
    expect(list.rows[0].chips[0]).toMatchObject({ state: "back", extra: false });
    expect(list.checked).toBe(0);
  });

  it("extras: a piece above Antal and a position not on the list, shown but not counted", () => {
    const above = element(1, 3, T);
    const stray = element(7, 1, T);
    const unseen = element(8, 1); // seen at assembly, never checked out: not on the panel
    const list = packingList([position(1, 2)], [element(1, 1, T), above, stray, unseen], [checkout(above), checkout(stray)])!;
    expect(list).toMatchObject({ checked: 1, expected: 2, extras: 2, counter: "1 af 2 tjekket ud" });
    expect(list.rows.map((r) => [r.label, r.onList, r.chips.map((c) => [c.piece, c.extra])])).toEqual([
      ["Pos. 1", true, [[1, false], [2, false], [3, true]]],
      ["Pos. 7", false, [[1, true]]],
    ]);
  });

  it("a position listed twice is one row with Antal summed, as the read model counts it", () => {
    // Pos. 1 twice, Antal 2 and 1: pieces 1 to 3 expected; piece 3 is no extra.
    const third = element(1, 3, T);
    const list = packingList([position(1, 2), position(1, 1)], [element(1, 1), element(1, 2), third], [checkout(third)])!;
    expect(list).toMatchObject({ checked: 1, expected: 3, extras: 0, counter: "1 af 3 tjekket ud" });
    expect(list.rows).toHaveLength(1);
    expect(list.rows[0].chips.map((c) => [c.piece, c.state, c.extra])).toEqual([
      [1, "open", false],
      [2, "open", false],
      [3, "checked", false],
    ]);
  });

  it("a sub-position line reads Pos. 5.1 and matches sub-position 01", () => {
    const e = element(5, 1, T, 1);
    const list = packingList([position(5, 1, { subNumber: 1 })], [e], [checkout(e)])!;
    expect(list.rows[0]).toMatchObject({ key: "5:1", label: "Pos. 5.1", checked: 1, done: true });
    expect(list).toMatchObject({ checked: 1, expected: 1, extras: 0, complete: true });
  });

  it("Antal counts up the piece of a sub-position: 5.1 x4 is 05.01.01 to 05.01.04, 5.2 is 05.02.01", () => {
    const a = element(5, 4, T, 1);
    const b = element(5, 1, T, 2);
    const list = packingList([position(5, 4, { subNumber: 1 }), position(5, 1, { subNumber: 2 })], [a, b], [checkout(a), checkout(b)])!;
    expect(list.rows.map((r) => [r.key, r.label, r.chips.map((c) => c.state).join(",")])).toEqual([
      ["5:1", "Pos. 5.1", "open,open,open,checked"],
      ["5:2", "Pos. 5.2", "checked"],
    ]);
    expect(list).toMatchObject({ checked: 2, expected: 5, extras: 0 });
  });

  it("a check-out of a sub-position the list does not print is an extra, never expected (59057: 01.03)", () => {
    const one = element(1, 1, T, 1);
    const two = element(1, 1, T, 2);
    const phantom = element(1, 1, T, 3);
    const list = packingList(
      [position(1, 1, { subNumber: 1 }), position(1, 1, { subNumber: 2 })],
      [one, two, phantom],
      [checkout(one), checkout(two), checkout(phantom)]
    )!;
    expect(list).toMatchObject({ checked: 2, expected: 2, extras: 1, complete: true, counter: "2 af 2 tjekket ud" });
    expect(list.rows.map((r) => [r.label, r.onList, r.checked])).toEqual([
      ["Pos. 1.1", true, 1],
      ["Pos. 1.2", true, 1],
      ["Pos. 1.3", false, 0],
    ]);
    expect(list.rows[2].chips).toMatchObject([{ piece: 1, state: "checked", extra: true }]);
  });

  it("without a list a scanned sub-position 02 reads Pos. 5.2", () => {
    const e = element(5, 1, T, 2);
    expect(packingList([], [e], [checkout(e)])!.rows[0]).toMatchObject({ label: "Pos. 5.2", onList: true });
  });

  it("Antal unreadable: the pieces seen, and never complete", () => {
    const e = element(1, 2, T);
    const list = packingList([position(1, null)], [e], [checkout(e)])!;
    expect(list).toMatchObject({ expected: null, complete: false, counter: "1 tjekket ud · listen kendes ikke" });
    expect(list.rows[0].chips.map((c) => c.state)).toEqual(["open", "checked"]);
  });

  it("without a list: the positions seen, the count unknown", () => {
    const e = element(3, 1, T);
    const list = packingList([], [e, element(3, 2), element(4, 1)], [checkout(e)])!;
    expect(list).toMatchObject({ source: "scans", expected: null, checked: 1, counter: "1 tjekket ud · listen kendes ikke" });
    expect(list.rows.map((r) => [r.label, r.chips.length])).toEqual([
      ["Pos. 3", 2],
      ["Pos. 4", 1],
    ]);
  });
});
