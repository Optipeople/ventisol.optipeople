// The extra barcodes printed on /indstillinger/kommandokort, kept in the
// OptiCloud list VentisolBarcodes (one row a code), so everyone sees the same
// ones. Read and written as the service account; the list and its columns
// are made the first time a code is added. In fixture mode the list lives in
// memory (lib/sync/fixture-lists.ts).

import { getValue, type MasterDataRow } from "@/lib/scans";
import { getOptiCloudLists, type ListColumn, type ListsAccess, type OptiCloudLists } from "@/lib/sync/opticloud-service";
import { extraCodeError, EXTRA_MAX_LENGTH } from "./command-cards";

export const BARCODE_TABLE_NAME = "VentisolBarcodes";

const COLUMNS: readonly ListColumn[] = [
  { name: "Code", friendlyName: "Stregkode", dataType: 0, isRequired: true },
  { name: "Text", friendlyName: "Tekst på kortet", dataType: 0 },
  { name: "AddedBy", friendlyName: "Tilføjet af", dataType: 0 },
  { name: "AddedAt", friendlyName: "Tilføjet", dataType: 3 },
];

/** Rows read at most: far more codes than anyone prints. */
const MAX_PAGES = 5;
const PAGE_SIZE = 200;

export interface ExtraBarcode {
  /** The row's id in OptiCloud. */
  id: string;
  payload: string;
  /** The text on the card, "" for the code itself. */
  word: string;
}

export type ExtraBarcodesResult = { ok: true; codes: ExtraBarcode[] } | { ok: false; error: string };

/** What a list access that is not "ok" means to the user, in Danish. */
function accessError(access: Exclude<ListsAccess, { status: "ok" }>): string {
  switch (access.status) {
    case "not_configured":
      return "OptiCloud er ikke sat op til portalen, så stregkoderne kan ikke hentes eller gemmes.";
    case "login_backoff":
      return "OptiCloud afviste portalens login. Prøv igen om lidt.";
    case "unavailable":
      return "OptiCloud kan ikke nås lige nu. Prøv igen om lidt.";
  }
}

const text = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : String(value));

/** A row as a code, null when it holds none that can be printed. */
export function rowToBarcode(row: MasterDataRow): (ExtraBarcode & { addedAt: string }) | null {
  const payload = text(getValue(row.values, "Code")).trim();
  if (!row.id || extraCodeError(payload) !== null) return null;
  return {
    id: row.id,
    payload,
    word: text(getValue(row.values, "Text")).trim(),
    addedAt: text(getValue(row.values, "AddedAt")) || text(row.createdDate),
  };
}

async function readAll(lists: OptiCloudLists, tableId: string): Promise<ExtraBarcode[]> {
  const found: (ExtraBarcode & { addedAt: string })[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { rows, totalPage } = await lists.loadRowsPage(tableId, page, { pageSize: PAGE_SIZE });
    for (const row of rows) {
      const code = rowToBarcode(row);
      if (code) found.push(code);
    }
    // The page count when OptiCloud gives it; else a short page is the last.
    if (totalPage !== null ? page >= totalPage : rows.length < PAGE_SIZE) break;
  }
  // In the order they were added.
  found.sort((a, b) => a.addedAt.localeCompare(b.addedAt));
  return found.map(({ id, payload, word }) => ({ id, payload, word }));
}

/** Every extra code, oldest first. No list yet is no codes. */
export async function listExtraBarcodes(now = Date.now()): Promise<ExtraBarcodesResult> {
  try {
    const access = await getOptiCloudLists(now);
    if (access.status !== "ok") return { ok: false, error: accessError(access) };
    const tableId = await access.lists.findTableId(BARCODE_TABLE_NAME);
    return { ok: true, codes: tableId ? await readAll(access.lists, tableId) : [] };
  } catch (error) {
    console.error("Kommandokort: the extra barcodes could not be read:", error);
    return { ok: false, error: "Stregkoderne kunne ikke hentes fra OptiCloud. Prøv igen om lidt." };
  }
}

/** The list's id, the list and its missing columns made first. */
async function ensureTable(lists: OptiCloudLists): Promise<string> {
  const tableId =
    (await lists.findTableId(BARCODE_TABLE_NAME)) ??
    (await lists.createTable(
      BARCODE_TABLE_NAME,
      "Ventisol stregkoder",
      "Ekstra stregkoder til udskrift under Kommandokort i Ventisol-portalen."
    ));
  const have = new Set((await lists.getColumns(tableId)).map((n) => n.toLowerCase()));
  for (const column of COLUMNS) {
    if (!have.has(column.name.toLowerCase())) await lists.addColumn(tableId, column);
  }
  return tableId;
}

export type WriteResult = { ok: true } | { ok: false; error: string; field?: "payload" };

export async function addExtraBarcode(
  input: { payload: string; word: string },
  addedBy: string,
  now = Date.now()
): Promise<WriteResult> {
  const payload = input.payload.trim();
  const problem = extraCodeError(payload);
  if (problem) return { ok: false, error: problem, field: "payload" };
  const word = input.word.trim().slice(0, EXTRA_MAX_LENGTH);

  const access = await getOptiCloudLists(now);
  if (access.status !== "ok") return { ok: false, error: accessError(access) };
  const tableId = await ensureTable(access.lists);
  await access.lists.createRow(tableId, {
    Code: payload,
    Text: word,
    AddedBy: addedBy,
    AddedAt: new Date(now).toISOString(),
  });
  return { ok: true };
}

/** Deletes a code. Only a row of this list: an id from elsewhere is refused. */
export async function removeExtraBarcode(id: string, now = Date.now()): Promise<WriteResult> {
  const access = await getOptiCloudLists(now);
  if (access.status !== "ok") return { ok: false, error: accessError(access) };
  const tableId = await access.lists.findTableId(BARCODE_TABLE_NAME);
  const codes = tableId ? await readAll(access.lists, tableId) : [];
  if (!codes.some((c) => c.id === id)) return { ok: false, error: "Stregkoden findes ikke længere. Genindlæs siden." };
  await access.lists.deleteRow(id);
  return { ok: true };
}
