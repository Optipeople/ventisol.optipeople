// Lists written in fixture mode (VENTISOL_FIXTURES=1): kept in process
// memory instead of OptiCloud, so writing to a list can be tried without a
// login. They are gone when the dev server stops.

import { randomUUID } from "node:crypto";
import { PAGE_SIZE } from "@/lib/paging";
import type { MasterDataRow } from "@/lib/scans";
import type { OptiCloudLists, OptiCloudSource } from "./opticloud-service";

interface FixtureList {
  id: string;
  name: string;
  columns: string[];
  rows: MasterDataRow[];
}

// On globalThis: `next dev` evaluates modules again on every hot reload.
const key = Symbol.for("ventisol.fixture.lists");
const store = globalThis as unknown as { [key]?: Map<string, FixtureList> };
const lists = (): Map<string, FixtureList> => (store[key] ??= new Map());

/** Forgets every fixture list. For tests. */
export function resetFixtureLists(): void {
  lists().clear();
}

function byId(tableId: string): FixtureList | undefined {
  return [...lists().values()].find((l) => l.id === tableId);
}

/** `source` with the in-memory lists in front of it. */
export function withFixtureLists(source: OptiCloudSource): OptiCloudLists {
  return {
    ...source,
    async findTableId(name) {
      return lists().get(name.toLowerCase())?.id ?? source.findTableId(name);
    },
    async loadRowsPage(tableId, page, query = {}) {
      const list = byId(tableId);
      if (!list) return source.loadRowsPage(tableId, page, query);
      const size = query.pageSize ?? PAGE_SIZE;
      const rows = list.rows.slice((page - 1) * size, page * size);
      return { rows, count: list.rows.length, totalPage: Math.max(1, Math.ceil(list.rows.length / size)) };
    },
    async getColumns(tableId) {
      return byId(tableId)?.columns ?? [];
    },
    async createTable(name) {
      const list: FixtureList = { id: `fixture-list-${randomUUID()}`, name, columns: [], rows: [] };
      lists().set(name.toLowerCase(), list);
      return list.id;
    },
    async addColumn(tableId, column) {
      byId(tableId)?.columns.push(column.name);
    },
    async createRow(tableId, values) {
      const list = byId(tableId);
      if (!list) throw new Error("OptiCloud CreateRow failed: 404.");
      const row: MasterDataRow = { id: randomUUID(), createdDate: new Date().toISOString(), values: { ...values } };
      list.rows.push(row);
      return row.id;
    },
    async deleteRow(rowId) {
      for (const list of lists().values()) list.rows = list.rows.filter((r: MasterDataRow) => r.id !== rowId);
    },
  };
}
