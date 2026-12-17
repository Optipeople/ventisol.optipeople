// The Ugeplan batch proposal in the chat: its rules (read, change, undo),
// a week's proposal, and why an order landed where it did. The rules are the
// stored, versioned ones (lib/weekplan/rules-store.ts); the algorithm stays in
// code (lib/weekplan/batches.ts), so only numbers and lists can change here.
//
// Read tools: reports.view (as the Ugeplan page). Write tools: batchrules.edit
// (admin, planner); they save at once, every save is a version with an audit
// row, and undo_batch_rules goes back. Everything runs as the user (withUser),
// so row level security decides; its "no" (42501) comes back as a Danish
// result, never as an exception.

import { z } from "zod";
import { withUser, type Db } from "@/lib/db";
import { can } from "@/lib/portal/roles";
import { dayKey, formatDateTime } from "@/lib/time";
import {
  batchAssumptions,
  bigCustomer,
  colourClass,
  DAY_NAMES,
  dayLabel,
  lineGroup,
  orderLines,
  proposalBasis,
  weekPlanProposal,
  type BatchProposal,
  type ProposedBatch,
} from "@/lib/weekplan/batches";
import { weekPlanFor } from "@/lib/weekplan/portal";
import {
  BATCH_RULE_LISTS,
  BATCH_RULE_NUMBERS,
  batchRuleLabel,
  BatchRulesInvalidError,
  BatchRuleVersionNotFoundError,
  listBatchRuleVersions,
  loadBatchRules,
  revertBatchRules,
  saveBatchRules,
  toBatchRules,
  undoBatchRuleChange,
  versionChanges,
  type BatchRuleChange,
  type BatchRules,
  type BatchRulesConfig,
  type BatchRulesPatch,
  type BatchRuleVersion,
} from "@/lib/weekplan/rules-store";
import type { WeekPlan } from "@/lib/weekplan/types";
import { defaultPlanWeek, weekOfDay, weekParam, weeksIn, type PlanWeek } from "@/lib/weekplan/week";
import { compact } from "./compact";
import type { ChatTool, ToolContext, ToolResult, ToolView } from "./types";

/** The settings page of the rules (built beside this). */
export const BATCH_RULES_HREF = "/indstillinger/batchregler";

/** Where a week's plan is in the portal. */
export const ugeplanHref = (w: PlanWeek) => `/ugeplan?uge=${weekParam(w)}`;

/** Where a week's orders come from. The page's: the production lists, no 3E file. */
export type WeekPlanSource = (db: Db, year: number, week: number) => Promise<WeekPlan>;
const defaultSource: WeekPlanSource = (db, year, week) => weekPlanFor(db, year, week);

const FORBIDDEN = "Kun planlæggere og administratorer kan ændre batchreglerne.";
const PG_INSUFFICIENT_PRIVILEGE = "42501";

const fail = (error: string, message: string, extra: Record<string, unknown> = {}): ToolResult => ({
  data: { error, message, ...extra },
  views: [{ kind: "note", text: message }],
});

const forbidden = () => fail("forbidden", FORBIDDEN);

// --- week ---

const weekFields = {
  year: z.number().int().min(2020).max(2100).optional().describe("ISO-år. Udelad for indeværende år."),
  week: z
    .number()
    .int()
    .min(1)
    .max(53)
    .optional()
    .describe("ISO-ugenummer (leveringsuge). Står brugeren på /ugeplan?uge=2026-51, så er det uge 51 i 2026. Udelad for næste uge."),
};

/** The week asked for: next week when none is given, the current ISO year when only the week is. */
function resolveWeek(now: number, input: { year?: number; week?: number }): PlanWeek | string {
  if (input.week == null) return input.year == null ? defaultPlanWeek(now) : `Angiv ugen i ${input.year}.`;
  const year = input.year ?? weekOfDay(dayKey(now)).year;
  if (input.week > weeksIn(year)) return `${year} har kun ${weeksIn(year)} uger.`;
  return { year, week: input.week };
}

// --- summaries ---

interface DaySummary {
  day: string;
  batches: number;
  units: number;
  doors: number;
  welds: number;
}

interface ProposalSummary {
  batches: number;
  /** Batches that did not fit in the week. */
  overflow: number;
  days: DaySummary[];
}

function summarize(p: BatchProposal): ProposalSummary {
  return {
    batches: p.batches.length,
    overflow: p.overflow.length,
    days: p.days.map((d) => ({
      day: DAY_NAMES[d.day] ?? `Dag ${d.day + 1}`,
      batches: d.batches.length,
      units: d.units,
      doors: d.doors,
      welds: d.welds,
    })),
  };
}

const n = (v: number) => new Intl.NumberFormat("da-DK").format(v);

function batchRow(b: ProposedBatch, monday: string | null) {
  return {
    no: b.no,
    day: dayLabel(b.day, monday),
    category: b.category,
    system: b.system,
    colour: b.colour,
    foil: b.foil,
    orders: b.orders.map((o) => o.orderNo),
    customers: b.customers,
    big: b.big,
    units: b.units,
    doors: b.doors,
    windows: b.windows,
    welds: b.welds,
  };
}

// --- batch_rules ---

/** Who saved a version, as the settings page says it; never a raw user id. */
function savedBy(v: BatchRuleVersion, self: string): string {
  if (v.createdBy === null) return "Standardreglerne";
  if (v.createdByName) return v.createdByName;
  return v.createdBy === self ? "Dig" : "Ukendt bruger";
}

function versionInfo(v: BatchRuleVersion | null, self: string) {
  if (!v) return null;
  return {
    id: v.id,
    savedAt: formatDateTime(v.createdAt.getTime()),
    savedBy: savedBy(v, self),
    note: v.note,
  };
}

const listValue = (config: BatchRulesConfig, key: (typeof BATCH_RULE_LISTS)[number]["key"]): string[] => {
  switch (key) {
    case "bigCustomers":
      return config.bigCustomers.map((c) => `${c.name} (mønster "${c.match}")`);
    case "sequence":
      return [...config.sequence];
    case "systems.danline":
      return config.systems.danline;
    case "systems.sv":
      return config.systems.sv;
    case "systems.softlineIndustri":
      return config.systems.softlineIndustri;
    case "colours.white":
      return config.colours.white;
    case "colours.grey":
      return config.colours.grey;
  }
};

export async function batchRules(ctx: ToolContext): Promise<ToolResult> {
  const loaded = await withUser(ctx.claims, loadBatchRules);
  const { config } = loaded;
  const data = {
    version: versionInfo(loaded.version, ctx.claims.optiUserId),
    source: loaded.source,
    canEdit: can(ctx.claims.role, "batchrules.edit"),
    numbers: BATCH_RULE_NUMBERS.map((d) => ({
      key: d.key,
      label: d.label,
      value: config[d.key],
      unit: d.unit,
      min: d.min,
      max: d.max,
      help: d.help,
    })),
    lists: BATCH_RULE_LISTS.map((d) => ({ key: d.key, label: d.label, help: d.help })),
    // The raw lists, in the shape update_batch_rules takes.
    config: {
      bigCustomers: config.bigCustomers,
      sequence: config.sequence,
      systems: config.systems,
      colours: config.colours,
    },
  };
  const v = data.version;
  const views: ToolView[] = [
    {
      kind: "table",
      title: v ? `Batchregler, version ${v.id} (${v.savedAt}, ${v.savedBy})` : "Batchregler (standard)",
      columns: [
        { key: "rule", label: "Regel" },
        { key: "value", label: "Værdi" },
      ],
      rows: [
        ...BATCH_RULE_NUMBERS.map((d) => ({ rule: d.label, value: `${config[d.key]} ${d.unit}` })),
        ...BATCH_RULE_LISTS.map((d) => ({ rule: d.label, value: listValue(config, d.key).join(", ") })),
      ],
    },
  ];
  if (loaded.source === "invalid") {
    views.unshift({ kind: "note", text: "De gemte regler kan ikke læses. Standardreglerne gælder." });
  }
  return { data, views, href: BATCH_RULES_HREF };
}

// --- batch_rule_history ---

export const historySchema = z.object({
  limit: z.number().int().min(1).max(30).optional().describe("Antal versioner, nyeste først. Udelad for 10."),
});

export async function batchRuleHistory(ctx: ToolContext, input: z.output<typeof historySchema>): Promise<ToolResult> {
  const limit = input.limit ?? 10;
  const versions = await withUser(ctx.claims, (db) => listBatchRuleVersions(db, limit + 1));
  const rows = versions.slice(0, limit).map((v, i) => {
    const previous = versions[i + 1];
    return {
      ...versionInfo(v, ctx.claims.optiUserId)!,
      current: i === 0,
      readable: v.valid,
      changes: v.valid && !previous ? ["Første version."] : versionChanges(v, previous),
    };
  });
  return {
    data: { versions: rows },
    views: [
      {
        kind: "table",
        title: "Ændringer af batchreglerne",
        columns: [
          { key: "id", label: "Version" },
          { key: "at", label: "Tid" },
          { key: "by", label: "Af" },
          { key: "changes", label: "Ændring" },
          { key: "note", label: "Note" },
        ],
        rows: rows.map((r) => ({
          id: r.current ? `${r.id} (gælder)` : r.id,
          at: r.savedAt,
          by: r.savedBy,
          changes: r.changes.join(" "),
          note: r.note ?? "",
        })),
      },
    ],
    href: BATCH_RULES_HREF,
  };
}

// --- week_batch_plan ---

export const weekSchema = z.object(weekFields);

const MAX_BATCH_ROWS = 60;

export async function weekBatchPlan(
  ctx: ToolContext,
  input: z.output<typeof weekSchema>,
  source: WeekPlanSource = defaultSource
): Promise<ToolResult> {
  const w = resolveWeek(ctx.now, input);
  if (typeof w === "string") return fail("invalid_input", w);
  const { plan, loaded } = await withUser(ctx.claims, async (db) => ({
    loaded: await loadBatchRules(db),
    plan: await source(db, w.year, w.week),
  }));
  const { proposal, monday } = weekPlanProposal(plan, loaded.rules);
  const summary = summarize(proposal);
  const data = {
    week: weekParam(w),
    basis: proposalBasis(plan),
    rulesVersion: loaded.versionId,
    orders: plan.orders.length,
    ...summary,
    overflowBatches: proposal.overflow.map((b) => b.no),
    batchList: proposal.batches.map((b) => batchRow(b, monday)),
    notes: proposal.notes,
    assumptions: batchAssumptions(loaded.rules),
  };
  const title = `Batchforslag uge ${w.week} ${w.year}`;
  const views: ToolView[] = [];
  if (plan.orders.length === 0) {
    views.push({ kind: "note", text: `Ingen produktionslister i uge ${w.week} ${w.year} endnu.` });
  } else {
    views.push(
      {
        kind: "kpis",
        title,
        items: [
          { label: "Ordrer", value: n(plan.orders.length) },
          { label: "Batches", value: n(summary.batches) },
          { label: "Uden plads i ugen", value: n(summary.overflow) },
          { label: "Svejsninger", value: n(summary.days.reduce((s, d) => s + d.welds, 0)) },
        ],
      },
      dayTable("Pr. dag", summary.days),
      {
        kind: "table",
        title: "Batches",
        columns: [
          { key: "no", label: "Nr.", align: "right" },
          { key: "day", label: "Dag" },
          { key: "category", label: "Kategori" },
          { key: "system", label: "System" },
          { key: "colour", label: "Farve" },
          { key: "orders", label: "Ordrer" },
          { key: "units", label: "Enh.", align: "right" },
          { key: "welds", label: "Svejs.", align: "right" },
        ],
        rows: proposal.batches.slice(0, 30).map((b) => ({
          no: String(b.no),
          day: b.day === null ? "Ikke plads" : (DAY_NAMES[b.day] ?? ""),
          category: b.category,
          system: b.system,
          colour: b.foil ? `${b.colour} (${b.foil})` : b.colour,
          orders: b.orders.map((o) => o.orderNo).join(", "),
          units: n(b.units),
          welds: n(b.welds),
        })),
        total: proposal.batches.length,
      }
    );
    for (const note of proposal.notes) views.push({ kind: "note", text: note });
  }
  return { data: compact(data, MAX_BATCH_ROWS), views, href: ugeplanHref(w) };
}

function dayTable(title: string, days: DaySummary[], before?: DaySummary[]): ToolView {
  if (before) {
    return {
      kind: "table",
      title,
      columns: [
        { key: "day", label: "Dag" },
        { key: "batches", label: "Batches før / efter", align: "right" },
        { key: "doors", label: "Døre før / efter", align: "right" },
        { key: "welds", label: "Svejs. før / efter", align: "right" },
      ],
      rows: days.map((d, i) => {
        const b = before[i];
        const pair = (x: number | undefined, y: number) => `${x == null ? "–" : n(x)} / ${n(y)}`;
        return { day: d.day, batches: pair(b?.batches, d.batches), doors: pair(b?.doors, d.doors), welds: pair(b?.welds, d.welds) };
      }),
    };
  }
  return {
    kind: "table",
    title,
    columns: [
      { key: "day", label: "Dag" },
      { key: "batches", label: "Batches", align: "right" },
      { key: "units", label: "Enheder", align: "right" },
      { key: "doors", label: "Døre", align: "right" },
      { key: "welds", label: "Svejsninger", align: "right" },
    ],
    rows: days.map((d) => ({ day: d.day, batches: n(d.batches), units: n(d.units), doors: n(d.doors), welds: n(d.welds) })),
  };
}

// --- explain_order_batch ---

export const explainSchema = z.object({
  ...weekFields,
  orderNo: z.number().int().optional().describe("Ordrenummeret."),
  customer: z.string().max(100).optional().describe("Kundenavn eller en del af det, når der ikke er et ordrenummer."),
});

export async function explainOrderBatch(
  ctx: ToolContext,
  input: z.output<typeof explainSchema>,
  source: WeekPlanSource = defaultSource
): Promise<ToolResult> {
  const w = resolveWeek(ctx.now, input);
  if (typeof w === "string") return fail("invalid_input", w);
  const customer = input.customer?.trim().toLocaleLowerCase("da");
  if (input.orderNo == null && !customer) return fail("invalid_input", "Angiv et ordrenummer eller en kunde.");
  const { plan, loaded } = await withUser(ctx.claims, async (db) => ({
    loaded: await loadBatchRules(db),
    plan: await source(db, w.year, w.week),
  }));
  const rules = loaded.rules;
  const orders = plan.orders.filter((o) =>
    input.orderNo != null ? o.orderNo === input.orderNo : o.customer.toLocaleLowerCase("da").includes(customer!)
  );
  if (orders.length === 0) {
    const who = input.orderNo != null ? `Ordre ${input.orderNo}` : `Kunden "${input.customer}"`;
    return {
      data: { week: weekParam(w), found: false, message: `${who} er ikke i ugeplanen for uge ${w.week} ${w.year}.` },
      views: [{ kind: "note", text: `${who} er ikke i ugeplanen for uge ${w.week} ${w.year}.` }],
      href: ugeplanHref(w),
    };
  }
  const { proposal, monday } = weekPlanProposal(plan, rules);
  const wanted = new Set(orders.map((o) => o.orderNo));
  const batches = proposal.batches.filter((b) => b.orders.some((o) => wanted.has(o.orderNo)));
  const data = {
    week: weekParam(w),
    found: true,
    rulesVersion: loaded.versionId,
    orders: orders.slice(0, 10).map((o) => ({
      orderNo: o.orderNo,
      customer: o.customer,
      bigCustomer: bigCustomer(o.customer, rules),
      elements: o.elements,
      // How the rules read the order's lines: system group (rules 1 and 2) and colour kind (rules 3 and 7).
      lines: orderLines(o).lines.map((l) => ({
        system: l.system,
        systemGroup: lineGroup(l, rules),
        colour: l.colour,
        colourKind: colourClass(l.colour, rules).kind,
        door: l.door,
        units: l.units,
      })),
    })),
    batches: batches.map((b) => ({ ...batchRow(b, monday), reasons: b.reasons })),
    assumptions: batchAssumptions(rules),
  };
  const views: ToolView[] = [
    {
      kind: "table",
      title: `${orders.length === 1 ? `Ordre ${orders[0].orderNo}` : `${orders.length} ordrer`} i batchforslaget, uge ${w.week}`,
      columns: [
        { key: "no", label: "Batch", align: "right" },
        { key: "day", label: "Dag" },
        { key: "system", label: "System" },
        { key: "colour", label: "Farve" },
        { key: "units", label: "Enh.", align: "right" },
        { key: "reasons", label: "Hvorfor" },
      ],
      rows: batches.map((b) => ({
        no: String(b.no),
        day: dayLabel(b.day, monday),
        system: b.system,
        colour: b.foil ? `${b.colour} (${b.foil})` : b.colour,
        units: n(b.units),
        reasons: b.reasons.join(" "),
      })),
    },
  ];
  return { data: compact(data), views, href: ugeplanHref(w) };
}

// --- update_batch_rules / undo_batch_rules ---

const patterns = z.array(z.string()).describe("Hele listen af mønstre (regulære udtryk, store og små bogstaver er ens).");
const words = z.array(z.string()).describe("Hele listen af ord.");

/** What the model may send: loose types, so the store's Danish validation speaks, not zod's. */
export const patchSchema = z.object({
  maxUnits: z.number().optional().describe("Enheder pr. batch (regel 4)."),
  foilMixBelow: z.number().optional().describe("Folie 1 og 2 sider sammen under så mange folie-enheder (regel 3). 0: aldrig."),
  colourMixBelow: z.number().optional().describe("Grå og hvid fra samme ordre sammen under så mange enheder (regel 7). 0: aldrig."),
  smallBatchBelow: z.number().optional().describe("Lille batch under så mange enheder lægges sammen (regel 6). 0: aldrig."),
  doorsPerDay: z.number().optional().describe("Døre pr. dag."),
  weldsPerDay: z.number().optional().describe("Svejsninger pr. dag."),
  days: z.number().optional().describe("Dage i ugen fra mandag (1 til 7)."),
  bigCustomers: z
    .array(z.object({ name: z.string(), match: z.string() }))
    .optional()
    .describe("HELE listen af storkunder (erstatter den gamle): navn og mønster (regulært udtryk på kundenavnet). Hent den nuværende med batch_rules og tilføj eller fjern."),
  sequence: z
    .array(z.string())
    .optional()
    .describe('Rækkefølgen af kategorierne, hver én gang: "Døre", "Danline", "Vinduer", "SV & SJV".'),
  systems: z
    .object({ danline: patterns.optional(), sv: patterns.optional(), softlineIndustri: patterns.optional() })
    .optional()
    .describe("Systemlister. Kun de lister der sendes ændres, og en sendt liste erstatter den gamle helt."),
  colours: z
    .object({ white: words.optional(), grey: words.optional() })
    .optional()
    .describe("Farveord: white (farven begynder med ordet), grey (farven er præcis ordet). En sendt liste erstatter den gamle helt."),
});

export const updateSchema = z.object({
  patch: patchSchema.describe("Kun de regler der skal ændres. Tal er hele tal."),
  note: z.string().max(500).optional().describe("Kort begrundelse, med brugerens egne ord."),
  ...weekFields,
});

export const undoSchema = z.object({
  versionId: z
    .string()
    .max(20)
    .optional()
    .describe(
      "Versionen der skal gælde igen (se batch_rule_history). Udelad for at fortryde den seneste ændring; kaldt igen uden versionId går den et skridt længere tilbage."
    ),
  note: z.string().max(500).optional().describe("Kort begrundelse."),
  ...weekFields,
});

/** The patch without the keys the model left out, so an absent field is never "undefined" in the store. */
function cleanPatch(patch: z.output<typeof patchSchema>): BatchRulesPatch {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if ((key === "systems" || key === "colours") && value && typeof value === "object") {
      const inner = Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
      if (Object.keys(inner).length > 0) out[key] = inner;
      continue;
    }
    out[key] = value;
  }
  return out as BatchRulesPatch;
}

/** "bigCustomers.1.match" as "Storkunder (nr. 2): ...". */
function fieldLabel(key: string): string {
  const parts = key.split(".");
  if (key === "form") return "Reglerne";
  const two = parts.slice(0, 2).join(".");
  if (BATCH_RULE_LISTS.some((d) => d.key === two)) return batchRuleLabel(two);
  const label = batchRuleLabel(parts[0]);
  const index = parts.find((p) => /^\d+$/.test(p));
  return index != null ? `${label} (nr. ${Number(index) + 1})` : label;
}

function invalidResult(error: BatchRulesInvalidError): ToolResult {
  const errors = Object.entries(error.errors).map(([key, message]) => ({ field: key, label: fieldLabel(key), message }));
  return {
    data: { error: "invalid", message: "Reglerne blev ikke gemt. Intet er ændret.", errors },
    views: [{ kind: "note", text: `Ikke gemt: ${errors.map((e) => `${e.label}: ${e.message}`).join(" ")}` }],
  };
}

const isRefusal = (error: unknown) => (error as { code?: string } | null)?.code === PG_INSUFFICIENT_PRIVILEGE;

interface Effect {
  week: string;
  orders: number;
  before: ProposalSummary;
  after: ProposalSummary;
}

/** The proposal of week `w` under the rules before and after. Null when the week cannot be read. */
async function effectOn(
  ctx: ToolContext,
  w: PlanWeek,
  before: BatchRules,
  after: BatchRules,
  source: WeekPlanSource
): Promise<Effect | null> {
  try {
    const plan = await withUser(ctx.claims, (db) => source(db, w.year, w.week));
    return {
      week: weekParam(w),
      orders: plan.orders.length,
      before: summarize(weekPlanProposal(plan, before).proposal),
      after: summarize(weekPlanProposal(plan, after).proposal),
    };
  } catch (error) {
    console.error("batch rules: the effect on the week could not be computed:", error);
    return null;
  }
}

function changeViews(title: string, changes: BatchRuleChange[], effect: Effect | null, w: PlanWeek): ToolView[] {
  const views: ToolView[] = [
    {
      kind: "table",
      title,
      columns: [{ key: "change", label: "Ændring" }],
      rows: changes.map((c) => ({ change: c.text })),
    },
  ];
  if (!effect) {
    views.push({ kind: "note", text: `Virkningen på uge ${w.week} kunne ikke beregnes.` });
  } else if (effect.orders === 0) {
    views.push({ kind: "note", text: `Ingen produktionslister i uge ${w.week} ${w.year} endnu, så forslaget for den uge er tomt.` });
  } else {
    views.push(
      {
        kind: "kpis",
        title: `Virkning på uge ${w.week} ${w.year}`,
        items: [
          { label: "Batches", value: `${n(effect.before.batches)} → ${n(effect.after.batches)}` },
          { label: "Uden plads i ugen", value: `${n(effect.before.overflow)} → ${n(effect.after.overflow)}` },
        ],
      },
      dayTable("Pr. dag", effect.after.days, effect.before.days)
    );
  }
  return views;
}

async function userName(ctx: ToolContext): Promise<string | null> {
  try {
    return (await ctx.userName?.()) ?? null;
  } catch {
    return null;
  }
}

export async function updateBatchRules(
  ctx: ToolContext,
  input: z.output<typeof updateSchema>,
  source: WeekPlanSource = defaultSource
): Promise<ToolResult> {
  if (!can(ctx.claims.role, "batchrules.edit")) return forbidden();
  const w = resolveWeek(ctx.now, input);
  if (typeof w === "string") return fail("invalid_input", w);
  const patch = cleanPatch(input.patch ?? {});
  if (Object.keys(patch).length === 0) return fail("invalid_input", "Der er ingen ændring i forespørgslen. Intet er gemt.");

  const name = await userName(ctx);
  let saved;
  try {
    saved = await withUser(ctx.claims, (db) => saveBatchRules(db, patch, input.note ?? null, { userName: name }));
  } catch (error) {
    if (error instanceof BatchRulesInvalidError) return invalidResult(error);
    if (isRefusal(error)) return forbidden();
    throw error;
  }
  if (!saved.changed) {
    const message = "Reglerne er allerede sådan. Intet er gemt.";
    return { data: { changed: false, message, versionId: saved.versionId }, views: [{ kind: "note", text: message }], href: BATCH_RULES_HREF };
  }
  const effect = await effectOn(ctx, w, toBatchRules(saved.before), toBatchRules(saved.after), source);
  return {
    data: {
      changed: true,
      versionId: saved.versionId,
      changes: saved.changes.map((c) => c.text),
      effect,
      undo: "Kan fortrydes med undo_batch_rules.",
    },
    views: changeViews(`Batchregler gemt (version ${saved.versionId})`, saved.changes, effect, w),
    href: BATCH_RULES_HREF,
  };
}

export async function undoBatchRules(
  ctx: ToolContext,
  input: z.output<typeof undoSchema>,
  source: WeekPlanSource = defaultSource
): Promise<ToolResult> {
  if (!can(ctx.claims.role, "batchrules.edit")) return forbidden();
  const w = resolveWeek(ctx.now, input);
  if (typeof w === "string") return fail("invalid_input", w);
  const name = await userName(ctx);
  let result;
  try {
    result = await withUser(ctx.claims, async (db) => {
      const target = input.versionId?.trim();
      // No version: the store walks back past what earlier undos already undid.
      if (!target) return undoBatchRuleChange(db, input.note ?? null, { userName: name });
      return { target, saved: await revertBatchRules(db, target, input.note ?? null, { userName: name }) };
    });
  } catch (error) {
    if (error instanceof BatchRuleVersionNotFoundError) return fail("not_found", error.message);
    if (error instanceof BatchRulesInvalidError) return invalidResult(error);
    if (isRefusal(error)) return forbidden();
    throw error;
  }
  if (!result) return fail("nothing_to_undo", "Der er ingen tidligere version at gå tilbage til.");
  const { target, saved } = result;
  if (!saved.changed) {
    const message = `Reglerne er allerede som i version ${target}. Intet er gemt.`;
    return { data: { changed: false, message, versionId: saved.versionId }, views: [{ kind: "note", text: message }], href: BATCH_RULES_HREF };
  }
  const effect = await effectOn(ctx, w, toBatchRules(saved.before), toBatchRules(saved.after), source);
  return {
    data: { changed: true, revertedTo: target, versionId: saved.versionId, changes: saved.changes.map((c) => c.text), effect },
    views: changeViews(`Tilbage til version ${target} (ny version ${saved.versionId})`, saved.changes, effect, w),
    href: BATCH_RULES_HREF,
  };
}

// --- the tools ---

const WEEK_NOTE = "Ugen er leveringsugen; udelad year og week for næste uge.";

export const batchRulesTool: ChatTool<z.ZodObject<Record<string, never>>> = {
  name: "batch_rules",
  description:
    "Ugeplanens batchregler som de gælder nu: tallene (enheder pr. batch, foliegrænse, grå/hvid-grænse, lille batch, døre og svejsninger pr. dag, dage) med enhed og forklaring, og listerne (storkunder, rækkefølge, systemer, farveord), hvilken version der gælder, hvornår og af hvem den blev gemt. canEdit siger om brugeren må ændre dem. Logikken (pakning, deling, fordeling over dagene) ligger i koden og står i assumptions fra week_batch_plan.",
  inputSchema: z.object({}),
  run: (ctx) => batchRules(ctx),
};

export const batchRuleHistoryTool: ChatTool<typeof historySchema> = {
  name: "batch_rule_history",
  description:
    "De seneste versioner af batchreglerne, nyeste først: versions-id, tid, hvem, note og hvad der blev ændret i forhold til versionen før. Brug den til 'hvem ændrede', 'hvad var det før' og til at finde en version at gå tilbage til.",
  inputSchema: historySchema,
  run: batchRuleHistory,
};

export const weekBatchPlanTool: ChatTool<typeof weekSchema> = {
  name: "week_batch_plan",
  description: `Batchforslaget for en uge efter de gældende regler, som på siden Ugeplan: batches (nr., dag, kategori, system, farve, ordrer, kunder, enheder, døre, svejsninger), totaler pr. dag, batches uden plads i ugen (overflowBatches), noter og forudsætninger (assumptions: hvordan reglerne bruges). ${WEEK_NOTE}`,
  inputSchema: weekSchema,
  run: (ctx, input) => weekBatchPlan(ctx, input),
};

export const explainOrderBatchTool: ChatTool<typeof explainSchema> = {
  name: "explain_order_batch",
  description: `Hvorfor en ordre (eller en kundes ordrer) ligger i den batch den gør i en uges batchforslag: batchen eller batchene med begrundelser regel for regel (reasons), hvordan reglerne læser ordren (systemgruppe, farvetype, storkunde) og forudsætningerne. ${WEEK_NOTE}`,
  inputSchema: explainSchema,
  run: (ctx, input) => explainOrderBatch(ctx, input),
};

export const updateBatchRulesTool: ChatTool<typeof updateSchema> = {
  name: "update_batch_rules",
  description: `Ændrer batchreglerne og GEMMER MED DET SAMME som en ny version (logget, kan fortrydes med undo_batch_rules). Kun når brugeren tydeligt beder om en ændring. Send kun de regler der skal ændres; en liste erstatter den gamle helt, så hent den først med batch_rules. Giver ændringerne på dansk, den nye version og virkningen på ugen (batches, uden plads, døre og svejsninger pr. dag, før og efter). Ugyldige værdier giver fejl pr. felt, og intet gemmes. ${WEEK_NOTE}`,
  inputSchema: updateSchema,
  run: (ctx, input) => updateBatchRules(ctx, input),
};

export const undoBatchRulesTool: ChatTool<typeof undoSchema> = {
  name: "undo_batch_rules",
  description: `Fortryder en ændring af batchreglerne: gør en tidligere version gældende igen som en ny version (historikken bevares). Uden versionId: fortryder den seneste ændring, der ikke allerede er fortrudt, så gentagne kald går et skridt længere tilbage hver gang (A, B, C: første kald giver B, næste A). Med versionId: præcis den version. Giver ændringerne og virkningen på ugen. ${WEEK_NOTE}`,
  inputSchema: undoSchema,
  run: (ctx, input) => undoBatchRules(ctx, input),
};

/** The batch tools this role may use: the read tools with reports.view, the write tools with batchrules.edit. */
export function batchToolsFor(role: Parameters<typeof can>[0]): ChatTool[] {
  const read = can(role, "reports.view")
    ? [batchRulesTool, batchRuleHistoryTool, weekBatchPlanTool, explainOrderBatchTool]
    : [];
  const write = can(role, "batchrules.edit") ? [updateBatchRulesTool, undoBatchRulesTool] : [];
  return [...read, ...write] as ChatTool[];
}
