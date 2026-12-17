// The batch proposal tools (batch-rules.ts) on PGlite with row level
// security on: reading the rules and a week's proposal, a save that is
// direct and reports its effect, Danish validation errors, undo, and the
// refusals for a role without batchrules.edit.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Claims } from "@/lib/db";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import { NOW } from "@/lib/reports/test-support";
import { loadBatchRules } from "@/lib/weekplan/rules-store";
import type { PlanLine, WeekPlan, WeekPlanOrder } from "@/lib/weekplan/types";
import {
  batchRuleHistory,
  batchRules,
  explainOrderBatch,
  undoBatchRules,
  updateBatchRules,
  weekBatchPlan,
  type WeekPlanSource,
} from "./batch-rules";
import { runChatTool, type ToolContext } from "./index";

const admin = testClaims("admin");
const planner = testClaims("planner");
const viewer = testClaims("viewer");
const ctx = (claims: Claims = planner): ToolContext => ({ claims, now: NOW, userName: async () => "Bente Sørensen" });

function order(orderNo: number, customer: string, lines: (Partial<PlanLine> & { units: number })[]): WeekPlanOrder {
  const full = lines.map((l) => ({ system: "SOFTLINE", colour: "Hvid", door: false, welds: l.units * 2, ...l }));
  return {
    orderNo,
    customer,
    responsible: "fbv",
    amount: null,
    remark: null,
    foilApproved: false,
    foil: null,
    htm: null,
    freeFields: {},
    hours: null,
    batches: [],
    freight: null,
    types: [],
    elements: full.reduce((n, l) => n + l.units, 0),
    welds: full.reduce((n, l) => n + l.welds, 0),
    week: 2651,
    unknown: [],
    looseParts: 0,
    lines: full,
  };
}

// Week 51: a 20-unit Danline order (split at 12 units) and two small Softline orders.
const PLAN: WeekPlan = {
  year: 2026,
  week: 51,
  fileName: null,
  orders: [
    order(7001, "JS Service ApS", [{ units: 20, system: "DANLINE" }]),
    order(7002, "Hansen Byg", [{ units: 4 }]),
    order(7003, "Jensen Tømrer", [{ units: 3 }]),
  ],
};
const source: WeekPlanSource = async (_db, year, week) => (year === 2026 && week === 51 ? PLAN : { ...PLAN, year, week, orders: [] });
const WEEK = { year: 2026, week: 51 };

describe("batch rule tools", () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  });
  beforeEach(() => db.reset());
  afterAll(() => db.close());

  it("batch_rules gives the rules in force with labels, the version and a link to the settings", async () => {
    const result = await batchRules(ctx(viewer));
    expect(result.data).toMatchObject({ source: "stored", canEdit: false, version: { id: "1", savedBy: "Standardreglerne" } });
    const numbers = (result.data as { numbers: { key: string; label: string; value: number }[] }).numbers;
    expect(numbers.find((x) => x.key === "maxUnits")).toMatchObject({ label: "Enheder pr. batch", value: 12 });
    expect(result.views[0]).toMatchObject({ kind: "table" });
    expect(result.href).toBe("/indstillinger/batchregler");
    expect((await batchRules(ctx(planner))).data).toMatchObject({ canEdit: true });
  });

  it("week_batch_plan gives the batches, the days and the assumptions, and links the week", async () => {
    const result = await weekBatchPlan(ctx(viewer), WEEK, source);
    const data = result.data as { batches: number; overflow: number; batchList: { orders: number[] }[]; assumptions: string[] };
    expect(data.batches).toBeGreaterThanOrEqual(3);
    expect(data.overflow).toBe(0);
    expect(data.batchList.filter((b) => b.orders.includes(7001))).toHaveLength(2);
    expect(data.assumptions.join(" ")).toContain("højst 12 pr. batch");
    expect(result.href).toBe("/ugeplan?uge=2026-51");
    expect(JSON.stringify(result.data)).not.toContain("hours");
  });

  it("explain_order_batch gives the order's batches with their reasons and how the rules read it", async () => {
    const result = await explainOrderBatch(ctx(viewer), { ...WEEK, orderNo: 7001 }, source);
    const data = result.data as {
      orders: { bigCustomer: string | null; lines: { systemGroup: string }[] }[];
      batches: { reasons: string[] }[];
    };
    expect(data.orders[0]).toMatchObject({ bigCustomer: "JS Service", lines: [{ systemGroup: "danline" }] });
    expect(data.batches).toHaveLength(2);
    expect(data.batches[0].reasons.length).toBeGreaterThan(0);
    const missing = await explainOrderBatch(ctx(viewer), { ...WEEK, orderNo: 9999 }, source);
    expect(missing.data).toMatchObject({ found: false });
  });

  it("update_batch_rules saves at once, as a new version with the user's name, and reports the effect on the week", async () => {
    const result = await updateBatchRules(ctx(planner), { patch: { maxUnits: 20 }, note: "Større batches", ...WEEK }, source);
    const data = result.data as {
      changed: boolean;
      versionId: string;
      changes: string[];
      effect: { week: string; before: { batches: number }; after: { batches: number } };
    };
    expect(data.changed).toBe(true);
    expect(data.changes).toEqual(["Enheder pr. batch: 12 til 20 enheder."]);
    expect(data.effect.week).toBe("2026-51");
    // The 20-unit Danline order is no longer split.
    expect(data.effect.after.batches).toBe(data.effect.before.batches - 1);
    expect(result.views.map((v) => v.kind)).toEqual(["table", "kpis", "table"]);

    const stored = await db.withUser(planner, loadBatchRules);
    expect(stored.config.maxUnits).toBe(20);
    expect(stored.versionId).toBe(data.versionId);
    expect(stored.version).toMatchObject({ createdByName: "Bente Sørensen", note: "Større batches" });

    const history = await batchRuleHistory(ctx(viewer), {});
    const versions = (history.data as { versions: { id: string; current: boolean; changes: string[] }[] }).versions;
    expect(versions[0]).toMatchObject({ id: data.versionId, current: true, changes: ["Enheder pr. batch: 12 til 20 enheder."] });
  });

  it("an invalid patch writes nothing and comes back as Danish messages per field", async () => {
    const result = await updateBatchRules(
      ctx(planner),
      { patch: { maxUnits: 0, sequence: ["Døre", "Vinduer"], systems: { sv: ["("] } } },
      source
    );
    const data = result.data as { error: string; errors: { label: string; message: string }[] };
    expect(data.error).toBe("invalid");
    const byLabel = Object.fromEntries(data.errors.map((e) => [e.label, e.message]));
    expect(byLabel["Enheder pr. batch"]).toBe("Enheder pr. batch skal være mindst 1.");
    expect(byLabel["Rækkefølge"]).toContain("hver kategori én gang");
    expect(byLabel["SV & SJV-system"]).toContain("ikke et gyldigt regulært udtryk");
    expect((await db.withUser(planner, loadBatchRules)).versionId).toBe("1");
  });

  it("an empty patch and an unchanged value save nothing", async () => {
    expect((await updateBatchRules(ctx(planner), { patch: {} }, source)).data).toMatchObject({ error: "invalid_input" });
    expect((await updateBatchRules(ctx(planner), { patch: { maxUnits: 12 } }, source)).data).toMatchObject({ changed: false });
  });

  it("undo_batch_rules goes back to the version before, as a new version", async () => {
    await updateBatchRules(ctx(planner), { patch: { doorsPerDay: 20 } }, source);
    const undo = await undoBatchRules(ctx(planner), WEEK, source);
    expect(undo.data).toMatchObject({ changed: true, revertedTo: "1", changes: ["Døre pr. dag: 20 til 17 døre."] });
    const stored = await db.withUser(planner, loadBatchRules);
    expect(stored.config.doorsPerDay).toBe(17);
    expect(stored.versionId).toBe("3");
    expect((await undoBatchRules(ctx(planner), { versionId: "999" }, source)).data).toMatchObject({ error: "not_found" });
  });

  it("repeated undo walks back one change at a time, never re-applying an undone one", async () => {
    await updateBatchRules(ctx(planner), { patch: { doorsPerDay: 20 } }, source); // 2: A
    await updateBatchRules(ctx(planner), { patch: { doorsPerDay: 21 } }, source); // 3: B
    await updateBatchRules(ctx(planner), { patch: { doorsPerDay: 22 } }, source); // 4: C
    const doors = async () => (await db.withUser(planner, loadBatchRules)).config.doorsPerDay;

    expect((await undoBatchRules(ctx(planner), {}, source)).data).toMatchObject({ changed: true, revertedTo: "3" });
    expect(await doors()).toBe(21);
    expect((await undoBatchRules(ctx(planner), {}, source)).data).toMatchObject({ changed: true, revertedTo: "2" });
    expect(await doors()).toBe(20);
    expect((await undoBatchRules(ctx(planner), {}, source)).data).toMatchObject({ changed: true, revertedTo: "1" });
    expect(await doors()).toBe(17);
    expect((await undoBatchRules(ctx(planner), {}, source)).data).toMatchObject({ error: "nothing_to_undo" });

    // A new change after the undos is undone back to where the undos left the rules.
    await updateBatchRules(ctx(planner), { patch: { doorsPerDay: 30 } }, source);
    expect((await undoBatchRules(ctx(planner), {}, source)).data).toMatchObject({ changed: true });
    expect(await doors()).toBe(17);

    // An explicit version still goes exactly there.
    expect((await undoBatchRules(ctx(planner), { versionId: "4" }, source)).data).toMatchObject({ changed: true, revertedTo: "4" });
    expect(await doors()).toBe(22);
  });

  it("batch_rule_history names no raw user ids and says when a version cannot be read", async () => {
    const nameless = (claims: Claims): ToolContext => ({ claims, now: NOW, userName: async () => null });
    await updateBatchRules(nameless(planner), { patch: { doorsPerDay: 20 } }, source);
    await db.withService((d) =>
      d.query("insert into config.batch_rule_versions (rules, created_by) values ('{\"maxUnits\": 0}'::jsonb, 'u-other')")
    );
    await updateBatchRules(ctx(planner), { patch: { doorsPerDay: 21 } }, source);

    type Row = { id: string; savedBy: string; readable: boolean; changes: string[] };
    const rows = async (claims: Claims) => ((await batchRuleHistory(ctx(claims), {})).data as { versions: Row[] }).versions;
    const mine = await rows(planner);
    expect(mine.map((r) => r.savedBy)).toEqual(["Bente Sørensen", "Ukendt bruger", "Dig", "Standardreglerne"]);
    expect(mine[1]).toMatchObject({ readable: false, changes: ["Kan ikke læses. Standardreglerne gjaldt i stedet."] });
    expect(mine.map((r) => r.savedBy).join(" ")).not.toMatch(/u-other|test-/);
    expect((await rows(viewer))[2].savedBy).toBe("Ukendt bruger");
  });

  it("with only the seeded version there is nothing to undo", async () => {
    expect((await undoBatchRules(ctx(admin), {}, source)).data).toMatchObject({ error: "nothing_to_undo" });
  });

  it("a viewer is refused, through the registry and when calling the functions directly", async () => {
    const viaChat = await runChatTool(ctx(viewer), "update_batch_rules", { patch: { maxUnits: 13 } });
    expect(viaChat.data).toMatchObject({ error: "forbidden" });
    const direct = await updateBatchRules(ctx(viewer), { patch: { maxUnits: 13 } }, source);
    expect(direct.data).toMatchObject({ error: "forbidden", message: "Kun planlæggere og administratorer kan ændre batchreglerne." });
    expect((await undoBatchRules(ctx(testClaims("ledelse")), {}, source)).data).toMatchObject({ error: "forbidden" });
    expect((await db.withUser(viewer, loadBatchRules)).versionId).toBe("1");
  });
});
