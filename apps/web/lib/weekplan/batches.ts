// A proposal for the week's batches and their order, from the planner's
// rules ("Regler for batch", Bente Sørensen, approved by Kim Jørgensen). Pure:
// the orders of a week plan in, batches per day out. Shown on the Ugeplan page
// and as the sheet "Batchforslag". Docs: docs/ugeplan.md ("Batchforslag").
//
// It is a proposal: the planner moves batches as she likes. Every number and
// list that steers it is in BatchRules: the planner's current rules from
// config.batch_rule_versions (lib/weekplan/rules-store.ts), BATCH_RULES (the
// defaults, lib/weekplan/rules-config.ts) when none is given.
//
// How it works:
//   1. Each order is cut into pieces: its elements of one system group and one
//      colour (rules 1, 2, 3, 7). A piece is kept whole (rules 4, 5), except
//      Danline and SV & SJV over 12 units, split into near equal parts.
//   2. Pieces of the same system group and colour are packed into batches of
//      at most 12 units: big customers first and among themselves (rule 8),
//      a customer's orders together (rule 9), doors with doors and windows
//      with windows (rule 6). Small batches left over are then merged when
//      they fit.
//   3. The batches are put in order, big customers first, alternating Doors,
//      Danline, Windows and SV & SJV, and spread over the week's days (from
//      Monday, `days` of them) by doors and welds per day.

import { addDays, isoWeek } from "@/lib/time";
import { WELDS_PER_TYPE } from "./classify";
import { DEFAULT_BATCH_RULES_CONFIG, MATCH_TEXT_LIMIT, toBatchRules, type BatchCategory, type BatchRules } from "./rules-config";
import type { PlanLine, SystemGroup, WeekPlan, WeekPlanOrder } from "./types";
import { mondayOf, shortDate } from "./week";

export type { BatchCategory, BatchRules };

/** The default rules (DEFAULT_BATCH_RULES_CONFIG), for callers without the stored ones. */
export const BATCH_RULES: BatchRules = toBatchRules(DEFAULT_BATCH_RULES_CONFIG);

export type { SystemGroup } from "./types";

/**
 * Rules 1 and 2: Danline and SV & SJV alone, Softline and 70 mm Industri
 * together. The element types (classify.ts) read SV & SJV by the fixed
 * SV_SYSTEM; this reads it by the rules.
 */
export function systemGroup(system: string | null | undefined, rules: BatchRules = BATCH_RULES): SystemGroup {
  const s = (system ?? "").slice(0, MATCH_TEXT_LIMIT);
  const any = (list: readonly RegExp[]) => list.some((p) => p.test(s));
  if (any(rules.systems.danline)) return "danline";
  if (any(rules.systems.sv)) return "sv";
  if (any(rules.systems.softlineIndustri)) return "softline-industri";
  return "andet";
}

export type ColourKind = "hvid" | "grå" | "folie1" | "folie2" | "ukendt";

export interface ColourClass {
  kind: ColourKind;
  /** The foil's colour without the white side, lower case ("lightgrau"); the kind for the rest. */
  base: string;
  /** As printed. */
  label: string;
}

const tidy = (s: string) => s.trim().replace(/\s+/g, " ");

/**
 * What a profile colour means for batching. Plain white and grey are the
 * standard colours. "X/hvid" (outside/inside; 3E writes "FAnthrazitgrå/h") is
 * foil on one side; "X/X", or any other single colour ("Sort fin struktur"),
 * is foil on both sides.
 */
export function colourClass(colour: string | null | undefined, rules: BatchRules = BATCH_RULES): ColourClass {
  const { white: WHITE, grey: GREY } = rules.colours;
  const label = tidy(colour ?? "");
  if (!label) return { kind: "ukendt", base: "ukendt", label: "" };
  if (label.includes("/")) {
    // 3E's short form: "FAnthrazitgrå/h" is "Anthrazitgrå/hvid".
    const [rawOut, rawIn = ""] = label.split("/");
    const out = tidy(rawOut.replace(/^F(?=\p{Lu})/u, "")).toLowerCase();
    const inside = tidy(rawIn).toLowerCase().replace(/^h$/, "hvid");
    if (out === inside) return { kind: "folie2", base: out, label };
    const base = WHITE.test(out) ? inside : out;
    return { kind: "folie1", base, label };
  }
  if (WHITE.test(label)) return { kind: "hvid", base: "hvid", label };
  if (GREY.test(label)) return { kind: "grå", base: "grå", label };
  return { kind: "folie2", base: label.toLowerCase(), label };
}

const isFoil = (k: ColourKind) => k === "folie1" || k === "folie2";

/** Rule 8: the big customer an order's customer is, or null. */
export function bigCustomer(customer: string, rules: BatchRules = BATCH_RULES): string | null {
  const text = customer.slice(0, MATCH_TEXT_LIMIT);
  return rules.bigCustomers.find((b) => b.pattern.test(text))?.name ?? null;
}

/**
 * The order's lines; for an order without them (a plan made before they were
 * read) from its element types: Danline and SV & SJV types give the system
 * and its group (`group`, so the editable system lists cannot move them), the
 * colour is unknown.
 */
export function orderLines(order: WeekPlanOrder): { lines: PlanLine[]; fromTypes: boolean } {
  if (order.lines && order.lines.length > 0) return { lines: order.lines, fromTypes: false };
  const lines: PlanLine[] = [];
  for (const t of order.types) {
    if (t.count <= 0) continue;
    const group = t.base === "SV" || t.type === "FK S" ? "sv" : ["TS", "DB TS", "SH", "DB SH", "FK DL", "TV"].includes(t.type) ? "danline" : null;
    addPlanLine(lines, {
      system: group ? SYSTEM_LABEL[group] : null,
      ...(group ? { group } : {}),
      colour: null,
      door: t.base === "ID" || t.base === "FD" || t.base === "TD",
      units: t.count,
      welds: t.count * WELDS_PER_TYPE[t.type],
    });
  }
  return { lines, fromTypes: true };
}

/** Adds a line to `lines`, onto one of the same system, colour and door or window. */
export function addPlanLine(lines: PlanLine[], line: PlanLine): void {
  if (line.units <= 0) return;
  const same = lines.find(
    (l) => l.system === line.system && l.group === line.group && l.colour === line.colour && l.door === line.door
  );
  if (same) {
    same.units += line.units;
    same.welds += line.welds;
  } else lines.push({ ...line });
}

/** One order in a batch. */
export interface BatchOrder {
  orderNo: number;
  customer: string;
  doors: number;
  windows: number;
}

export interface ProposedBatch {
  /** The proposal's number, 1 up, in the order of the week. */
  no: number;
  /** 0 for Monday to 4 for Friday; null when it did not fit in the week. */
  day: number | null;
  /** Place within the day, 1 up. */
  sequence: number;
  category: BatchCategory;
  /** "Softline + 70 mm Industri", "DANLINE". */
  system: string;
  systemGroup: SystemGroup;
  /** "Hvid", "Grå", "Hvid + Grå (samme ordre)", "Lightgrau/hvid". */
  colour: string;
  /** "1 side", "2 sider", "1 og 2 sider", null for no foil. */
  foil: string | null;
  orders: BatchOrder[];
  customers: string[];
  /** Holds a big customer's order (rule 8). */
  big: boolean;
  doors: number;
  windows: number;
  units: number;
  welds: number;
  /** Why the batch is as it is, rule by rule. */
  reasons: string[];
}

export interface ProposedDay {
  day: number;
  batches: ProposedBatch[];
  doors: number;
  welds: number;
  units: number;
}

export interface BatchProposal {
  batches: ProposedBatch[];
  days: ProposedDay[];
  /** Batches beyond the week's capacity. */
  overflow: ProposedBatch[];
  /** What was assumed and what to check, in Danish, for the page and the sheet. */
  notes: string[];
}

export const DAY_NAMES = ["Mandag", "Tirsdag", "Onsdag", "Torsdag", "Fredag", "Lørdag", "Søndag"] as const;

/**
 * "Mandag 23/11 · uge 48" for day 0 of the week whose Monday is `monday`
 * (yyyy-MM-dd), the ISO week number; "Mandag" without one.
 */
export function dayLabel(day: number | null, monday: string | null): string {
  if (day === null) return "Ikke plads i ugen";
  const name = DAY_NAMES[day] ?? `Dag ${day + 1}`;
  if (!monday) return name;
  const date = addDays(monday, day);
  return `${name} ${shortDate(date)} · uge ${isoWeek(date)}`;
}

/** The system group of a line: the one the fallback set (orderLines), else as the rules read its system. */
export function lineGroup(line: PlanLine, rules: BatchRules = BATCH_RULES): SystemGroup {
  return line.group ?? systemGroup(line.system, rules);
}

/** "mandag til fredag" for 5 days, "mandag" for 1. */
export function weekdaysText(days: number): string {
  const n = Math.max(1, Math.min(DAY_NAMES.length, Math.trunc(days) || 1));
  const last = DAY_NAMES[n - 1].toLowerCase();
  return n === 1 ? last : `mandag til ${last}`;
}

/** What the proposal assumes, always said with it. */
export function batchAssumptions(rules: BatchRules = BATCH_RULES): string[] {
  return [
    "Forslaget er lavet efter Bentes regler for batch og ugeplan. Det er et forslag: flyt frit.",
    `Enheder er karme (elementer), højst ${rules.maxUnits} pr. batch. Svejsninger er en pr. karm og en pr. ramme, som på BKS-arket; antal svejsninger pr. dag er regnet på samme måde.`,
    "System læses af positionernes system: DANLINE og 70 mm SV & SJV får egne batches, SOFTLINE og 70 mm Industri blandes.",
    'Farve læses af karmfarven: Hvid og Grå er standard, "X/hvid" er folie på én side, "X/X" og andre ensfarvede farver (fx "Sort fin struktur") er folie på begge sider.',
    `Folie blandes ikke med hvid eller grå, og forskellige foliefarver blandes ikke. Folie på én og på begge sider i samme farve deles kun om en batch, når der er under ${rules.foilMixBelow} folie-enheder i alt.`,
    `Grå og hvid blandes kun inden for samme ordre, når den mindste farve er under ${rules.colourMixBelow} enheder.`,
    `Dagene fyldes til ca. ${rules.doorsPerDay} døre og højst ${rules.weldsPerDay} svejsninger og jævnes ud over ${weekdaysText(rules.days)}. Rækkefølgen skifter mellem ${rules.sequence.join(", ")}, storkunder først.`,
    `Storkunder (efter kundenavnet): ${rules.bigCustomers.map((b) => b.name).join(", ")}.`,
  ];
}

/** Units of a piece: one entry per frame. */
interface Unit {
  door: boolean;
  welds: number;
}

/** Elements of one order in one system group and colour: kept together. */
interface Piece {
  orderNo: number;
  customer: string;
  big: boolean;
  group: SystemGroup;
  /** The pieces that may share a batch have the same key. */
  key: string;
  systems: Set<string>;
  colour: ColourClass | null;
  colourLabel: string;
  units: Unit[];
  notes: string[];
}

interface Draft {
  key: string;
  group: SystemGroup;
  pieces: Piece[];
}

const sum = <T>(xs: readonly T[], f: (x: T) => number) => xs.reduce((n, x) => n + f(x), 0);
const unitsOf = (d: Draft) => sum(d.pieces, (p) => p.units.length);
const doorsOf = (d: Draft) => sum(d.pieces, (p) => p.units.filter((u) => u.door).length);
const kindOf = (units: Unit[]): "door" | "window" | "mixed" =>
  units.every((u) => u.door) ? "door" : units.every((u) => !u.door) ? "window" : "mixed";
const draftKind = (d: Draft) => kindOf(d.pieces.flatMap((p) => p.units));
const foilUnits = (pieces: Piece[], kind: ColourKind) => sum(pieces.filter((p) => p.colour?.kind === kind), (p) => p.units.length);

/** Rule 3 inside a key: foil one side and two sides together only below foilMixBelow units. */
function foilAllows(pieces: Piece[], rules: BatchRules): boolean {
  const one = foilUnits(pieces, "folie1");
  const two = foilUnits(pieces, "folie2");
  return one === 0 || two === 0 || one + two < rules.foilMixBelow;
}

const SYSTEM_LABEL: Record<Exclude<SystemGroup, "andet">, string> = {
  danline: "DANLINE",
  sv: "70 mm SV & SJV",
  "softline-industri": "Softline + 70 mm Industri",
};

/** Cuts the orders into pieces (step 1). */
function piecesOf(orders: readonly WeekPlanOrder[], rules: BatchRules, notes: string[]): Piece[] {
  const pieces: Piece[] = [];
  const fromTypes: number[] = [];
  for (const order of orders) {
    const { lines, fromTypes: guessed } = orderLines(order);
    if (lines.length === 0) continue;
    if (guessed) fromTypes.push(order.orderNo);
    const big = bigCustomer(order.customer, rules) !== null;

    // By system group (unknown systems each on their own) and colour.
    const byKey = new Map<string, Piece>();
    for (const line of lines) {
      if (line.units <= 0) continue;
      const group = lineGroup(line, rules);
      const systemKey = group === "andet" ? `andet:${(line.system ?? "").trim().toUpperCase()}` : group;
      const colour = colourClass(line.colour, rules);
      // Foil of one colour on one side and on both may share a batch (rule 3): one key, two pieces.
      const colourKey = isFoil(colour.kind) ? `folie:${colour.base}` : colour.kind;
      const key = `${systemKey}|${colourKey}`;
      const pieceKey = isFoil(colour.kind) ? `${key}|${colour.kind}` : key;
      const piece =
        byKey.get(pieceKey) ??
        ({
          orderNo: order.orderNo,
          customer: order.customer,
          big,
          group,
          key,
          systems: new Set<string>(),
          colour,
          colourLabel: colour.label || "Ukendt farve",
          units: [],
          notes: [],
        } satisfies Piece);
      byKey.set(pieceKey, piece);
      piece.systems.add((line.system ?? "").trim() || "Ukendt system");
      // "Hvid" and "hvid", or 3E's and the list's spelling of one foil: name each.
      if (colour.label && !piece.colourLabel.split(" + ").includes(colour.label)) {
        piece.colourLabel = `${piece.colourLabel} + ${colour.label}`;
      }
      const perUnit = line.welds / line.units;
      for (let i = 0; i < line.units; i++) piece.units.push({ door: line.door, welds: perUnit });
    }

    // Rule 7: grey and white of one order together when the smaller is below colourMixBelow.
    const orderPieces = [...byKey.values()];
    for (const systemKey of new Set(orderPieces.map((p) => p.key.split("|")[0]))) {
      const white = byKey.get(`${systemKey}|hvid`);
      const grey = byKey.get(`${systemKey}|grå`);
      if (!white || !grey) continue;
      if (Math.min(white.units.length, grey.units.length) >= rules.colourMixBelow) continue;
      white.units.push(...grey.units);
      white.key = `${systemKey}|blandet:${order.orderNo}`;
      white.colour = null;
      white.colourLabel = "Hvid + Grå (samme ordre)";
      white.notes.push(`Grå og hvid fra samme ordre, under ${rules.colourMixBelow} af den mindste farve (regel 7)`);
      byKey.delete(`${systemKey}|grå`);
    }

    // Rule 5: Danline and SV & SJV over maxUnits are split; the rest stays whole.
    for (const piece of byKey.values()) {
      const n = piece.units.length;
      if ((piece.group === "danline" || piece.group === "sv") && n > rules.maxUnits) {
        const parts = Math.ceil(n / rules.maxUnits);
        const units = [...piece.units].sort((a, b) => Number(b.door) - Number(a.door));
        let start = 0;
        for (let i = 0; i < parts; i++) {
          const size = Math.floor(n / parts) + (i < n % parts ? 1 : 0);
          pieces.push({
            ...piece,
            systems: new Set(piece.systems),
            units: units.slice(start, start + size),
            notes: [...piece.notes, `Ordre ${order.orderNo} delt i ${parts} batches: ${SYSTEM_LABEL[piece.group]} deles ved ${rules.maxUnits} (regel 5)`],
          });
          start += size;
        }
      } else {
        if (n > rules.maxUnits) piece.notes.push(`Ordre ${order.orderNo} holdes samlet med ${n} enheder, over ${rules.maxUnits} (regel 4 og 5)`);
        pieces.push(piece);
      }
    }
  }
  if (fromTypes.length > 0) {
    notes.push(
      `Uden system og farve pr. position (kun elementtyper): ${fromTypes.join(", ")}. Farven er ukendt, og system er gættet ud fra typen; tjek dem.`
    );
  }
  return pieces;
}

const customerKey = (c: string) => c.trim().toLowerCase();

/** Packs the pieces of one key into batches (step 2). */
function pack(pieces: Piece[], rules: BatchRules): Draft[] {
  const drafts: Draft[] = [];
  // Rule 8: big customers first, among themselves; rule 9: a customer's orders side by side.
  const pools = [pieces.filter((p) => p.big), pieces.filter((p) => !p.big)];
  for (const pool of pools) {
    const poolDrafts: Draft[] = [];
    pool.sort((a, b) => customerKey(a.customer).localeCompare(customerKey(b.customer), "da") || a.orderNo - b.orderNo);
    // Rule 6: doors with doors, windows with windows; pieces with both last, wherever they fit.
    for (const kind of ["door", "window", "mixed"] as const) {
      const ofKind = pool.filter((p) => kindOf(p.units) === kind);
      // Rule 9: a customer's pieces are placed as one when they fit in one batch.
      const byCustomer = new Map<string, Piece[]>();
      for (const p of ofKind) byCustomer.set(customerKey(p.customer), [...(byCustomer.get(customerKey(p.customer)) ?? []), p]);
      const groups: Piece[][] = [];
      for (const list of byCustomer.values()) {
        const all = sum(list, (p) => p.units.length);
        if (list.length > 1 && all <= rules.maxUnits && foilAllows(list, rules)) groups.push(list);
        else groups.push(...list.map((p) => [p]));
      }
      for (const group of groups) {
        const size = sum(group, (p) => p.units.length);
        if (size >= rules.maxUnits) {
          drafts.push({ key: group[0].key, group: group[0].group, pieces: group });
          continue;
        }
        const customer = customerKey(group[0].customer);
        const candidates = poolDrafts.filter(
          (d) =>
            d.key === group[0].key &&
            unitsOf(d) + size <= rules.maxUnits &&
            foilAllows([...d.pieces, ...group], rules) &&
            (kind === "mixed" || draftKind(d) === kind)
        );
        // Rule 9 first: the batch with the customer's other orders; then the fullest.
        const score = (d: Draft) => (d.pieces.some((p) => customerKey(p.customer) === customer) ? 1000 : 0) + unitsOf(d);
        const best = candidates.sort((a, b) => score(b) - score(a))[0];
        if (best) best.pieces.push(...group);
        else {
          const draft: Draft = { key: group[0].key, group: group[0].group, pieces: [...group] };
          drafts.push(draft);
          poolDrafts.push(draft);
        }
      }
    }
  }

  // Rule 6, "when quantities allow": small batches are merged when they fit, best pairs first.
  for (;;) {
    let bestPair: [Draft, Draft] | null = null;
    let bestScore = -Infinity;
    for (let i = 0; i < drafts.length; i++) {
      for (let j = i + 1; j < drafts.length; j++) {
        const a = drafts[i];
        const b = drafts[j];
        if (Math.min(unitsOf(a), unitsOf(b)) >= rules.smallBatchBelow) continue;
        if (unitsOf(a) + unitsOf(b) > rules.maxUnits) continue;
        if (!foilAllows([...a.pieces, ...b.pieces], rules)) continue;
        const sameCustomer = a.pieces.some((p) => b.pieces.some((q) => customerKey(p.customer) === customerKey(q.customer)));
        const aBig = a.pieces.some((p) => p.big);
        const bBig = b.pieces.some((p) => p.big);
        const score =
          (sameCustomer ? 100 : 0) + (aBig === bBig ? 20 : 0) + (draftKind(a) === draftKind(b) ? 10 : 0) - (unitsOf(a) + unitsOf(b)) / 100;
        if (score > bestScore) {
          bestScore = score;
          bestPair = [a, b];
        }
      }
    }
    if (!bestPair) break;
    const [a, b] = bestPair;
    a.pieces.push(...b.pieces);
    drafts.splice(drafts.indexOf(b), 1);
  }
  return drafts;
}

function categoryOf(d: Draft): BatchCategory {
  if (d.group === "danline") return "Danline";
  if (d.group === "sv") return "SV & SJV";
  const doors = doorsOf(d);
  return doors * 2 >= unitsOf(d) ? "Døre" : "Vinduer";
}

function foilText(pieces: Piece[]): string | null {
  const one = foilUnits(pieces, "folie1") > 0;
  const two = foilUnits(pieces, "folie2") > 0;
  return one && two ? "1 og 2 sider" : one ? "1 side" : two ? "2 sider" : null;
}

function describe(d: Draft, rules: BatchRules): Omit<ProposedBatch, "no" | "day" | "sequence"> {
  const units = d.pieces.flatMap((p) => p.units);
  const doors = units.filter((u) => u.door).length;
  const orders: BatchOrder[] = [];
  for (const p of d.pieces) {
    const o = orders.find((x) => x.orderNo === p.orderNo);
    const pd = p.units.filter((u) => u.door).length;
    if (o) {
      o.doors += pd;
      o.windows += p.units.length - pd;
    } else orders.push({ orderNo: p.orderNo, customer: p.customer, doors: pd, windows: p.units.length - pd });
  }
  const customers = [...new Map(d.pieces.map((p) => [customerKey(p.customer), p.customer.trim() || "Ukendt kunde"])).values()];
  const systems = [...new Set(d.pieces.flatMap((p) => [...p.systems]))];
  const big = d.pieces.some((p) => p.big);
  const colours = [...new Set(d.pieces.flatMap((p) => p.colourLabel.split(" + ")))];

  const reasons: string[] = [];
  if (d.group === "danline" || d.group === "sv") reasons.push(`${SYSTEM_LABEL[d.group]} for sig selv (regel 1)`);
  if (d.group === "softline-industri" && systems.length > 1) reasons.push("Softline og 70 mm Industri blandet (regel 2)");
  if (d.group === "andet") reasons.push(`Ukendt system (${systems.join(", ")}) holdt for sig`);
  const foil = foilText(d.pieces);
  if (foil === "1 og 2 sider") reasons.push(`Folie 1 og 2 sider i samme farve, under ${rules.foilMixBelow} folie-enheder (regel 3)`);
  for (const p of d.pieces) for (const n of p.notes) if (!reasons.includes(n)) reasons.push(n);
  const kind = kindOf(units);
  if (kind === "door") reasons.push("Rene døre (regel 6)");
  else if (kind === "window") reasons.push("Rene vinduer (regel 6)");
  else if (d.pieces.every((p) => kindOf(p.units) === "mixed") && d.pieces.length === 1) reasons.push("Døre og vinduer i samme ordre holdes samlet (regel 5)");
  else reasons.push("Døre og vinduer blandet: for få til rene batches (regel 6)");
  if (big) {
    const allBig = d.pieces.every((p) => p.big);
    if (allBig && customers.length > 1) reasons.push("Storkunder samlet (regel 8)");
    else if (allBig) reasons.push("Storkunde (regel 8)");
    else reasons.push("Storkunde med andre: for lidt til en batch for sig (regel 8)");
  }
  const perCustomer = new Map<string, Set<number>>();
  for (const p of d.pieces) perCustomer.set(customerKey(p.customer), (perCustomer.get(customerKey(p.customer)) ?? new Set()).add(p.orderNo));
  if ([...perCustomer.values()].some((s) => s.size > 1)) reasons.push("Kundens ordrer samlet (regel 9)");

  return {
    category: categoryOf(d),
    system: d.group === "andet" ? systems.join(", ") : SYSTEM_LABEL[d.group],
    systemGroup: d.group,
    colour: colours.join(" + ") || "Ukendt farve",
    foil,
    orders,
    customers,
    big,
    doors,
    windows: units.length - doors,
    units: units.length,
    welds: Math.round(sum(units, (u) => u.welds)),
    reasons,
  };
}

type Described = ReturnType<typeof describe>;

/**
 * Step 3: the categories in turn, never the same twice running while another
 * has batches left; among those, a big customer's batch first (each category
 * holds its big customers' batches first), then the next in turn.
 */
export function sequence<T extends { category: BatchCategory; big: boolean }>(batches: readonly T[], rules: BatchRules = BATCH_RULES): T[] {
  const order = rules.sequence;
  const queues = new Map<BatchCategory, T[]>(
    order.map((c) => [c, batches.filter((b) => b.category === c).sort((a, b) => Number(b.big) - Number(a.big))])
  );
  const out: T[] = [];
  let turn = 0;
  let previous: BatchCategory | null = null;
  while (out.length < batches.length) {
    const open = order.filter((c) => queues.get(c)!.length > 0);
    const rank = (c: BatchCategory) => {
      const repeat = c === previous && open.length > 1 ? 1 : 0;
      const notBig = queues.get(c)![0].big ? 0 : 1;
      const distance = (order.indexOf(c) - (turn % order.length) + order.length) % order.length;
      return repeat * 100 + notBig * 10 + distance;
    };
    const category = open.sort((a, b) => rank(a) - rank(b))[0];
    out.push(queues.get(category)!.shift()!);
    previous = category;
    turn = order.indexOf(category) + 1;
  }
  return out;
}

/** The proposal for a week's orders. */
export function proposeBatches(orders: readonly WeekPlanOrder[], rules: BatchRules = BATCH_RULES): BatchProposal {
  const notes: string[] = [];
  const pieces = piecesOf(orders, rules, notes);
  const keys = [...new Set(pieces.map((p) => p.key))];
  const drafts = keys.flatMap((k) => pack(pieces.filter((p) => p.key === k), rules));
  const ordered = sequence(drafts.map((d) => describe(d, rules)), rules);

  // Spread over the days: a day takes the next batches in order up to its
  // share of the week's welds, never past doorsPerDay or weldsPerDay unless
  // the batch is alone. A batch that does not fit lets a later one that does
  // go first, so a day is not left half empty.
  const totalWelds = sum(ordered, (b) => b.welds);
  const share = Math.max(1, Math.ceil(totalWelds / rules.days));
  const days: ProposedDay[] = Array.from({ length: rules.days }, (_, day) => ({ day, batches: [], doors: 0, welds: 0, units: 0 }));
  const remaining = [...ordered];
  const placed: { batch: Described; day: number | null }[] = [];
  for (const d of days) {
    let count = 0;
    for (;;) {
      const last = d.day === rules.days - 1;
      if (!last && d.welds >= share) break;
      const i = remaining.findIndex(
        (b) => count === 0 || (d.doors + b.doors <= rules.doorsPerDay && d.welds + b.welds <= rules.weldsPerDay)
      );
      if (i < 0) break;
      const [b] = remaining.splice(i, 1);
      count++;
      d.doors += b.doors;
      d.welds += b.welds;
      d.units += b.units;
      placed.push({ batch: b, day: d.day });
    }
  }
  for (const b of remaining) placed.push({ batch: b, day: null });

  // Number them in the order of the week.
  const batches: ProposedBatch[] = placed.map(({ batch, day }, i) => ({ ...batch, no: i + 1, day, sequence: 0 }));
  const overflow = batches.filter((b) => b.day === null);
  overflow.forEach((b, i) => (b.sequence = i + 1));
  for (const d of days) {
    d.batches = batches.filter((b) => b.day === d.day);
    d.batches.forEach((b, i) => (b.sequence = i + 1));
  }

  for (const d of days) {
    const name = DAY_NAMES[d.day] ?? `Dag ${d.day + 1}`;
    if (d.doors > rules.doorsPerDay) notes.push(`${name} har ${d.doors} døre, over ca. ${rules.doorsPerDay}: en batch deles ikke.`);
    if (d.welds > rules.weldsPerDay) notes.push(`${name} har ${d.welds} svejsninger, over ${rules.weldsPerDay}: en batch deles ikke.`);
  }
  if (overflow.length > 0) {
    notes.push(
      `${overflow.length} batches passer ikke i ugen ved ca. ${rules.doorsPerDay} døre og ${rules.weldsPerDay} svejsninger pr. dag: ${overflow.map((b) => b.no).join(", ")}.`
    );
  }
  return { batches, days, overflow, notes };
}

/**
 * What a proposal was made from, said on the page and in the sheet so the two
 * can be held up against each other: "Ud fra 61 ordrer fra produktionslisterne."
 */
export function proposalBasis(plan: Pick<WeekPlan, "orders" | "fileName">): string {
  const n = plan.orders.length;
  const orders = n === 1 ? "1 ordre" : `${n} ordrer`;
  return plan.fileName
    ? `Ud fra ${orders} fra produktionslisterne og 3E-filen ${plan.fileName}.`
    : `Ud fra ${orders} fra produktionslisterne.`;
}

/**
 * The proposal of a week plan, and the week's Monday (yyyy-MM-dd) its days are
 * named from. The one way from a plan to a proposal: the Ugeplan page and the
 * sheet "Batchforslag" both call it, so the same plan gives the same proposal.
 */
export function weekPlanProposal(
  plan: Pick<WeekPlan, "year" | "week" | "orders">,
  rules: BatchRules = BATCH_RULES
): { proposal: BatchProposal; monday: string | null } {
  return {
    proposal: proposeBatches(plan.orders, rules),
    monday: plan.year && plan.week ? mondayOf({ year: plan.year, week: plan.week }) : null,
  };
}
