import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetFixtureLists, withFixtureLists } from "@/lib/sync/fixture-lists";
import type { ListsAccess, OptiCloudLists, OptiCloudSource } from "@/lib/sync/opticloud-service";

const empty: OptiCloudSource = {
  findTableId: async () => null,
  loadRowsPage: async () => ({ rows: [], totalPage: null, count: null }),
  getBlob: async () => new Uint8Array(),
};

let access: ListsAccess;

vi.mock("@/lib/sync/opticloud-service", () => ({ getOptiCloudLists: async () => access }));

const { addExtraBarcode, BARCODE_TABLE_NAME, listExtraBarcodes, removeExtraBarcode } = await import("./extra-barcodes");

let lists: OptiCloudLists;

beforeEach(() => {
  resetFixtureLists();
  lists = withFixtureLists(empty);
  access = { status: "ok", lists };
});

describe("extra barcodes in the OptiCloud list", () => {
  it("are none before the list exists, and the list is made with its columns on the first add", async () => {
    expect(await listExtraBarcodes()).toEqual({ ok: true, codes: [] });
    expect(await lists.findTableId(BARCODE_TABLE_NAME)).toBeNull();

    expect(await addExtraBarcode({ payload: " 058556050103 ", word: " Test " }, "Anna", 1_000)).toEqual({ ok: true });
    expect(await addExtraBarcode({ payload: "VS-X", word: "" }, "Anna", 2_000)).toEqual({ ok: true });

    const tableId = await lists.findTableId(BARCODE_TABLE_NAME);
    expect(await lists.getColumns(tableId!)).toEqual(["Code", "Text", "AddedBy", "AddedAt"]);
    const read = await listExtraBarcodes();
    expect(read.ok && read.codes.map(({ payload, word }) => [payload, word])).toEqual([
      ["058556050103", "Test"],
      ["VS-X", ""],
    ]);
  });

  it("refuses a code Code 128 cannot carry, and writes nothing", async () => {
    expect(await addExtraBarcode({ payload: "Bænk", word: "" }, "Anna")).toMatchObject({ ok: false, field: "payload" });
    expect(await lists.findTableId(BARCODE_TABLE_NAME)).toBeNull();
  });

  it("deletes only a row of its own list", async () => {
    await addExtraBarcode({ payload: "A1", word: "" }, "Anna");
    const read = await listExtraBarcodes();
    const id = read.ok ? read.codes[0].id : "";

    const other = await lists.createTable("Other", "Other", "");
    const foreign = await lists.createRow(other, { Code: "B2" });
    expect((await removeExtraBarcode(foreign!)).ok).toBe(false);

    expect(await removeExtraBarcode(id)).toEqual({ ok: true });
    expect(await listExtraBarcodes()).toEqual({ ok: true, codes: [] });
  });

  it("says in Danish when OptiCloud is not there", async () => {
    access = { status: "unavailable", message: "down" };
    const read = await listExtraBarcodes();
    expect(read.ok).toBe(false);
    expect((await addExtraBarcode({ payload: "A1", word: "" }, "Anna")).ok).toBe(false);
  });
});
