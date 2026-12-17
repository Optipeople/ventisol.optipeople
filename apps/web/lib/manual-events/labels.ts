// Manual order events: kinds, move targets and Danish texts. Pure, safe in
// client components. The data layer is lib/manual-events/index.ts; what
// derive makes of the events is in docs/read-model.md §4, Manual events.

import type { ManualEventKind, StepKey } from "@/lib/derive/types";

export type { ManualEventKind };

export const MANUAL_KINDS: ReadonlyArray<ManualEventKind> = ["packed", "cancelled", "moved"];

/** The badge while the event stands. */
export const MANUAL_BADGES: Readonly<Record<ManualEventKind, string>> = {
  packed: "Manuelt pakket",
  cancelled: "Annulleret",
  moved: "Manuelt flyttet",
};

/** The button or menu entry that sets it. */
export const MANUAL_ACTIONS: Readonly<Record<ManualEventKind, string>> = {
  packed: "Markér som pakket",
  cancelled: "Annullér",
  moved: "Flyt position",
};

/** One standing manual event, as the portal shows it. */
export interface ManualEventView {
  id: string;
  orderNo: number;
  kind: ManualEventKind;
  step: StepKey | null;
  stationNo: number | null;
  /** "Station 70", "KMW Svejser": what the move names. Null for packed and cancelled. */
  targetLabel: string | null;
  note: string | null;
  /** ISO. */
  createdAt: string;
  createdByName: string | null;
}

/** What an order's manual badges and undo buttons show. */
export interface OrderManualState {
  /** The standing packed or cancelled mark. */
  status: ManualEventView | null;
  /** The standing move, only while no scan came after it (it is in effect). */
  move: ManualEventView | null;
}

export const NO_MANUAL_STATE: OrderManualState = { status: null, move: null };

/** One choice of "Flyt position": a route step, and a station when the step has one. */
export interface MoveTarget {
  /** "kmw" or "assembly:70": the value of the select. */
  value: string;
  label: string;
  step: StepKey;
  stationNo: number | null;
}

export function moveTargetValue(step: StepKey, stationNo: number | null): string {
  return stationNo == null ? step : `${step}:${stationNo}`;
}

/** The step and station of a select value, or null when it is not one. */
export function parseMoveTarget(value: string): { step: StepKey; stationNo: number | null } | null {
  const m = /^(schirmer|wait_kmw|kmw|buffer|assembly|wait_packing|packing)(?::(\d{1,6}))?$/.exec(value);
  if (!m) return null;
  return { step: m[1] as StepKey, stationNo: m[2] != null ? Number(m[2]) : null };
}

export const MANUAL_NOTE_MAX = 500;
