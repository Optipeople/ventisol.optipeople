// The batch proposal's editable rules: the defaults are today's rules, the
// validation, and the versions in config.batch_rule_versions on an
// in-process PGlite with row level security on.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Claims, Db } from "@/lib/db";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import { BATCH_RULES, batchAssumptions, bigCustomer, colourClass, proposeBatches, systemGroup } from "./batches";
import { isSvSystem } from "./classify";
import {
  applyBatchRulesPatch,
  BATCH_RULE_LISTS,
  BATCH_RULE_NUMBERS,
  DEFAULT_BATCH_RULES_CONFIG,
  diffBatchRules,
  MATCH_TEXT_LIMIT,
  parseBatchRulesConfig,
  patternRisk,
  toBatchRules,
  type BatchRulesConfig,
} from "./rules-config";
import {
  BatchRulesInvalidError,
  BatchRulesStaleError,
  BatchRuleVersionNotFoundError,
  listBatchRuleVersions,
  loadBatchRules,
  revertBatchRules,
  saveBatchRules,
  undoTarget,
} from "./rules-store";
import type { PlanLine, WeekPlanOrder } from "./types";

// The rules as they were written in batches.ts before they moved to the database.
const OLD = {
  bigCustomers: [
    { name: "JS Service", pattern: /\bjs[\s.-]*service\b/i },
    { name: "Link Betong", pattern: /\blink[\s-]*betong\b/i },
    { name: "Bygma Balslev", pattern: /\bbygma\b.*\bbal?slev\b/i },
  ],
  white: /^(hvid|white|weiss|weiß)\b/i,
  grey: /^(grå|gra|grey|gray|grau)$/i,
};
function oldSystemGroup(system: string | null) {
  const s = (system ?? "").toUpperCase();
  if (s.includes("DANLINE")) return "danline";
  if (isSvSystem(s)) return "sv";
  if (s.includes("SOFTLINE") || s.includes("INDUSTRI")) return "softline-industri";
  return "andet";
}

const clone = (c: BatchRulesConfig): BatchRulesConfig => JSON.parse(JSON.stringify(c));

describe("the default rules", () => {
  it("are today's rules", () => {
    const rules = toBatchRules(DEFAULT_BATCH_RULES_CONFIG);
    expect(rules).toEqual(BATCH_RULES);
    expect(rules).toMatchObject({
      maxUnits: 12,
      foilMixBelow: 3,
      colourMixBelow: 4,
      smallBatchBelow: 6,
      doorsPerDay: 17,
      weldsPerDay: 90,
      days: 5,
      sequence: ["Døre", "Danline", "Vinduer", "SV & SJV"],
    });
    expect(rules.bigCustomers).toEqual(OLD.bigCustomers);
    expect(rules.colours.grey).toEqual(OLD.grey);
    expect(parseBatchRulesConfig(DEFAULT_BATCH_RULES_CONFIG)).toEqual({ ok: true, config: DEFAULT_BATCH_RULES_CONFIG });
  });

  it("read systems, colours and customers as before", () => {
    const systems = [
      "DANLINE", "70 mm DANLINE", "70 mm danline", "70 mm SV & SJV", "70 mm SV & SJ", "70 mm SV", "Staldvindue", "SJ",
      "SOFTLINE", "70 mm softline", "70 mm Industri", "Profil 82 AD", "SVEJS", "Danline SV", "", "SJVX",
    ];
    for (const s of [...systems, null]) expect(systemGroup(s), String(s)).toBe(oldSystemGroup(s));
    // "Weiß" left out: the old \b never matched after ß (fixed, below).
    const colours = ["Hvid", "hvid ", "White", "Weisse", "Hvid-grå", "Hvid fin struktur", "Grå", "grau", "Grey", "Gray", "Grå/hvid", "Lightgrau/hvid", "Sort fin struktur", "FAnthrazitgrå/h", "Hvidgrå", ""];
    for (const c of colours) {
      const kind = colourClass(c).kind;
      const label = c.trim();
      if (!label || label.includes("/")) continue;
      expect(kind === "hvid", c).toBe(OLD.white.test(label));
      expect(kind === "grå", c).toBe(OLD.grey.test(label));
    }
    for (const c of ["Link Betong AS", "Bygma Baslev", "Bygma Vejle A/S", "JS-Service ApS", "Jens"]) {
      expect(bigCustomer(c)).toBe(OLD.bigCustomers.find((b) => b.pattern.test(c))?.name ?? null);
    }
  });

  it("read a white word ending in å, æ, ø or ß as a word", () => {
    expect(colourClass("Weiß").kind).toBe("hvid");
    expect(colourClass("Weiß matt").kind).toBe("hvid");
    expect(colourClass("Weißgrau").kind).toBe("folie2");
    expect(colourClass("Lightgrau/Weiß")).toMatchObject({ kind: "folie1", base: "lightgrau" });
    const config = clone(DEFAULT_BATCH_RULES_CONFIG);
    config.colours.white.push("perlegrå", "crème");
    const rules = toBatchRules(config);
    expect(colourClass("Perlegrå", rules).kind).toBe("hvid");
    expect(colourClass("Perlegrå fin struktur", rules).kind).toBe("hvid");
    expect(colourClass("Perlegråsort", rules).kind).toBe("folie2");
    expect(colourClass("Crème", rules).kind).toBe("hvid");
    expect(colourClass("Grå").kind).toBe("grå");
    expect(colourClass("Hvidgrå").kind).toBe("folie2");
  });

  it("say the week's days as the rules have them", () => {
    const days = (n: number) => batchAssumptions(toBatchRules({ ...DEFAULT_BATCH_RULES_CONFIG, days: n })).join("\n");
    expect(days(5)).toContain("jævnes ud over mandag til fredag.");
    expect(days(6)).toContain("jævnes ud over mandag til lørdag.");
    expect(days(1)).toContain("jævnes ud over mandag.");
  });

  it("has Danish metadata for every field", () => {
    const keys = [...BATCH_RULE_NUMBERS.map((d) => d.key), ...BATCH_RULE_LISTS.map((d) => d.key)];
    expect(keys.sort()).toEqual(
      [
        ...Object.keys(DEFAULT_BATCH_RULES_CONFIG).filter((k) => k !== "systems" && k !== "colours"),
        ...Object.keys(DEFAULT_BATCH_RULES_CONFIG.systems).map((k) => `systems.${k}`),
        ...Object.keys(DEFAULT_BATCH_RULES_CONFIG.colours).map((k) => `colours.${k}`),
      ].sort()
    );
    for (const d of BATCH_RULE_NUMBERS) {
      const value = DEFAULT_BATCH_RULES_CONFIG[d.key];
      expect(value).toBeGreaterThanOrEqual(d.min);
      expect(value).toBeLessThanOrEqual(d.max);
    }
  });
});

describe("validation", () => {
  const bad = (patch: Record<string, unknown>) => {
    const result = parseBatchRulesConfig(applyBatchRulesPatch(DEFAULT_BATCH_RULES_CONFIG, patch));
    if (result.ok) throw new Error(`accepted ${JSON.stringify(patch)}`);
    return result.errors;
  };

  it("rejects numbers out of bounds or not whole", () => {
    expect(bad({ maxUnits: 0 }).maxUnits).toBe("Enheder pr. batch skal være mindst 1.");
    expect(bad({ maxUnits: 12.5 }).maxUnits).toBe("Enheder pr. batch skal være et helt tal.");
    expect(bad({ days: 8 }).days).toBe("Dage i ugen må højst være 7.");
    expect(bad({ weldsPerDay: "90" }).weldsPerDay).toBeDefined();
    expect(bad({ foilMixBelow: -1 }).foilMixBelow).toBeDefined();
  });

  it("takes only a reordering of the fixed categories", () => {
    expect(bad({ sequence: ["Døre", "Døre", "Vinduer", "SV & SJV"] }).sequence).toMatch(/hver kategori én gang/);
    expect(bad({ sequence: ["Døre", "Danline", "Vinduer"] }).sequence).toMatch(/hver kategori én gang/);
    expect(bad({ sequence: ["Døre", "Danline", "Vinduer", "SV & SJV", "Skydedøre"] })["sequence.4"]).toBeDefined();
    expect(bad({ sequence: ["Døre", "Danline", "Vinduer", "Skydedøre"] })["sequence.3"]).toBeDefined();
    const ok = parseBatchRulesConfig(applyBatchRulesPatch(DEFAULT_BATCH_RULES_CONFIG, { sequence: ["Vinduer", "Døre", "SV & SJV", "Danline"] }));
    expect(ok.ok).toBe(true);
  });

  it("rejects patterns that do not compile, empty lists and twin customers", () => {
    expect(bad({ bigCustomers: [{ name: "X", match: "(" }] })["bigCustomers.0.match"]).toBe(
      "Mønsteret er ikke et gyldigt regulært udtryk."
    );
    expect(bad({ bigCustomers: [{ name: "", match: "x" }] })["bigCustomers.0.name"]).toBeDefined();
    expect(bad({ bigCustomers: [{ name: "A", match: "a" }, { name: "a", match: "b" }] }).bigCustomers).toBe("To storkunder har samme navn.");
    expect(bad({ systems: { sv: ["[SV"] } })["systems.sv.0"]).toBeDefined();
    expect(bad({ systems: { danline: [] } })["systems.danline"]).toBe("Der skal være mindst ét mønster.");
    expect(bad({ colours: { white: [] } })["colours.white"]).toBe("Der skal være mindst ét ord.");
    expect(bad({ colours: { grey: ["grå/hvid"] } })["colours.grey.0"]).toBeDefined();
    expect(parseBatchRulesConfig({}).ok).toBe(false);
    expect(parseBatchRulesConfig(null).ok).toBe(false);
  });

  it("passes today's patterns and safe ones", () => {
    const all = [
      ...DEFAULT_BATCH_RULES_CONFIG.bigCustomers.map((b) => b.match),
      ...Object.values(DEFAULT_BATCH_RULES_CONFIG.systems).flat(),
    ];
    for (const p of all) expect(patternRisk(p), p).toBeNull();
    for (const p of ["(?:foo|bar)+", "(a|b)*c", "\\bnyt\\s*byg\\b", "[(+]+x", "a{2,5}", "(?<navn>abc)", "^\\d+ mm$", "x\\(y\\)+"]) {
      expect(patternRisk(p), p).toBeNull();
    }
  });

  it("rejects patterns that can take very long, each with a Danish reason", () => {
    const nested = "Mønsteret må ikke gentage en gruppe, der selv gentager noget, fx (a+)+. Det kan gøre Ugeplanen meget langsom.";
    for (const p of ["^(.+)+xyz", "(a*)*", "(a+){2,}", "((ab)+)+", "(?:x?y)+", "(a|b+)*", "((a)?)+"]) {
      expect(patternRisk(p), p).toBe(nested);
    }
    for (const p of ["(a|ab)+", "(a|a)*", "(.|x)+", "(\\w|_)+", "(a|)+", "(Ab|ab)+"]) {
      expect(patternRisk(p), p).toMatch(/^Mønsteret må ikke gentage en gruppe med alternativer/);
    }
    for (const p of ["(a)\\1", "(?<x>a)\\k<x>"]) expect(patternRisk(p), p).toMatch(/henvise tilbage/);
    for (const p of ["a(?=b)", "a(?!b)", "(?<=a)b", "(?<!a)b"]) expect(patternRisk(p), p).toMatch(/se frem eller tilbage/);
    expect(patternRisk(".*.*.*x")).toMatch(/højst have 2 gentagelser/);
    expect(patternRisk("a?b?c?d?")).toBeNull();

    const errors = bad({ bigCustomers: [{ name: "X", match: "^(.+)+xyz" }], systems: { sv: ["\\bSV\\b", "(a|ab)+"] } });
    expect(errors["bigCustomers.0.match"]).toBe(nested);
    expect(errors["systems.sv.1"]).toMatch(/alternativer/);
  });

  it("accepted patterns stay fast on the longest text they are tried on", () => {
    const worst = toBatchRules({
      ...DEFAULT_BATCH_RULES_CONFIG,
      bigCustomers: [{ name: "X", match: ".*.*x" }],
      systems: { ...DEFAULT_BATCH_RULES_CONFIG.systems, danline: ["\\s*\\s*x"] },
    });
    const long = "a".repeat(10_000);
    const spaces = " ".repeat(10_000);
    const start = performance.now();
    expect(bigCustomer(long, worst)).toBeNull();
    expect(systemGroup(spaces, worst)).toBe("andet");
    expect(performance.now() - start).toBeLessThan(500);
    expect(MATCH_TEXT_LIMIT).toBe(200);
  });

  it("reads colour words as words, not patterns", () => {
    const config = clone(DEFAULT_BATCH_RULES_CONFIG);
    config.colours.grey.push("anthrazit (ral 7016)");
    const rules = toBatchRules(config);
    expect(colourClass("Anthrazit (RAL 7016)", rules).kind).toBe("grå");
    expect(colourClass("Anthrazit", rules).kind).toBe("folie2");
  });
});

describe("the rules steer the proposal", () => {
  const line = (units: number, extra: Partial<PlanLine> = {}): PlanLine => ({
    system: "SOFTLINE",
    colour: "Hvid",
    door: false,
    units,
    welds: units * 2,
    ...extra,
  });
  const order = (orderNo: number, customer: string, lines: PlanLine[]): WeekPlanOrder =>
    ({ orderNo, customer, lines, types: [], elements: 0, hours: null }) as unknown as WeekPlanOrder;

  it("by the numbers, the customers, the systems and the sequence", () => {
    const orders = [order(1, "A", [line(5)]), order(2, "B", [line(5)])];
    expect(proposeBatches(orders).batches).toHaveLength(1);
    const small = toBatchRules({ ...DEFAULT_BATCH_RULES_CONFIG, maxUnits: 8 });
    expect(proposeBatches(orders, small).batches).toHaveLength(2);

    const withNew = toBatchRules({ ...DEFAULT_BATCH_RULES_CONFIG, bigCustomers: [{ name: "Nyt Byg", match: "\\bnyt\\s*byg\\b" }] });
    expect(bigCustomer("Nyt Byg ApS", withNew)).toBe("Nyt Byg");
    expect(bigCustomer("Link Betong AS", withNew)).toBeNull();

    const plast = clone(DEFAULT_BATCH_RULES_CONFIG);
    plast.systems.softlineIndustri.push("PLAST");
    expect(systemGroup("Plast 70", toBatchRules(plast))).toBe("softline-industri");
    expect(systemGroup("Plast 70")).toBe("andet");

    const mixed = [order(1, "A", [line(4, { door: true })]), order(2, "B", [line(4, { system: "DANLINE" })])];
    expect(proposeBatches(mixed).batches.map((b) => b.category)).toEqual(["Døre", "Danline"]);
    const danlineFirst = toBatchRules({ ...DEFAULT_BATCH_RULES_CONFIG, sequence: ["Danline", "Døre", "Vinduer", "SV & SJV"] });
    expect(proposeBatches(mixed, danlineFirst).batches.map((b) => b.category)).toEqual(["Danline", "Døre"]);
    expect(batchAssumptions(danlineFirst).join("\n")).toContain("Danline, Døre, Vinduer, SV & SJV");
  });
});

describe("diffBatchRules", () => {
  it("says each change in Danish", () => {
    const next = clone(DEFAULT_BATCH_RULES_CONFIG);
    next.maxUnits = 14;
    next.bigCustomers = [
      { name: "JS Service", match: "\\bjs\\s*service\\b" },
      { name: "Link Betong", match: "\\blink[\\s-]*betong\\b" },
      { name: "Nyt Byg", match: "nyt byg" },
    ];
    next.sequence = ["Vinduer", "Døre", "Danline", "SV & SJV"];
    next.systems.sv = ["\\bSV\\b", "stald"];
    next.colours.grey.push("antracit");
    expect(diffBatchRules(DEFAULT_BATCH_RULES_CONFIG, next).map((c) => c.text)).toEqual([
      "Enheder pr. batch: 12 til 14 enheder.",
      'Storkunde JS Service: mønster "\\bjs[\\s.-]*service\\b" til "\\bjs\\s*service\\b".',
      'Storkunde tilføjet: Nyt Byg (mønster "nyt byg").',
      "Storkunde fjernet: Bygma Balslev.",
      "Rækkefølge: Døre, Danline, Vinduer, SV & SJV til Vinduer, Døre, Danline, SV & SJV.",
      'SV & SJV-system: fjernet "\\bSJV?\\b".',
      'Grå farver: tilføjet "antracit".',
    ]);
    expect(diffBatchRules(DEFAULT_BATCH_RULES_CONFIG, clone(DEFAULT_BATCH_RULES_CONFIG))).toEqual([]);
  });
});

describe("config.batch_rule_versions", () => {
  const admin = testClaims("admin", "u-admin");
  const planner = testClaims("planner", "u-planner");
  const ledelse = testClaims("ledelse", "u-ledelse");
  const viewer = testClaims("viewer", "u-viewer");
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

  const auditRows = () =>
    testDb.withService((db) =>
      db.query<{ opti_user_id: string | null; action: string; subject: string; detail: Record<string, unknown> }>(
        "select opti_user_id, action, subject, detail from app.audit_log order by id"
      )
    );
  async function denied(claims: Claims, fn: Parameters<TestDb["withUser"]>[1]) {
    try {
      await testDb.withUser(claims, fn);
    } catch (error) {
      return (error as { code?: string }).code;
    }
    return "written";
  }

  it("is seeded with the defaults, read by every role", async () => {
    for (const claims of [admin, ledelse, planner, viewer]) {
      const loaded = await testDb.withUser(claims, loadBatchRules);
      expect(loaded.source, claims.role).toBe("stored");
      expect(loaded.config).toEqual(DEFAULT_BATCH_RULES_CONFIG);
      expect(loaded.rules).toEqual(BATCH_RULES);
      expect(loaded.version?.createdBy).toBeNull();
    }
  });

  it("falls back to the defaults with no row", async () => {
    await testDb.withService((db) => db.query("delete from config.batch_rule_versions"));
    const loaded = await testDb.withUser(viewer, loadBatchRules);
    expect(loaded).toMatchObject({ source: "default", versionId: null, config: DEFAULT_BATCH_RULES_CONFIG });
  });

  it("a planner saves a new version, audited; nothing is written when nothing changes", async () => {
    const before = await testDb.withUser(planner, loadBatchRules);
    const saved = await testDb.withUser(planner, (db) =>
      saveBatchRules(db, { maxUnits: 10, colours: { grey: ["grå", "grau"] } }, "Prøver 10", { userName: "Bente" })
    );
    expect(saved.changed).toBe(true);
    expect(saved.before).toEqual(DEFAULT_BATCH_RULES_CONFIG);
    expect(saved.after.maxUnits).toBe(10);
    expect(saved.after.colours.white).toEqual(DEFAULT_BATCH_RULES_CONFIG.colours.white);
    expect(saved.versionId).not.toBe(before.versionId);

    const now = await testDb.withUser(viewer, loadBatchRules);
    expect(now.versionId).toBe(saved.versionId);
    expect(now.rules.maxUnits).toBe(10);
    const history = await testDb.withUser(viewer, (db) => listBatchRuleVersions(db, 10));
    expect(history.map((v) => [v.createdBy, v.createdByName, v.note])).toEqual([
      ["u-planner", "Bente", "Prøver 10"],
      [null, null, "Standardregler (Bentes regler for batch)"],
    ]);

    const log = await auditRows();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ opti_user_id: "u-planner", action: "batchrules.update", subject: saved.versionId });
    expect(log[0].detail).toMatchObject({
      before: { maxUnits: 12 },
      after: { maxUnits: 10 },
      note: "Prøver 10",
      changes: ["Enheder pr. batch: 12 til 10 enheder.", 'Grå farver: fjernet "gra", "grey", "gray".'],
    });

    const again = await testDb.withUser(planner, (db) => saveBatchRules(db, { maxUnits: 10 }));
    expect(again).toMatchObject({ changed: false, versionId: saved.versionId, changes: [] });
    expect(await auditRows()).toHaveLength(1);
  });

  it("refuses invalid rules and writes nothing", async () => {
    await expect(testDb.withUser(admin, (db) => saveBatchRules(db, { maxUnits: 0 }))).rejects.toBeInstanceOf(BatchRulesInvalidError);
    await expect(
      testDb.withUser(admin, (db) => saveBatchRules(db, { bigCustomers: [{ name: "X", match: "(" }] }))
    ).rejects.toMatchObject({ errors: { "bigCustomers.0.match": "Mønsteret er ikke et gyldigt regulært udtryk." } });
    expect(await testDb.withUser(admin, (db) => listBatchRuleVersions(db))).toHaveLength(1);
    expect(await auditRows()).toEqual([]);
  });

  it("only admin and planner write, only as themselves, and nobody updates or deletes", async () => {
    expect(await denied(viewer, (db) => saveBatchRules(db, { maxUnits: 10 }))).toBe("42501");
    expect(await denied(ledelse, (db) => saveBatchRules(db, { maxUnits: 10 }))).toBe("42501");
    expect(await testDb.withUser(admin, (db) => saveBatchRules(db, { maxUnits: 11 }))).toMatchObject({ changed: true });
    expect(
      await denied(planner, (db) =>
        db.query("insert into config.batch_rule_versions (rules, created_by) values ('{}'::jsonb, 'u-admin')")
      )
    ).toBe("42501");
    expect(
      await denied(planner, (db) => db.query("insert into config.batch_rule_versions (rules, created_by) values ('{}'::jsonb, null)"))
    ).toBe("42501");
    for (const claims of [admin, planner]) {
      expect(await denied(claims, (db) => db.query("update config.batch_rule_versions set note = 'x'"))).toBe("42501");
      expect(await denied(claims, (db) => db.query("delete from config.batch_rule_versions"))).toBe("42501");
    }
    expect(await testDb.withUser(admin, (db) => listBatchRuleVersions(db))).toHaveLength(2);
  });

  it("reverts to an older version as a new version, audited", async () => {
    const seeded = (await testDb.withUser(planner, loadBatchRules)).versionId!;
    await testDb.withUser(planner, (db) => saveBatchRules(db, { doorsPerDay: 20 }));
    await testDb.withUser(planner, (db) => saveBatchRules(db, { weldsPerDay: 100 }));

    const reverted = await testDb.withUser(admin, (db) => revertBatchRules(db, seeded));
    expect(reverted.changed).toBe(true);
    expect(reverted.after).toEqual(DEFAULT_BATCH_RULES_CONFIG);
    expect(reverted.changes.map((c) => c.text)).toEqual([
      "Døre pr. dag: 20 til 17 døre.",
      "Svejsninger pr. dag: 100 til 90 svejsninger.",
    ]);
    const history = await testDb.withUser(viewer, (db) => listBatchRuleVersions(db));
    expect(history).toHaveLength(4);
    expect(history[0]).toMatchObject({ id: reverted.versionId, note: `Tilbage til version ${seeded}`, createdBy: "u-admin" });
    expect((await testDb.withUser(viewer, loadBatchRules)).config).toEqual(DEFAULT_BATCH_RULES_CONFIG);
    const log = await auditRows();
    expect(log.at(-1)).toMatchObject({ action: "batchrules.revert", subject: reverted.versionId, detail: { from: seeded } });

    await expect(testDb.withUser(admin, (db) => revertBatchRules(db, "999"))).rejects.toBeInstanceOf(BatchRuleVersionNotFoundError);
    expect(await denied(viewer, (db) => revertBatchRules(db, history[1].id))).toBe("42501");
  });

  it("reads a stored row with an unsafe pattern as the defaults", async () => {
    const unsafe = clone(DEFAULT_BATCH_RULES_CONFIG);
    unsafe.bigCustomers[0].match = "^(.+)+xyz";
    await testDb.withService((db) =>
      db.query("insert into config.batch_rule_versions (rules, created_by) values ($1::jsonb, 'u-admin')", [JSON.stringify(unsafe)])
    );
    const loaded = await testDb.withUser(viewer, loadBatchRules);
    expect(loaded).toMatchObject({ source: "invalid", config: DEFAULT_BATCH_RULES_CONFIG });
    expect(loaded.rules.bigCustomers[0].pattern.source).toBe(DEFAULT_BATCH_RULES_CONFIG.bigCustomers[0].match);
  });

  it("takes the advisory lock before it reads, and refuses a stale base after it", async () => {
    const seeded = (await testDb.withUser(planner, loadBatchRules)).versionId;
    const logged = (db: Db, log: string[]): Db =>
      ({ ...db, query: (sql: string, params?: unknown[]) => (log.push(sql.trim()), db.query(sql, params)) }) as Db;

    const log: string[] = [];
    await testDb.withUser(planner, (db) => saveBatchRules(logged(db, log), { maxUnits: 11 }, null, { expectedVersionId: seeded }));
    expect(log[0]).toMatch(/^select pg_advisory_xact_lock\(/);
    expect(log.findIndex((q) => q.startsWith("insert"))).toBeGreaterThan(0);

    const revertLog: string[] = [];
    await testDb.withUser(planner, (db) => revertBatchRules(logged(db, revertLog), seeded!));
    expect(revertLog[0]).toMatch(/^select pg_advisory_xact_lock\(/);

    await expect(
      testDb.withUser(planner, (db) => saveBatchRules(db, { maxUnits: 9 }, null, { expectedVersionId: seeded }))
    ).rejects.toBeInstanceOf(BatchRulesStaleError);
    expect((await testDb.withUser(planner, loadBatchRules)).config.maxUnits).toBe(12);
  });

  it("records what a revert went back to, and undo walks back past it", async () => {
    const seeded = (await testDb.withUser(planner, loadBatchRules)).versionId!;
    const a = (await testDb.withUser(planner, (db) => saveBatchRules(db, { doorsPerDay: 20 }))).versionId!;
    await testDb.withUser(planner, (db) => saveBatchRules(db, { doorsPerDay: 21 }));
    expect(await testDb.withUser(planner, undoTarget)).toBe(a);
    const r = await testDb.withUser(planner, (db) => revertBatchRules(db, a));
    const [newest] = await testDb.withUser(viewer, (db) => listBatchRuleVersions(db, 1));
    expect(newest).toMatchObject({ id: r.versionId, revertedTo: a });
    expect(await testDb.withUser(planner, undoTarget)).toBe(seeded);
  });

  it("reads a stored row that no longer validates as the defaults", async () => {
    await testDb.withService((db) =>
      db.query("insert into config.batch_rule_versions (rules, created_by) values ('{\"maxUnits\": 0}'::jsonb, 'u-admin')")
    );
    const loaded = await testDb.withUser(viewer, loadBatchRules);
    expect(loaded.source).toBe("invalid");
    expect(loaded.config).toEqual(DEFAULT_BATCH_RULES_CONFIG);
  });
});
