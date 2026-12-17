// The Batchregler server actions (app/(app)/indstillinger/actions.ts) against
// the real migrations on an in-process PGlite. Only the session is faked:
// the capability check, the data layer and row level security are real.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Claims } from "@/lib/db";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import { DEFAULT_BATCH_RULES_CONFIG, type BatchRulesConfig } from "@/lib/weekplan/rules-config";
import { listBatchRuleVersions, loadBatchRules } from "@/lib/weekplan/rules-store";
import { BATCH_RULES_STALE_MESSAGE, getBatchRulesView, saveBatchRulesFromPage } from "./batch-rules";
import { FORBIDDEN_MESSAGE, INVALID_MESSAGE } from "./result";

const access = vi.hoisted(() => ({ current: null as { role: string; claims: unknown; roleDegraded: boolean } | null }));

vi.mock("@/lib/auth", () => ({
  getPortalAccess: async () => access.current,
  getSession: async () => ({ status: "ok", user: { id: "u", email: "bente@ventisol.dk", name: "Bente" } }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

const { revertBatchRulesAction, saveBatchRulesAction } = await import("@/app/(app)/indstillinger/actions");

const admin = testClaims("admin", "u-admin");
const planner = testClaims("planner", "u-planner");
const viewer = testClaims("viewer", "u-viewer");

function as(claims: Claims) {
  access.current = { role: claims.role, claims, roleDegraded: false };
}

const clone = (c: BatchRulesConfig): BatchRulesConfig => JSON.parse(JSON.stringify(c));

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
}, 120_000);

beforeEach(async () => {
  await testDb.reset();
});

afterAll(async () => {
  await testDb?.close();
});

const current = () => testDb.withUser(admin, loadBatchRules);
const auditActions = () =>
  testDb.withService((db) => db.query<{ action: string }>("select action from app.audit_log order by id"));

describe("Batchregler actions", () => {
  it("a planner saves the whole rule set with a note, as a new version with their name", async () => {
    as(planner);
    const base = await current();
    const config = clone(DEFAULT_BATCH_RULES_CONFIG);
    config.maxUnits = 14;
    config.bigCustomers.push({ name: "Nyt Byg", match: "\\bnyt\\s*byg\\b" });
    config.sequence = ["Danline", "Døre", "Vinduer", "SV & SJV"];

    const result = await saveBatchRulesAction({ config, note: "Prøver 14", baseVersionId: base.versionId });
    expect(result).toEqual({ ok: true, message: "Batchreglerne er gemt." });

    const after = await current();
    expect(after.config).toEqual(config);
    expect(after.version?.note).toBe("Prøver 14");
    expect(after.version?.createdByName).toBe("Bente");
    expect(after.version?.createdBy).toBe("u-planner");
    expect((await auditActions()).map((r) => r.action)).toContain("batchrules.update");

    const view = await getBatchRulesView(planner);
    expect(view.versionId).toBe(after.versionId);
    expect(view.history[0].changes).toEqual([
      "Enheder pr. batch: 12 til 14 enheder.",
      'Storkunde tilføjet: Nyt Byg (mønster "\\bnyt\\s*byg\\b").',
      "Rækkefølge: Døre, Danline, Vinduer, SV & SJV til Danline, Døre, Vinduer, SV & SJV.",
    ]);
    expect(view.history.at(-1)?.first).toBe(true);
  });

  it("saving the same rules writes nothing", async () => {
    as(admin);
    const base = await current();
    const result = await saveBatchRulesAction({ config: clone(base.config), baseVersionId: base.versionId });
    expect(result).toEqual({ ok: true, message: "Ingen ændringer. Reglerne er som før." });
    expect(await testDb.withUser(admin, (db) => listBatchRuleVersions(db))).toHaveLength(1);
  });

  it("refuses invalid rules with a Danish message per field and writes nothing", async () => {
    as(admin);
    const base = await current();
    const config = clone(DEFAULT_BATCH_RULES_CONFIG) as unknown as Record<string, unknown>;
    config.maxUnits = 0;
    config.days = "fem";
    (config.bigCustomers as { name: string; match: string }[])[1].match = "(";
    (config.systems as Record<string, string[]>).sv = [];

    const result = await saveBatchRulesAction({ config, baseVersionId: base.versionId });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe(INVALID_MESSAGE);
    expect(result.fieldErrors).toEqual({
      maxUnits: "Enheder pr. batch skal være mindst 1.",
      days: "Dage i ugen skal være et tal.",
      "bigCustomers.1.match": "Mønsteret er ikke et gyldigt regulært udtryk.",
      "systems.sv": "Der skal være mindst ét mønster.",
    });
    expect((await current()).versionId).toBe(base.versionId);
    expect(await auditActions()).toEqual([]);
  });

  it("refuses a pattern that could hang the server, with a Danish message on the field", async () => {
    as(planner);
    const base = await current();
    const config = clone(base.config);
    config.bigCustomers[0].match = "^(.+)+xyz";
    config.systems.danline = ["DANLINE", "(?<=70 )DL"];
    const result = await saveBatchRulesAction({ config, baseVersionId: base.versionId });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.fieldErrors?.["bigCustomers.0.match"]).toMatch(/^Mønsteret må ikke gentage en gruppe, der selv gentager noget/);
    expect(result.fieldErrors?.["systems.danline.1"]).toMatch(/^Mønsteret må ikke se frem eller tilbage/);
    expect((await current()).versionId).toBe(base.versionId);
  });

  it("history says a stored version cannot be read instead of a made-up change", async () => {
    await testDb.withService((db) =>
      db.query("insert into config.batch_rule_versions (rules, created_by) values ('{\"maxUnits\": 0}'::jsonb, 'u-admin')")
    );
    const view = await getBatchRulesView(admin);
    expect(view.source).toBe("invalid");
    expect(view.history[0]).toMatchObject({ valid: false, changes: ["Kan ikke læses. Standardreglerne gjaldt i stedet."] });
  });

  it("refuses a save on top of a version that is no longer current", async () => {
    as(admin);
    const base = await current();
    const first = clone(base.config);
    first.maxUnits = 10;
    expect((await saveBatchRulesAction({ config: first, baseVersionId: base.versionId })).ok).toBe(true);

    const stale = clone(base.config);
    stale.days = 4;
    expect(await saveBatchRulesAction({ config: stale, baseVersionId: base.versionId })).toEqual({
      ok: false,
      error: BATCH_RULES_STALE_MESSAGE,
    });
    expect((await current()).config.maxUnits).toBe(10);
    expect((await current()).config.days).toBe(5);
  });

  it("reverts to an older version as a new version", async () => {
    as(planner);
    const seeded = await current();
    const changed = clone(seeded.config);
    changed.colours.grey.push("antracit");
    await saveBatchRulesAction({ config: changed, baseVersionId: seeded.versionId });
    expect((await current()).config.colours.grey).toContain("antracit");

    const result = await revertBatchRulesAction(seeded.versionId);
    expect(result).toEqual({ ok: true, message: `Reglerne fra version ${seeded.versionId} gælder igen.` });
    const after = await current();
    expect(after.config).toEqual(seeded.config);
    expect(after.versionId).not.toBe(seeded.versionId);
    expect(await testDb.withUser(admin, (db) => listBatchRuleVersions(db))).toHaveLength(3);
    expect((await auditActions()).map((r) => r.action)).toEqual(["batchrules.update", "batchrules.revert"]);

    expect(await revertBatchRulesAction("999999")).toEqual({
      ok: false,
      error: "Versionen findes ikke længere. Genindlæs siden.",
    });
  });

  it("refuses a viewer, both at the capability check and in the database", async () => {
    as(viewer);
    const base = await current();
    const config = clone(base.config);
    config.maxUnits = 20;
    expect(await saveBatchRulesAction({ config, baseVersionId: base.versionId })).toEqual({
      ok: false,
      error: FORBIDDEN_MESSAGE,
    });
    expect(await revertBatchRulesAction(base.versionId)).toEqual({ ok: false, error: FORBIDDEN_MESSAGE });

    // Past the friendly first line, row level security says no.
    expect(await saveBatchRulesFromPage(viewer, { config, baseVersionId: base.versionId }, "Viewer")).toEqual({
      ok: false,
      error: FORBIDDEN_MESSAGE,
    });
    expect((await current()).versionId).toBe(base.versionId);
  });
});
