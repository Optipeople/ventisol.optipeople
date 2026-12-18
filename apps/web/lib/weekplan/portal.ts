// The week plan from what the portal already has: the 3E production lists of
// the delivery week (rpt.week_plan_documents), typed by their opening
// functions, with hours from the calculated times. The 3E database (.MDB) is
// optional on top: it adds what the lists do not print and replaces the
// counts with its exact ones (mergeWeekPlans). Docs: docs/ugeplan.md.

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
  number?: number;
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
 * The portal's plan with the 3E database's on top. An order in both takes
 * everything 3E has (its counts are exact: frames of coupled elements, Scan
 * types, 3E's own hours) and keeps the portal's notes when 3E has no remark.
 * Orders only one of them has are kept as they are.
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
    const bs = carryBsCounts(m.types, p.types);
    orders.push({
      ...m,
      remark: m.remark ?? p.remark,
      customer: m.customer || p.customer,
      // An older 3E export without colours: the list's.
      foil: m.foil ?? p.foil,
      // 3E has no package info: the list's.
      packageInfo: m.packageInfo ?? p.packageInfo ?? null,
      gluedBars: Boolean(m.gluedBars || p.gluedBars),
      // The 3E file does not say which frames are bue/skrå: the lists' BS positions are moved in its counts.
      types: bs.types,
      ...(bs.unplaced > 0 ? { bsUnplaced: bs.unplaced } : {}),
      // An older 3E export without systems or colours: the list's.
      lines: m.lines?.length && m.lines.some((l) => l.colour) ? m.lines : p.lines?.length ? p.lines : m.lines,
      source: "begge",
    });
  }
  for (const m of fromMdb.values()) orders.push({ ...m, source: "3e" });
  orders.sort((a, b) => a.orderNo - b.orderNo);
  return { year: portal.year, week: portal.week, fileName: mdb.fileName, orders };
}

/**
 * 3E's counts with the lists' bue/skrå frames marked. The 3E file does not say
 * which frames are arched or sloped (no column for it is known), the lists do
 * (the BS list). For each type the lists mark as bue/skrå, that many of 3E's
 * frames of the same type (and base, else type alone) are moved to a bue/skrå
 * entry; never more than 3E has. `unplaced` is how many of the lists' bue/skrå
 * frames found no 3E frame of their type (3E typed them otherwise: a Scan type,
 * a coupled element frame by frame); "Om udtrækket" lists them. 3E counts that
 * already carry the mark are kept as they are.
 */
export function carryBsCounts(
  mdbTypes: TypeCount[],
  portalTypes: TypeCount[] | undefined
): { types: TypeCount[]; unplaced: number } {
  if (!portalTypes || mdbTypes.some((t) => t.bs)) return { types: mdbTypes, unplaced: 0 };
  const result = mdbTypes.map((t) => ({ ...t }));
  let unplaced = 0;
  for (const bs of portalTypes.filter((t) => t.bs && t.count > 0)) {
    let left = bs.count;
    const candidates = [
      ...result.filter((t) => t.type === bs.type && t.base === bs.base && !t.bs),
      ...result.filter((t) => t.type === bs.type && t.base !== bs.base && !t.bs),
    ];
    for (const plain of candidates) {
      const moved = Math.min(plain.count, left);
      if (moved === 0) continue;
      plain.count -= moved;
      left -= moved;
      const marked = result.find((t) => t.type === plain.type && t.base === plain.base && t.bs);
      if (marked) marked.count += moved;
      else result.push({ type: plain.type, base: plain.base, count: moved, bs: true });
      if (left === 0) break;
    }
    unplaced += left;
  }
  return { types: result.filter((t) => t.count > 0), unplaced };
}
