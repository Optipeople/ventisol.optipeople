// The editable rules of the batch proposal (lib/weekplan/batches.ts): the
// numbers and lists a planner may change, as JSON. Pure, no I/O: safe in
// client components. Stored, versioned, in config.batch_rule_versions
// (lib/weekplan/rules-store.ts). Docs: docs/ugeplan.md ("Batchforslag").
//
// What is editable: the numbers, the big customers, the order the fixed
// categories take turns in, and the word lists that read a system and a
// colour. The algorithm (packing, splitting, filling the days, the 50% door
// test, the "/" foil convention, the reason texts) stays in code.
//
// Matchers: a big customer's `match` and every entry of `systems` is a
// regular expression, always case-insensitive ("DANLINE" is "contains
// DANLINE", "\bSV\b" the word SV). Colour words are plain words: a colour is
// white when it starts with one of `colours.white`, grey when it is exactly
// one of `colours.grey`.

import { z } from "zod";

/** The categories of a batch. Fixed: only the order they take turns in is editable. */
export const BATCH_CATEGORIES = ["Døre", "Danline", "Vinduer", "SV & SJV"] as const;
export type BatchCategory = (typeof BATCH_CATEGORIES)[number];

/** The rules as the algorithm uses them: toBatchRules(config). */
export interface BatchRules {
  /** Rule 4: units (frames) per batch as a rule. */
  maxUnits: number;
  /** Rule 3: foil one side and foil two sides share a batch only below this many foil units. */
  foilMixBelow: number;
  /** Rule 7: grey and white of one order share a batch only when the smaller colour is below this. */
  colourMixBelow: number;
  /** Rule 6: batches this small are merged with another of their group when both fit in one. */
  smallBatchBelow: number;
  /** Week plan: about this many doors a day. */
  doorsPerDay: number;
  /** Week plan: a day is not filled past this many welds. */
  weldsPerDay: number;
  /** Working days of the week, from Monday. */
  days: number;
  /** Rule 8: the big customers, by name. */
  bigCustomers: ReadonlyArray<{ name: string; pattern: RegExp }>;
  /** Week plan: the categories alternate in this order. */
  sequence: ReadonlyArray<BatchCategory>;
  /** Rules 1 and 2: what a system name says; the first group that matches wins, in this order. */
  systems: {
    danline: ReadonlyArray<RegExp>;
    sv: ReadonlyArray<RegExp>;
    softlineIndustri: ReadonlyArray<RegExp>;
  };
  /** The standard colours: white (the colour starts with a word) and grey (the colour is a word). */
  colours: { white: RegExp; grey: RegExp };
}

/** The numbers, with their Danish label, help and bounds (whole numbers). */
export const BATCH_RULE_NUMBERS = [
  {
    key: "maxUnits",
    label: "Enheder pr. batch",
    unit: "enheder",
    help: "Højst så mange karme i en batch (regel 4). En ordre over det holdes samlet, men Danline og SV & SJV deles i næsten lige store dele (regel 5).",
    min: 1,
    max: 100,
  },
  {
    key: "foilMixBelow",
    label: "Folie 1 og 2 sider sammen under",
    unit: "folie-enheder",
    help: "Folie på én og på begge sider i samme farve deles kun om en batch, når der er under så mange folie-enheder i alt (regel 3). 0: aldrig.",
    min: 0,
    max: 100,
  },
  {
    key: "colourMixBelow",
    label: "Grå og hvid sammen under",
    unit: "enheder",
    help: "Grå og hvid fra samme ordre deles om en batch, når den mindste farve er under så mange enheder (regel 7). 0: aldrig.",
    min: 0,
    max: 100,
  },
  {
    key: "smallBatchBelow",
    label: "Lille batch under",
    unit: "enheder",
    help: "En batch under så mange enheder lægges sammen med en anden af samme system og farve, når de kan være i én (regel 6). 0: aldrig.",
    min: 0,
    max: 100,
  },
  {
    key: "doorsPerDay",
    label: "Døre pr. dag",
    unit: "døre",
    help: "En dag fyldes til ca. så mange døre. Gælder kun batchforslaget.",
    min: 1,
    max: 1000,
  },
  {
    key: "weldsPerDay",
    label: "Svejsninger pr. dag",
    unit: "svejsninger",
    help: "En dag fyldes ikke ud over så mange svejsninger. Gælder kun batchforslaget, ikke KMW-kapaciteten på Kapacitet.",
    min: 1,
    max: 10000,
  },
  {
    key: "days",
    label: "Dage i ugen",
    unit: "dage",
    help: "Forslaget fordeles over så mange dage fra mandag. 5: mandag til fredag.",
    min: 1,
    max: 7,
  },
] as const;

export type BatchRuleNumberKey = (typeof BATCH_RULE_NUMBERS)[number]["key"];

/** The lists, with their Danish label and help. `kind` says how an entry is read. */
export const BATCH_RULE_LISTS = [
  {
    key: "bigCustomers",
    label: "Storkunder",
    kind: "customers",
    help: 'Storkundernes ordrer lægges først og samles (regel 8). Kunden genkendes på kundenavnet med et mønster (regulært udtryk, store og små bogstaver er ens), fx "\\blink[\\s-]*betong\\b".',
  },
  {
    key: "sequence",
    label: "Rækkefølge",
    kind: "sequence",
    help: "Kategorierne skiftes i denne rækkefølge. Kategorierne er faste: Døre, Danline, Vinduer og SV & SJV.",
  },
  {
    key: "systems.danline",
    label: "Danline-system",
    kind: "patterns",
    help: 'Et system er Danline, når navnet passer på et af mønstrene (regulært udtryk, store og små bogstaver er ens). "DANLINE" betyder: indeholder DANLINE. Danline får egne batches (regel 1).',
  },
  {
    key: "systems.sv",
    label: "SV & SJV-system",
    kind: "patterns",
    help: 'Et system er stald (SV & SJV), når navnet passer på et af mønstrene, og det ikke er Danline. "\\bSV\\b" betyder ordet SV. SV & SJV får egne batches (regel 1). Typerne i ugeplanens ark læses stadig efter den faste regel.',
  },
  {
    key: "systems.softlineIndustri",
    label: "Softline og Industri-system",
    kind: "patterns",
    help: "Systemer, der passer på et af mønstrene, blandes i samme batch (regel 2). Andre systemer holdes hver for sig.",
  },
  {
    key: "colours.white",
    label: "Hvide farver",
    kind: "words",
    help: 'En karmfarve er hvid, når den begynder med et af ordene ("Hvid", "Weiss"). Også siden "X/hvid" for folie på én side.',
  },
  {
    key: "colours.grey",
    label: "Grå farver",
    kind: "words",
    help: 'En karmfarve er grå, når den er præcis et af ordene ("Grå", "Grau"). Andre ensfarvede farver er folie på begge sider.',
  },
] as const;

export type BatchRuleListKey = (typeof BATCH_RULE_LISTS)[number]["key"];

const MAX_PATTERN = 200;
const MAX_WORD = 40;
const MAX_ENTRIES = 50;

/**
 * A pattern is only tried on this much of a text (customer or system name):
 * defence in depth against a slow pattern, on top of patternRisk.
 */
export const MATCH_TEXT_LIMIT = 200;

/** Gentagelser (*, +, {n,m}) a pattern may have: each one more multiplies the worst case by the text's length. */
export const MAX_PATTERN_REPEATS = 2;

function compiles(source: string): boolean {
  try {
    new RegExp(source, "i");
    return true;
  } catch {
    return false;
  }
}

const RISK = {
  backref: "Mønsteret må ikke henvise tilbage til en gruppe (\\1, \\k<navn>).",
  lookaround: "Mønsteret må ikke se frem eller tilbage ((?=, (?!, (?<=, (?<!).",
  nested: "Mønsteret må ikke gentage en gruppe, der selv gentager noget, fx (a+)+. Det kan gøre Ugeplanen meget langsom.",
  alternation:
    "Mønsteret må ikke gentage en gruppe med alternativer, der kan passe på det samme, fx (a|ab)+. Det kan gøre Ugeplanen meget langsom.",
  repeats: `Mønsteret må højst have ${MAX_PATTERN_REPEATS} gentagelser (*, + eller {n,m}). Det kan ellers gøre Ugeplanen meget langsom.`,
} as const;

interface RiskFrame {
  /** Something inside is quantified. */
  repeat: boolean;
  /** The finished alternatives: their literal text, null when not plain text. */
  branches: (string | null)[];
  branch: string | null;
}

/** Alternatives that may match the same text: one a prefix of another, or one that is not plain text. */
function overlapping(branches: (string | null)[]): boolean {
  if (branches.length < 2) return false;
  if (branches.some((b) => b === null)) return true;
  const lowered = branches.map((b) => b!.toLocaleLowerCase("da"));
  return lowered.some((a, i) => lowered.some((b, j) => i !== j && b.startsWith(a)));
}

/**
 * Why a (compiling) pattern could take very long on a short text, in Danish;
 * null when it is safe. Patterns run synchronously on every Ugeplan load,
 * sheet and chat call, so a catastrophic one (`^(.+)+x`) would hang the
 * server. Conservative and dependency-free: no backreferences, no lookaround,
 * no quantified group holding a quantifier, no quantified group of
 * alternatives that can match the same text, and at most MAX_PATTERN_REPEATS
 * quantifiers that repeat (max above 1). Today's default patterns pass.
 */
export function patternRisk(source: string): string | null {
  const stack: RiskFrame[] = [{ repeat: false, branches: [], branch: "" }];
  const top = () => stack[stack.length - 1];
  const notLiteral = () => {
    top().branch = null;
  };
  let repeats = 0;
  // What a quantifier right here would repeat.
  let atom: { group: RiskFrame | null } | null = null;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      const next = source[i + 1] ?? "";
      if (/[1-9]/.test(next) || (next === "k" && source[i + 2] === "<")) return RISK.backref;
      if (/[A-Za-z0-9]/.test(next)) notLiteral();
      else if (top().branch !== null) top().branch += next;
      // \b and \B are assertions: nothing to repeat (and a syntax error to try).
      atom = next === "b" || next === "B" ? null : { group: null };
      i += 2;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      if (source[j] === "^") j++;
      while (j < source.length && source[j] !== "]") j += source[j] === "\\" ? 2 : 1;
      notLiteral();
      atom = { group: null };
      i = j + 1;
      continue;
    }
    if (ch === "(") {
      if (source[i + 1] === "?") {
        const kind = source[i + 2];
        if (kind === ":") i += 3;
        else if (kind === "<" && source[i + 3] !== "=" && source[i + 3] !== "!") {
          const end = source.indexOf(">", i);
          i = end < 0 ? source.length : end + 1;
        } else return RISK.lookaround;
      } else i += 1;
      stack.push({ repeat: false, branches: [], branch: "" });
      atom = null;
      continue;
    }
    if (ch === ")") {
      const frame = stack.length > 1 ? stack.pop()! : top();
      frame.branches.push(frame.branch);
      if (frame.repeat) top().repeat = true;
      notLiteral();
      atom = { group: frame };
      i += 1;
      continue;
    }
    if (ch === "|") {
      top().branches.push(top().branch);
      top().branch = "";
      atom = null;
      i += 1;
      continue;
    }
    const brace = ch === "{" ? /^\{(\d+)(,(\d*))?\}/.exec(source.slice(i)) : null;
    if (atom && (ch === "*" || ch === "+" || ch === "?" || brace)) {
      const max = brace ? (brace[2] === undefined ? Number(brace[1]) : brace[3] === "" ? Infinity : Number(brace[3])) : ch === "?" ? 1 : Infinity;
      if (max > 1) {
        if (atom.group?.repeat) return RISK.nested;
        if (atom.group && overlapping(atom.group.branches)) return RISK.alternation;
        repeats += 1;
        if (repeats > MAX_PATTERN_REPEATS) return RISK.repeats;
      }
      top().repeat = true;
      notLiteral();
      atom = null;
      i += brace ? brace[0].length : 1;
      if (source[i] === "?") i += 1; // lazy
      continue;
    }
    if (ch === "^" || ch === "$") {
      notLiteral();
      atom = null;
    } else if (ch === ".") {
      notLiteral();
      atom = { group: null };
    } else {
      if (top().branch !== null) top().branch += ch;
      atom = { group: null };
    }
    i += 1;
  }
  return null;
}

/** What is wrong with a pattern, in Danish (as the validation says it); null when it may be saved. */
export function patternProblem(source: string): string | null {
  const s = source.trim();
  if (!s) return "Mønsteret må ikke være tomt.";
  if (s.length > MAX_PATTERN) return `Mønsteret må højst være ${MAX_PATTERN} tegn.`;
  if (!compiles(s)) return "Mønsteret er ikke et gyldigt regulært udtryk.";
  return patternRisk(s);
}

const pattern = z
  .string()
  .trim()
  .min(1, "Mønsteret må ikke være tomt.")
  .max(MAX_PATTERN, `Mønsteret må højst være ${MAX_PATTERN} tegn.`)
  .superRefine((source, ctx) => {
    if (!compiles(source)) {
      ctx.addIssue({ code: "custom", message: "Mønsteret er ikke et gyldigt regulært udtryk." });
      return;
    }
    const risk = patternRisk(source);
    if (risk) ctx.addIssue({ code: "custom", message: risk });
  });

const patterns = z
  .array(pattern)
  .min(1, "Der skal være mindst ét mønster.")
  .max(MAX_ENTRIES, `Højst ${MAX_ENTRIES} mønstre.`);

const words = z
  .array(
    z
      .string()
      .trim()
      .min(1, "Et ord må ikke være tomt.")
      .max(MAX_WORD, `Et ord må højst være ${MAX_WORD} tegn.`)
      .refine((w) => !w.includes("/"), 'Et ord må ikke indeholde "/".')
  )
  .min(1, "Der skal være mindst ét ord.")
  .max(MAX_ENTRIES, `Højst ${MAX_ENTRIES} ord.`);

function wholeNumber(def: (typeof BATCH_RULE_NUMBERS)[number]) {
  return z
    .number({ error: `${def.label} skal være et tal.` })
    .int(`${def.label} skal være et helt tal.`)
    .min(def.min, `${def.label} skal være mindst ${def.min}.`)
    .max(def.max, `${def.label} må højst være ${def.max}.`);
}

const numberShape = Object.fromEntries(BATCH_RULE_NUMBERS.map((d) => [d.key, wholeNumber(d)])) as Record<
  BatchRuleNumberKey,
  ReturnType<typeof wholeNumber>
>;

const lower = (s: string) => s.toLocaleLowerCase("da");

/** The stored rules. Validated before every save; JSON in and out. */
export const batchRulesConfigSchema = z.object({
  ...numberShape,
  bigCustomers: z
    .array(
      z.object({
        name: z.string().trim().min(1, "Storkunden skal have et navn.").max(80, "Navnet må højst være 80 tegn."),
        match: pattern,
      })
    )
    .max(MAX_ENTRIES, `Højst ${MAX_ENTRIES} storkunder.`)
    .refine((list) => new Set(list.map((b) => lower(b.name))).size === list.length, "To storkunder har samme navn."),
  sequence: z
    .array(z.enum(BATCH_CATEGORIES, { error: `Kategorierne er ${BATCH_CATEGORIES.join(", ")}.` }))
    .refine(
      (list) => list.length === BATCH_CATEGORIES.length && BATCH_CATEGORIES.every((c) => list.includes(c)),
      `Rækkefølgen skal have hver kategori én gang: ${BATCH_CATEGORIES.join(", ")}.`
    ),
  systems: z.object({ danline: patterns, sv: patterns, softlineIndustri: patterns }),
  colours: z.object({ white: words, grey: words }),
});

export type BatchRulesConfig = z.infer<typeof batchRulesConfigSchema>;

/**
 * Today's rules ("Regler for batch", Bente Sørensen, approved by Kim
 * Jørgensen). Also the row seeded by
 * supabase/migrations/20261217130000_batch_rules.sql: keep the two the same.
 */
export const DEFAULT_BATCH_RULES_CONFIG: BatchRulesConfig = {
  maxUnits: 12,
  foilMixBelow: 3,
  colourMixBelow: 4,
  smallBatchBelow: 6,
  doorsPerDay: 17,
  weldsPerDay: 90,
  days: 5,
  // The production lists write "Link Betong AS" and "Bygma Balslev" (the
  // rules say "Baslev"); other Bygma stores are not big customers.
  bigCustomers: [
    { name: "JS Service", match: "\\bjs[\\s.-]*service\\b" },
    { name: "Link Betong", match: "\\blink[\\s-]*betong\\b" },
    { name: "Bygma Balslev", match: "\\bbygma\\b.*\\bbal?slev\\b" },
  ],
  sequence: ["Døre", "Danline", "Vinduer", "SV & SJV"],
  systems: {
    danline: ["DANLINE"],
    // As SV_SYSTEM in classify.ts: "70 mm SV & SJV", "70 mm SV & SJ", "Staldvindue".
    sv: ["\\bSV\\b", "\\bSJV?\\b", "stald"],
    softlineIndustri: ["SOFTLINE", "INDUSTRI"],
  },
  colours: {
    white: ["hvid", "white", "weiss", "weiß"],
    grey: ["grå", "gra", "grey", "gray", "grau"],
  },
};

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The runtime rules of a valid config: the patterns compiled, case-insensitive. */
export function toBatchRules(config: BatchRulesConfig): BatchRules {
  const rx = (source: string) => new RegExp(source, "i");
  const alternatives = (list: readonly string[]) => list.map(escapeRegExp).join("|");
  return {
    maxUnits: config.maxUnits,
    foilMixBelow: config.foilMixBelow,
    colourMixBelow: config.colourMixBelow,
    smallBatchBelow: config.smallBatchBelow,
    doorsPerDay: config.doorsPerDay,
    weldsPerDay: config.weldsPerDay,
    days: config.days,
    bigCustomers: config.bigCustomers.map((b) => ({ name: b.name, pattern: rx(b.match) })),
    sequence: [...config.sequence],
    systems: {
      danline: config.systems.danline.map(rx),
      sv: config.systems.sv.map(rx),
      softlineIndustri: config.systems.softlineIndustri.map(rx),
    },
    colours: {
      // The word, then no letter or digit: \b without the u flag takes å, æ, ø
      // and ß for non-letters, so "Weiß" and words ending in them never matched.
      white: new RegExp(`^(${alternatives(config.colours.white)})(?![\\p{L}\\p{N}_])`, "iu"),
      grey: new RegExp(`^(${alternatives(config.colours.grey)})$`, "i"),
    },
  };
}

/** A change to some of the rules: what is left out stays. `systems` and `colours` merge per list. */
export type BatchRulesPatch = Partial<Omit<BatchRulesConfig, "systems" | "colours">> & {
  systems?: Partial<BatchRulesConfig["systems"]>;
  colours?: Partial<BatchRulesConfig["colours"]>;
};

/** `base` with `patch` on top. Not validated: parse the result. */
export function applyBatchRulesPatch(base: BatchRulesConfig, patch: BatchRulesPatch): unknown {
  const { systems, colours, ...rest } = patch ?? {};
  return {
    ...base,
    ...rest,
    systems: { ...base.systems, ...(systems ?? {}) },
    colours: { ...base.colours, ...(colours ?? {}) },
  };
}

export type BatchRulesParse =
  | { ok: true; config: BatchRulesConfig }
  /** Danish message per field ("maxUnits", "bigCustomers.1.match", "form"). */
  | { ok: false; errors: Record<string, string> };

/** Validates `input` as a whole config. */
export function parseBatchRulesConfig(input: unknown): BatchRulesParse {
  const parsed = batchRulesConfigSchema.safeParse(input);
  if (parsed.success) return { ok: true, config: parsed.data };
  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const key = issue.path.map(String).join(".") || "form";
    errors[key] ??= issue.message;
  }
  return { ok: false, errors };
}

/** The Danish label of a field ("maxUnits", "systems.sv"). */
export function batchRuleLabel(key: string): string {
  return (
    BATCH_RULE_NUMBERS.find((d) => d.key === key)?.label ?? BATCH_RULE_LISTS.find((d) => d.key === key)?.label ?? key
  );
}

export interface BatchRuleChange {
  /** "maxUnits", "bigCustomers", "systems.sv". */
  field: string;
  /** Danish, one line: "Enheder pr. batch: 12 til 14." */
  text: string;
}

const quoted = (s: string) => `"${s}"`;

function listChanges(field: string, a: readonly string[], b: readonly string[]): BatchRuleChange[] {
  const label = batchRuleLabel(field);
  const added = b.filter((x) => !a.includes(x));
  const removed = a.filter((x) => !b.includes(x));
  const out: BatchRuleChange[] = [];
  if (added.length > 0) out.push({ field, text: `${label}: tilføjet ${added.map(quoted).join(", ")}.` });
  if (removed.length > 0) out.push({ field, text: `${label}: fjernet ${removed.map(quoted).join(", ")}.` });
  return out;
}

/** What changed from `a` to `b`, in Danish, one line per change. Empty when nothing did. */
export function diffBatchRules(a: BatchRulesConfig, b: BatchRulesConfig): BatchRuleChange[] {
  const out: BatchRuleChange[] = [];
  for (const def of BATCH_RULE_NUMBERS) {
    if (a[def.key] !== b[def.key]) out.push({ field: def.key, text: `${def.label}: ${a[def.key]} til ${b[def.key]} ${def.unit}.` });
  }

  const before = new Map(a.bigCustomers.map((c) => [lower(c.name), c]));
  const after = new Map(b.bigCustomers.map((c) => [lower(c.name), c]));
  for (const [key, c] of after) {
    const old = before.get(key);
    if (!old) out.push({ field: "bigCustomers", text: `Storkunde tilføjet: ${c.name} (mønster ${quoted(c.match)}).` });
    else if (old.match !== c.match) {
      out.push({ field: "bigCustomers", text: `Storkunde ${c.name}: mønster ${quoted(old.match)} til ${quoted(c.match)}.` });
    } else if (old.name !== c.name) out.push({ field: "bigCustomers", text: `Storkunde ${old.name} hedder nu ${c.name}.` });
  }
  for (const [key, c] of before) if (!after.has(key)) out.push({ field: "bigCustomers", text: `Storkunde fjernet: ${c.name}.` });

  if (a.sequence.join("|") !== b.sequence.join("|")) {
    out.push({ field: "sequence", text: `Rækkefølge: ${a.sequence.join(", ")} til ${b.sequence.join(", ")}.` });
  }
  out.push(...listChanges("systems.danline", a.systems.danline, b.systems.danline));
  out.push(...listChanges("systems.sv", a.systems.sv, b.systems.sv));
  out.push(...listChanges("systems.softlineIndustri", a.systems.softlineIndustri, b.systems.softlineIndustri));
  out.push(...listChanges("colours.white", a.colours.white, b.colours.white));
  out.push(...listChanges("colours.grey", a.colours.grey, b.colours.grey));
  if (out.length === 0 && JSON.stringify(a) !== JSON.stringify(b)) {
    out.push({ field: "form", text: "Rækkefølgen i en liste er ændret." });
  }
  return out;
}
