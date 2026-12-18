// The week plan from what the portal already has: the 3E production lists of
// the delivery week (rpt.week_plan_documents), typed by their opening
// functions, with hours from the calculated times. The 3E database (.MDB) is
// optional on top: it adds what the lists do not print (mergeWeekPlans). What
// is counted on the positions is the list's whenever the order has a list that
// looks complete; else 3E decides it. Docs: docs/ugeplan.md.

import { withUser, type Claims, type Db } from "@/lib/db";
import { classifyElementType, type ElementTypeRule } from "@/lib/orderdoc/element-types";
import type { OrderPosition } from "@/lib/orderdoc/types";
import { rulesFromConfig } from "@/lib/readmodel/orderinfo";
import { addPlanLine } from "./batches";
import { documentFrameType, hasGluedBars, isFoilColour, joinNoteLines, orderFoil } from "./classify";
import type { PlanLine, TypeCount, WeekPlan, WeekPlanOrder } from "./types";

/** One production list as rpt.week_plan_documents returns it. */
export interface WeekPlanDocument {
  order_no: number;
  header: unknown;
  positions: unknown;
}

interface DocField {
  opening?: string | null;
  frameSize?: string | null;
}

interface DocPosition {
  /** The position number: 1 for "1", and for the sub-positions "1.1" and "1.2" of a coupled element. */
  number?: number;
  /** As printed: "1" or "1.2". Read only when `number` is missing. */
  label?: string;
  quantity?: number | null;
  system?: string | null;
  frameColour?: string | null;
  sashColour?: string | null;
  notes?: string[];
  fields?: DocField[];
  /** On the order's BS list: an arched or sloped element (bue/skrå). rpt.week_plan_documents sets it. */
  bs?: boolean;
}

const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 3)}...` : s);

/**
 * The position number of a list position, the part before the dot of "1.2":
 * `number` as the parser left it, else the leading digits of `label`. Null
 * when neither can be read.
 */
export function positionNumberOf(p: { number?: unknown; label?: unknown }): number | null {
  const n = typeof p.number === "string" && p.number.trim() ? Number(p.number) : p.number;
  if (typeof n === "number" && Number.isInteger(n) && n > 0) return n;
  const fromLabel = typeof p.label === "string" ? /^\s*(\d+)/.exec(p.label) : null;
  const m = fromLabel ? Number(fromLabel[1]) : 0;
  return m > 0 ? m : null;
}

/**
 * The office's initials from the case handler's name on the list: one letter
 * for the first name, one for each later name and each part of a hyphenated
 * one. "Flemming B. Vilhelmsen" is "fbv", "Mai-Britt Undall-Behrend" "mub".
 */
export function initialsOf(name: string | null | undefined): string {
  const words = (name ?? "").split(/[\s.]+/).filter((w) => /^\p{L}/u.test(w));
  if (words.length < 2) return (name ?? "").trim();
  const [first, ...rest] = words;
  const later = rest.flatMap((w) => w.split("-").filter((part) => /^\p{L}/u.test(part)));
  return [first, ...later].map((w) => w[0]).join("").toLowerCase();
}

/**
 * One order from its production list. `secondsByType` is the calculated time
 * of one element per element type (all stations), or null when the role may
 * not see calculated times: then the hours are left empty.
 */
export function orderFromDocument(
  doc: WeekPlanDocument,
  secondsByType: Map<string, number> | null,
  rules: readonly ElementTypeRule[],
  week: number | null
): WeekPlanOrder {
  const header = (doc.header && typeof doc.header === "object" ? doc.header : {}) as {
    customer?: unknown;
    caseHandler?: unknown;
    packageInfo?: unknown;
  };
  const positions = (Array.isArray(doc.positions) ? doc.positions : []) as DocPosition[];

  const counts = new Map<string, TypeCount>();
  const unknown: string[] = [];
  const notes = new Set<string>();
  // Each position's note as one text: "påklæbet sprosse" may wrap between two lines.
  const positionNotes: string[] = [];
  let elements = 0;
  // The distinct position numbers that hold elements: "1.1", "1.2" and "1.3" are one, as in 3E.
  const positionNumbers = new Set<number>();
  // Countable positions whose number cannot be read: each counted as a position of its own.
  let unnumbered = 0;
  let welds = 0;
  let seconds = 0;
  let foiled = 0;
  let plain = 0;
  let coloured = false;
  const lines: PlanLine[] = [];

  for (const p of positions) {
    if (!p || typeof p !== "object") continue;
    const fields = Array.isArray(p.fields) ? p.fields : [];
    const quantity = Math.max(0, Math.round(Number(p.quantity) || 0));
    const system = typeof p.system === "string" ? p.system.trim() || null : null;
    const noteLines = Array.isArray(p.notes) ? p.notes : [];
    for (const n of noteLines) if (typeof n === "string" && n.trim()) notes.add(n.trim());
    positionNotes.push(joinNoteLines(noteLines));
    if (quantity === 0 || fields.length === 0) continue;

    elements += quantity;
    const positionNumber = positionNumberOf(p);
    if (positionNumber === null) unnumbered += 1;
    else positionNumbers.add(positionNumber);
    if (typeof p.frameColour === "string" || typeof p.sashColour === "string") coloured = true;
    if (isFoilColour(p.frameColour) || isFoilColour(p.sashColour)) foiled += quantity;
    else plain += quantity;
    const positionWelds = quantity * (1 + fields.filter((f) => typeof f?.frameSize === "string" && f.frameSize.trim()).length);
    welds += positionWelds;
    const ft = documentFrameType(fields, system);
    // The frame's colour; a foiled sash in a plain frame still makes it foil.
    const colour = [p.frameColour, p.sashColour].find(isFoilColour) ?? [p.frameColour, p.sashColour].find((c) => typeof c === "string" && c.trim());
    addPlanLine(lines, {
      system: system ? cut(system, 100) : null,
      colour: typeof colour === "string" ? cut(colour.trim(), 100) : null,
      // A door as the type columns count it (the leading opening), as the 3E file's lines do.
      door: ft !== null && ["ID", "FD", "TD"].includes(ft.base),
      units: quantity,
      welds: positionWelds,
    });
    if (secondsByType) {
      const typeId = classifyElementType(
        { fields: fields.map((f) => ({ opening: f?.opening ?? null })) as unknown as OrderPosition["fields"] },
        rules
      );
      seconds += quantity * (secondsByType.get(typeId) ?? 0);
    }

    if (!ft) {
      unknown.push(cut(`Pos. ${p.number ?? "?"}: ${fields.map((f) => f?.opening ?? "").join(" / ") || "uden åbningsfunktion"}`, 200));
      continue;
    }
    // A bue/skrå frame keeps its type (Kontor counts it there) but is counted apart for BKS and Kim.
    const bs = p.bs === true;
    const key = `${ft.type}|${ft.base}|${bs ? "bs" : ""}`;
    const entry = counts.get(key) ?? { type: ft.type, base: ft.base, count: 0, ...(bs ? { bs: true } : {}) };
    entry.count += quantity;
    counts.set(key, entry);
  }

  const customerLines = Array.isArray(header.customer) ? header.customer : [];
  const handler = typeof header.caseHandler === "string" ? header.caseHandler : null;
  const remark = [...notes].join(". ");
  const packageInfo = typeof header.packageInfo === "string" ? header.packageInfo.trim() : "";
  return {
    orderNo: doc.order_no,
    customer: cut(typeof customerLines[0] === "string" ? customerLines[0].trim() : "", 200),
    responsible: cut(initialsOf(handler), 100),
    amount: null,
    remark: remark ? cut(remark, 2000) : null,
    foilApproved: false,
    foil: coloured ? orderFoil(foiled, plain) : null,
    htm: null,
    freeFields: {},
    hours: secondsByType ? Math.round((seconds / 3600) * 10) / 10 : null,
    batches: [],
    freight: null,
    packageInfo: packageInfo ? cut(packageInfo, 500) : null,
    gluedBars: hasGluedBars(positionNotes),
    types: [...counts.values()],
    elements,
    welds,
    week,
    unknown: [...new Set(unknown)].slice(0, 500),
    looseParts: 0,
    positions: positionNumbers.size + unnumbered,
    source: "portal",
    lines: lines.slice(0, 500),
  };
}

/** The production lists of week `week` of `year`, as a plan. */
export async function portalWeekPlan(db: Db, year: number, week: number): Promise<WeekPlan> {
  const docs = await db.query<WeekPlanDocument>(
    "select order_no, header, positions from rpt.week_plan_documents($1::integer, $2::integer)",
    [year, week]
  );
  const typeRows = await db.query<{ id: string; recognition: unknown; active: boolean }>(
    "select id, recognition, active from config.element_types order by sort_order, id"
  );
  // RLS shows the calculated times to admin, ledelse and planner only; for a viewer this is empty.
  const times = await db.query<{ element_type_id: string; seconds: number }>(
    "select element_type_id, sum(seconds) as seconds from config.calculated_times group by element_type_id"
  );
  const secondsByType = times.length > 0 ? new Map(times.map((t) => [t.element_type_id, Number(t.seconds)])) : null;
  const rules = rulesFromConfig(typeRows);
  const yyww = (year - 2000) * 100 + week;
  const orders = docs.map((d) => orderFromDocument(d, secondsByType, rules, yyww)).sort((a, b) => a.orderNo - b.orderNo);
  return { year, week, fileName: null, orders };
}

/**
 * The plan of a week as the page and the workbook use it: the production
 * lists, with the 3E file's plan on top when there is one. Without a file it
 * is portalWeekPlan as is, so a plain download holds what the page shows.
 */
export async function weekPlanFor(db: Db, year: number, week: number, mdb: WeekPlan | null = null): Promise<WeekPlan> {
  return mergeWeekPlans(await portalWeekPlan(db, year, week), mdb);
}

/** weekPlanFor without a 3E file, as the signed-in user, for the page. */
export function loadPortalWeekPlan(claims: Claims, year: number, week: number): Promise<WeekPlan> {
  return withUser(claims, (db) => weekPlanFor(db, year, week));
}

/**
 * The portal's plan with the 3E database's on top. An order in both is merged
 * by mergeOrder: the list decides what is counted on the positions (unless it
 * looks incomplete), 3E the rest. Orders only one of them has are kept as
 * they are, so 3E is the whole source for an order without a list.
 */
export function mergeWeekPlans(portal: WeekPlan, mdb: WeekPlan | null): WeekPlan {
  if (!mdb) return portal;
  const fromMdb = new Map(mdb.orders.map((o) => [o.orderNo, o]));
  const orders: WeekPlanOrder[] = [];
  for (const p of portal.orders) {
    const m = fromMdb.get(p.orderNo);
    if (!m) {
      orders.push(p);
      continue;
    }
    fromMdb.delete(p.orderNo);
    orders.push(mergeOrder(p, m));
  }
  for (const m of fromMdb.values()) orders.push({ ...m, source: "3e" });
  orders.sort((a, b) => a.orderNo - b.orderNo);
  return { year: portal.year, week: portal.week, fileName: mdb.fileName, orders };
}

/**
 * True when the 3E file has more element positions than the order's list.
 * Both sides count the same thing: 3E one per position however many frames
 * it holds, the list its distinct position numbers. A coupled element is a
 * sub-position per frame on the list ("1.1", "1.2", "1.3" for one 3E
 * position split in three: one number; "1.1" and "2.2" for two 3E positions
 * coupled to each other: two numbers). So a complete list has as many
 * positions as 3E, and a higher 3E count means the list lacks positions,
 * also when it has more sub-positions than 3E has positions. Typically only
 * one of the order's two lists is parsed so far (the BS list alone, covering
 * position 2 of 3), or the order grew after the list was printed. An order
 * whose every position is bue/skrå has the same count in both and is not
 * caught. A list position whose number cannot be read counts as a position
 * of its own (`orderFromDocument`), which leans towards the list deciding.
 * False when either side came without a position count.
 */
export function listLooksIncomplete(
  list: Pick<WeekPlanOrder, "positions">,
  mdb: Pick<WeekPlanOrder, "positions">
): boolean {
  return list.positions !== undefined && mdb.positions !== undefined && mdb.positions > list.positions;
}

/**
 * One order that has both a production list (`p`) and a row in the 3E file
 * (`m`). The list decides everything derived from its positions: the element
 * types with their bue/skrå marks, the element count, the welds, the foil
 * read from the colours, the positions without a known type and the batch
 * lines. Every live list position carries a system, which a 3E position may
 * lack (then "Topstyret" in 70 mm Industri came out as TS, not DK), and only
 * the lists know bue/skrå.
 *
 * 3E decides the rest. Only it has amount, batch numbers, freight, foil
 * approval, HTM, the free fields, its week and its loose panels. It also wins
 * where both have a value: the hours (its own Σ Stück × PosZeit, not made
 * from the type counts), the customer, the handler's initials and the remark
 * (free field 6). Where 3E's is empty the list's is used: no remark, a blank
 * handler, hours 0 (an export without PosZeit).
 *
 * Both count every frame of a coupled element (the list prints a sub-position
 * with Antal 1 per frame), so the two element counts agree on an unchanged,
 * completely read order. 3E's is kept in `elements3e` for "Om udtrækket" to
 * name the orders where they differ.
 *
 * The list does not decide when it has no countable position (not parsed
 * yet) or when 3E has more positions than it (`listLooksIncomplete`): its
 * types would cover part of the order under 3E's hours and amount for all of
 * it. Then the position figures are 3E's, as for an order without a list,
 * and `countedBy3e` says so with the two position counts.
 *
 * Foil: the list's answer stands whenever it decides and read a colour, also
 * when the answer is "none" (null). 3E's is used only when the list read no
 * colour, so the sheets cannot say foil where the batch lines have none.
 */
export function mergeOrder(p: WeekPlanOrder, m: WeekPlanOrder): WeekPlanOrder {
  const listDecides = p.elements > 0 && !listLooksIncomplete(p, m);
  const counted = listDecides ? p : m;
  const listReadColours = listDecides && (p.lines ?? []).some((l) => l.colour !== null);
  return {
    orderNo: p.orderNo,
    // In both, 3E's first; the list's when 3E's is empty.
    customer: m.customer || p.customer,
    responsible: m.responsible || p.responsible,
    remark: m.remark ?? p.remark,
    // 3E's own hours; an export without PosZeit gives 0, then the list's calculated time (null for a viewer).
    hours: m.hours || (p.hours ?? m.hours),
    // 3E has no package info: the list's.
    packageInfo: m.packageInfo ?? p.packageInfo ?? null,
    // "Påklæbet sprosse" in either: the list's position notes, 3E's free field 6 and position texts.
    gluedBars: Boolean(m.gluedBars || p.gluedBars),
    // Only 3E has these.
    amount: m.amount,
    foilApproved: m.foilApproved,
    htm: m.htm,
    freeFields: m.freeFields,
    batches: m.batches,
    freight: m.freight,
    week: m.week,
    looseParts: m.looseParts,
    // Counted on the positions: the list's when it decides, else 3E's.
    types: counted.types,
    elements: counted.elements,
    welds: counted.welds,
    unknown: counted.unknown,
    positions: counted.positions,
    foil: listReadColours ? p.foil : (m.foil ?? p.foil),
    lines: counted.lines?.length ? counted.lines : m.lines,
    ...(listDecides
      ? { elements3e: m.elements }
      : { countedBy3e: { listPositions: p.positions ?? 0, positions3e: m.positions ?? null } }),
    source: "begge",
  };
}
