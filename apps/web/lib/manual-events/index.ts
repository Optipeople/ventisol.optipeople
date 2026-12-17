// Manual order events (app.order_manual_events): "Markér som pakket",
// "Annullér" and "Flyt position" on the order list and the order page.
//
// Every read and write runs as the user (withUser), so row level security is
// the real check: any portal role reads, admin, ledelse and planner write, and
// only as themselves. A write and its audit row share a transaction. The
// caller re-derives the order afterwards (applyManualEventChanges in
// lib/readmodel): that is what moves the order in every report and on the
// station screens. Raw scans are never touched.

import { z } from "zod";
import { withService, withUser, type Claims, type Db } from "@/lib/db";
import { STEP_LABELS, type StepKey } from "@/lib/derive/types";
import { audit } from "@/lib/portal/audit";
import { fail, Refused, runWrite, type ActionResult } from "@/lib/settings/result";
import {
  MANUAL_NOTE_MAX,
  moveTargetValue,
  NO_MANUAL_STATE,
  parseMoveTarget,
  type ManualEventKind,
  type ManualEventView,
  type MoveTarget,
  type OrderManualState,
} from "./labels";

export * from "./labels";

/** Machine stations (config.stations 901+) and the step a move there puts the order in. */
const MACHINE_STATION_STEPS: Readonly<Record<number, StepKey>> = { 901: "schirmer", 902: "kmw", 904: "buffer" };

/**
 * The choices of "Flyt position", in floor order: the machines (as their
 * steps), every active assembly and packing station, and "Venter før pakning".
 */
export async function moveTargetsOn(db: Db): Promise<MoveTarget[]> {
  const stations = await db.query<{ station_no: number; name: string; kind: string }>(
    `select station_no, name, kind from config.stations where active order by sort_order, station_no`
  );
  const out: MoveTarget[] = [];
  const seen = new Set<string>();
  const add = (step: StepKey, stationNo: number | null, label: string) => {
    const value = moveTargetValue(step, stationNo);
    if (seen.has(value)) return;
    seen.add(value);
    out.push({ value, label, step, stationNo });
  };
  // The machines first, by their own names when set up.
  for (const no of [901, 902, 904]) {
    const s = stations.find((r) => r.station_no === no);
    add(MACHINE_STATION_STEPS[no], null, s?.name ?? STEP_LABELS[MACHINE_STATION_STEPS[no]]);
  }
  for (const s of stations) {
    if (s.kind === "assembly") add("assembly", s.station_no, s.name);
  }
  add("wait_packing", null, STEP_LABELS.wait_packing);
  for (const s of stations) {
    if (s.kind === "packing") add("packing", s.station_no, s.name);
  }
  return out;
}

export function listMoveTargets(claims: Claims): Promise<MoveTarget[]> {
  return withUser(claims, moveTargetsOn);
}

function targetLabel(targets: ReadonlyArray<MoveTarget>, step: StepKey | null, stationNo: number | null): string | null {
  if (step == null) return null;
  const hit = targets.find((t) => t.value === moveTargetValue(step, stationNo));
  if (hit) return hit.label;
  return stationNo != null ? `Station nr. ${stationNo}` : STEP_LABELS[step];
}

interface EventRaw {
  id: string | number;
  order_no: number;
  kind: ManualEventKind;
  step: StepKey | null;
  station_no: number | null;
  note: string | null;
  created_at: Date;
  created_by_name: string | null;
  /** moved: the read model has it in effect (no scan came after it). */
  in_effect: boolean;
}

/**
 * The standing manual state of these orders: the latest packed or cancelled
 * mark, and the latest move while it is in effect. Orders with none are left
 * out of the map.
 */
export async function manualStatesOn(db: Db, orderNos: number[]): Promise<Map<number, OrderManualState>> {
  const out = new Map<number, OrderManualState>();
  const list = [...new Set(orderNos)].filter((n) => Number.isInteger(n));
  if (list.length === 0) return out;
  const rows = await db.query<EventRaw>(
    `select e.id, e.order_no, e.kind, e.step, e.station_no, e.note, e.created_at, e.created_by_name,
            coalesce(o.manual_move_at = date_trunc('milliseconds', e.created_at), false) as in_effect
       from app.order_manual_events e
       left join core.orders o on o.order_no = e.order_no
      where e.order_no = any($1::int[]) and e.undone_at is null
      order by e.created_at, e.id`,
    [list]
  );
  if (rows.length === 0) return out;
  const targets = rows.some((r) => r.kind === "moved") ? await moveTargetsOn(db) : [];
  for (const r of rows) {
    const view: ManualEventView = {
      id: String(r.id),
      orderNo: r.order_no,
      kind: r.kind,
      step: r.step,
      stationNo: r.station_no,
      targetLabel: targetLabel(targets, r.step, r.station_no),
      note: r.note,
      createdAt: r.created_at.toISOString(),
      createdByName: r.created_by_name,
    };
    const state = { ...(out.get(r.order_no) ?? NO_MANUAL_STATE) };
    // Oldest first, so the latest of each wins.
    if (r.kind === "moved") state.move = r.in_effect ? view : null;
    else state.status = view;
    out.set(r.order_no, state);
  }
  return out;
}

export function getManualStates(claims: Claims, orderNos: number[]): Promise<Map<number, OrderManualState>> {
  return withUser(claims, (db) => manualStatesOn(db, orderNos));
}

const orderNo = z.number().int().min(1000).max(99_999_999);
const note = z
  .string()
  .trim()
  .max(MANUAL_NOTE_MAX, `Højst ${MANUAL_NOTE_MAX} tegn.`)
  .transform((v) => (v === "" ? null : v))
  .nullable()
  .optional();

export const setManualEventInput = z.object({
  orderNo,
  kind: z.enum(["packed", "cancelled", "moved"]),
  /** moved: a MoveTarget value ("kmw", "assembly:70"). */
  target: z.string().max(40).optional(),
  note,
});

const UNKNOWN_ORDER = "Ordren findes ikke.";
const UNKNOWN_TARGET = "Vælg en gyldig position.";

/**
 * Sets one manual event as the user. `userName` is stored beside the user id
 * for "who" on the order page (other users' portal rows are not readable).
 * Answers the order number to re-derive.
 */
export async function setManualEvent(
  claims: Claims,
  input: z.input<typeof setManualEventInput>,
  userName: string | null
): Promise<ActionResult & { orderNo?: number }> {
  const parsed = setManualEventInput.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Ugyldige oplysninger.");
  const p = parsed.data;
  // A known order: in core.orders, or on a 3E production list. Two index
  // lookups as the service (raw.* has no grant to users). Not the access
  // check: row level security on the insert below is. Going through
  // rpt.orders_all instead built the whole order list (every list's JSON) on
  // each click.
  const known = await withService((db) =>
    db.query<{ ok: boolean }>(
      `select exists (select 1 from core.orders where order_no = $1)
              or exists (select 1 from raw.order_documents where order_no = $1) as ok`,
      [p.orderNo]
    )
  );
  if (!known[0]?.ok) return fail(UNKNOWN_ORDER);
  const result = await runWrite(claims, async (db) => {
    let step: StepKey | null = null;
    let stationNo: number | null = null;
    if (p.kind === "moved") {
      const target = p.target ? parseMoveTarget(p.target) : null;
      const targets = await moveTargetsOn(db);
      if (!target || !targets.some((t) => t.value === moveTargetValue(target.step, target.stationNo))) {
        throw new Refused(fail(UNKNOWN_TARGET));
      }
      step = target.step;
      stationNo = target.stationNo;
    }
    const rows = await db.query<{ id: string | number }>(
      `insert into app.order_manual_events (order_no, kind, step, station_no, note, created_by, created_by_name)
       values ($1, $2, $3, $4, $5, app.current_user_id(), $6)
       returning id`,
      [p.orderNo, p.kind, step, stationNo, p.note ?? null, userName]
    );
    await audit(db, "order.manual_event_set", String(p.orderNo), {
      id: String(rows[0]?.id),
      kind: p.kind,
      step,
      stationNo,
      note: p.note ?? null,
    });
    return { ok: true };
  });
  return result.ok ? { ...result, orderNo: p.orderNo } : result;
}

/** Undoes one standing manual event as the user. Answers the order number to re-derive. */
export async function undoManualEvent(
  claims: Claims,
  id: string,
  userName: string | null
): Promise<ActionResult & { orderNo?: number }> {
  if (typeof id !== "string" || !/^\d{1,18}$/.test(id)) return fail("Ugyldig markering.");
  let orderNoOut: number | undefined;
  const result = await runWrite(claims, async (db) => {
    const rows = await db.query<{ order_no: number; kind: string }>(
      `update app.order_manual_events
          set undone_at = now(), undone_by = app.current_user_id(), undone_by_name = $2
        where id = $1::bigint and undone_at is null
        returning order_no, kind`,
      [id, userName]
    );
    const row = rows[0];
    if (!row) throw new Refused(fail("Markeringen er allerede fjernet, eller du har ikke rettigheder til det."));
    orderNoOut = row.order_no;
    await audit(db, "order.manual_event_undone", String(row.order_no), { id, kind: row.kind });
    return { ok: true };
  });
  return result.ok ? { ...result, orderNo: orderNoOut } : result;
}
