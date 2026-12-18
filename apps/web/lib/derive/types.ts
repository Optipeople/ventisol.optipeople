// Inputs, parameters and output rows of the derive layer.
//
// Output rows are JSON friendly and map 1:1 onto the core.* tables of
// supabase/migrations/20261116110000_core.sql: camelCase here, snake_case
// there (see rows.ts for the mechanical conversion). Timestamps are ISO 8601
// UTC strings, durations whole seconds, unknown is null (never 0).
//
// The definitions behind every field are in docs/read-model.md.

import type { EndEvent } from "@/lib/scans";

/** ISO 8601 UTC instant, e.g. "2026-10-21T06:00:00.000Z". */
export type Iso = string;
/** Europe/Copenhagen calendar day, yyyy-MM-dd. */
export type LocalDay = string;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** One line of the 3E production list, as lib/orderdoc will deliver it. */
export interface ExpectedElement {
  position: number;
  /** 1 (or left out) is the position itself, as on the label. */
  subPosition?: number | null;
  /** Pieces of this position the order holds. */
  quantity: number;
  elementTypeId: string | null;
  system?: string | null;
  widthMm?: number | null;
  heightMm?: number | null;
}

/** What the 3E document says about an order. Null when no document is known. */
export interface OrderInfo {
  orderNo: number;
  customer?: string | null;
  caseName?: string | null;
  deliveryAddress?: string | null;
  /** Lev. uge, ISO week number. */
  deliveryWeek: number | null;
  /** Left out: the year whose week lies nearest the order's first scan. */
  deliveryYear?: number | null;
  expectedElements: ExpectedElement[];
}

/** One shift block in Europe/Copenhagen wall clock, "HH:MM" to "HH:MM", same day. */
export interface ShiftBlock {
  start: string;
  end: string;
}

/**
 * Working time. Maps onto config.calendar_shifts and
 * config.calendar_closed_days. A break is modelled as two blocks.
 */
export interface WorkCalendar {
  /** ISO weekday (1 Monday to 7 Sunday) to its shift blocks. Missing: closed. */
  shifts: Record<number, ShiftBlock[]>;
  /** Closed days (holidays), yyyy-MM-dd. */
  closedDays: string[];
}

/** Typical times for the forecast: the route in floor order. */
export interface TypicalStation {
  stationNo: number;
  kind: StationKind;
  /** Typical seconds per piece here, any type. Null: not known. */
  seconds: number | null;
  /** Typical seconds per piece per element type; wins over `seconds`. */
  secondsByType?: Record<string, number>;
  /** Share of elements that pass this station, 0 to 1. Default 1. */
  share?: number;
}

export interface TypicalTimes {
  stations: TypicalStation[];
  /** Typical wait from the last assembly Out to the first packing In. */
  waitBeforePackingSeconds: number | null;
}

/** Every rule Ventisol may want changed. Defaults in DEFAULT_PARAMS. */
export interface DeriveParams {
  /** An In with no Out is in progress for this long, then a missing scan-out. */
  staleOpenSeconds: number;
  /**
   * Without a 3E document: seconds with no scan on the order before "every
   * element seen is packed" is taken to mean the order is packed.
   */
  packedQuietSeconds: number;
  /** Weeks added to Lev. uge to get the target week (-1: the week before). */
  onTimeWeekOffset: number;
  /** Days after the end of the target week before an order is late. */
  onTimeGraceDays: number;
  /** Assumed Schirmer time per order, shown as "antaget". Null: not shown. */
  schirmerAssumedSeconds: number | null;
  /** In-shift gaps shorter than this are not stored on station_day_facts. */
  gapFloorSeconds: number;
  /** Count the shift time before a station's first scan of the day as idle. */
  standstillCountBeforeFirstScan: boolean;
  /** Count the shift time after a station's last scan of the day as idle. */
  standstillCountAfterLastScan: boolean;
}

export const DEFAULT_PARAMS: DeriveParams = {
  staleOpenSeconds: 36 * 3600,
  packedQuietSeconds: 12 * 3600,
  onTimeWeekOffset: 0,
  onTimeGraceDays: 0,
  schirmerAssumedSeconds: null,
  gapFloorSeconds: 300,
  standstillCountBeforeFirstScan: false,
  standstillCountAfterLastScan: true,
};

export interface DeriveContext {
  /** The moment the facts are computed for, epoch ms. Never read from the clock here. */
  now: number;
  calendar: WorkCalendar;
  params?: Partial<DeriveParams>;
  /** "Max i gang" per station number (config.stations.max_open). A station not listed has 1. */
  maxOpen?: Readonly<Record<number, number>>;
  /**
   * Per station number: the starts (epoch ms) of the Ins still open on orders
   * that are NOT in the scans handed in. A station has at most its "Max i
   * gang" elements in progress, so an open In with that many later open Ins
   * at its station, these included, is a missing scan-out. Not needed when
   * all scans are given.
   */
  otherOpenInsByStation?: Record<number, number[]>;
  /** Typical times for the forecast. Left out: no forecast. */
  typical?: TypicalTimes | null;
  /**
   * The machine events (core.machine_events) of the orders handed in: steps 1
   * to 4 (docs/machine-data.md §4). Only the kinds an order's route reads
   * matter (Schirmer parts, KMW welding and corner cleaning runs, buffer
   * runs); others are ignored. An order with machine events and no scans is
   * derived too. Orders below MIN_REAL_ORDER_NO are test data and ignored.
   * A Schirmer part says which label came before it on the machine
   * (`previousAt`); without it, the latest earlier Schirmer label in this
   * list is used, so then hand in the labels of the other orders too.
   */
  machineEvents?: OrderMachineEvent[];
  /**
   * The standing (not undone) manual events of the orders handed in
   * (app.order_manual_events). An order with a manual event and no scan or
   * machine event is derived too.
   */
  manualEvents?: ManualOrderEvent[];
}

// ---------------------------------------------------------------------------
// Manual events (app.order_manual_events)
// ---------------------------------------------------------------------------

/**
 * packed: "Markér som pakket". cancelled: "Annullér". moved: "Flyt position",
 * as if the order was scanned in at that step or station at that time.
 */
export type ManualEventKind = "packed" | "cancelled" | "moved";

/** One portal user's correction of an order. Raw scans are never changed. */
export interface ManualOrderEvent {
  orderNo: number;
  kind: ManualEventKind;
  /** When it was set, epoch ms. */
  at: number;
  /** moved only: the step the order is put in. */
  step?: StepKey | null;
  /** moved only: the station, when the step has one (Station 70). */
  stationNo?: number | null;
}

// ---------------------------------------------------------------------------
// Machines (docs/machine-data.md)
// ---------------------------------------------------------------------------

/** Order numbers below this are machine test data: kept as events, never attached to an order. */
export const MIN_REAL_ORDER_NO = 1000;

/**
 * KMW frame data (raw.kmw_frames) starts here. An order cut at Schirmer before
 * it was welded without a frame record, so with no scan its wait for KMW has no
 * known end: derive leaves its step unknown instead of Venter før KMW.
 */
export const KMW_DATA_START = Date.parse("2026-12-01T00:00:00Z");

/**
 * Data before this (around go-live) is not trusted: an order whose last
 * activity is older is unknown, not stuck. A fixed date, not rolling.
 */
export const RELIABLE_DATA_FROM = Date.parse("2026-12-03T00:00:00Z");

export type MachineName = "schirmer" | "kmw_welding" | "kmw_corner_cleaning" | "buffer";
export type MachineEventType = "part" | "run" | "running" | "stopped" | "stop" | "fill_level" | "counter_hour";
/** config.stations.kind of a machine station. */
export type MachineStationKind = "machine" | "buffer";

/** core.machine_events without its identity and synced_at: one event or run from a machine. */
export interface MachineEventRow {
  machine: MachineName;
  /** The config.stations row of the machine. Null when none is set up. */
  stationNo: number | null;
  eventType: MachineEventType;
  eventAt: Iso;
  /** The end of a run or a period. Null for a moment, and while open. */
  endedAt: Iso | null;
  durationSeconds: number | null;
  orderNo: number | null;
  barcode: string | null;
  batchId: string | null;
  value: number | null;
  /** Unique: `sp:<part_id>`, `kf:<frame_key>`, ... (docs/machine-data.md §3). */
  sourceId: string;
  payload: Record<string, unknown> | null;
}

/** What the order route reads of a machine event. */
export type OrderMachineEvent = Pick<
  MachineEventRow,
  "machine" | "eventType" | "eventAt" | "endedAt" | "orderNo" | "barcode"
> & {
  /**
   * A Schirmer part only: the label printed before this one on the machine,
   * whatever its order (its cut is counted back to it, docs/machine-data.md
   * §4). Null: none known. Left out: derive looks among the events handed in.
   */
  previousAt?: Iso | null;
};

// ---------------------------------------------------------------------------
// Shared vocab
// ---------------------------------------------------------------------------

export type StationKind = "assembly" | "packing";

/**
 * done: a pass with its Out. open: in progress. missing_out: an In that never
 * got its Out. paused: on pause at the station now (a PAUSE card); the pass
 * before it is done. missing_out and paused count in no time and no count.
 */
export type IntervalStatus = "done" | "open" | "missing_out" | "paused";

/** A pass that counts in time and counts: done or open, not missing_out or paused. */
export function isCounted(iv: { status: IntervalStatus }): boolean {
  return iv.status === "done" || iv.status === "open";
}
/** stale: older than staleOpenSeconds. superseded: a later In took the station (or the element). */
export type MissingReason = "stale" | "superseded";

export const STEP_KEYS = [
  "schirmer",
  "wait_kmw",
  "kmw",
  "buffer",
  "assembly",
  "wait_packing",
  "packing",
] as const;
export type StepKey = (typeof STEP_KEYS)[number];

export type StepKind = "work" | "wait";
/** scans: measured from scans. machine: from a connector. assumed: a setting. none: no data yet. */
export type StepSource = "scans" | "machine" | "assumed" | "none";

export const STEP_KIND: Record<StepKey, StepKind> = {
  schirmer: "work",
  wait_kmw: "wait",
  kmw: "work",
  buffer: "wait",
  assembly: "work",
  wait_packing: "wait",
  packing: "work",
};

/** Danish labels as the deck shows them. */
export const STEP_LABELS: Record<StepKey, string> = {
  schirmer: "Schirmer",
  wait_kmw: "Venter før KMW",
  kmw: "KMW-anlægget",
  buffer: "Buffer",
  assembly: "Montage",
  wait_packing: "Venter før pakning",
  packing: "Pakning",
};

/** cancelled: only by a manual event ("Annullér"); not produced, in no list. */
export type OrderStatus = "in_progress" | "packed" | "cancelled";

// ---------------------------------------------------------------------------
// Rows (core.*)
// ---------------------------------------------------------------------------

export interface MissingElement {
  position: number;
  subPosition: number;
  expected: number;
  seen: number;
  packed: number;
  /**
   * Checked out at a Pakning station (docs/plan-packing-checklist.md §4): a
   * standing check-out, not undone and not back at assembly since. Missing on
   * rows written before the checklist (read as 0).
   */
  checkedOut: number;
}

/** core.orders: one row per order, identity and facts together. */
export interface OrderRow {
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  deliveryAddress: string | null;
  deliveryYear: number | null;
  deliveryWeek: number | null;
  /** The first instant that is too late. Null without a delivery week. */
  dueAt: Iso | null;
  status: OrderStatus;
  /**
   * How "packed" was decided: the 3E element list, or the scans alone; checklist
   * when, on top of the list, every expected element is checked out at a
   * Pakning station. manual: only a manual "packed" event says so (packedAt
   * is then the last recorded activity, or the event's time when there is
   * none; lead time and on time stay unknown). Null while not packed.
   */
  packedSource: "document" | "scans" | "checklist" | "manual" | null;
  /** The latest standing manual packed or cancelled event, or null. */
  manualStatus: "packed" | "cancelled" | null;
  /**
   * A manual move ("Flyt position") later than every scan and machine event:
   * its time. currentStep is then its step. Null when none, or a real scan
   * came after it.
   */
  manualMoveAt: Iso | null;
  /** That move's station, when it named one (also in currentStationNos). */
  manualMoveStationNo: number | null;
  /** Where the expected element count comes from. scans: no document, so only what was seen. */
  expectedSource: "document" | "scans";
  /** From the document. Null without one. */
  elementsExpected: number | null;
  elementsSeen: number;
  elementsAssembled: number;
  elementsPacked: number;
  /**
   * Elements with a standing check-out at a Pakning station (ElementRow.checkedOutAt).
   * With a document only expected ones, at most Antal per position: "12 af 18 tjekket ud".
   */
  elementsCheckedOut: number;
  /** Document positions not fully packed (or, once checked out at all, not fully checked out) yet. Null without a document. */
  missingElements: MissingElement[] | null;
  /**
   * First and last scan. An order with machine events and no scan yet: its
   * first and last machine event (so the in-progress lists and the clock
   * refresh, which go by last_scan_at, see it).
   */
  firstScanAt: Iso;
  lastScanAt: Iso;
  /**
   * Where lead time starts: the first scan (or a start put back from
   * DurationSec), or the first machine event when that is earlier (startSource machine).
   */
  startAt: Iso;
  startSource: "first_scan" | "machine";
  packedAt: Iso | null;
  startLocalDay: LocalDay;
  packedLocalDay: LocalDay | null;
  /** Start to packed. Null until packed. */
  leadSeconds: number | null;
  leadWorkingSeconds: number | null;
  /** Start to packed, or to computedAt while in progress. */
  elapsedSeconds: number;
  elapsedWorkingSeconds: number;
  /** Time when at least one element was at a station. workSeconds + waitSeconds = elapsedSeconds. */
  workSeconds: number;
  workWorkingSeconds: number;
  waitSeconds: number;
  waitWorkingSeconds: number;
  /** Sum of every pass (two elements at once count twice): the "time per order" of the station screen. */
  touchSeconds: number;
  reworkCount: number;
  missingScanOutCount: number;
  openCount: number;
  /** Packed before dueAt. Null until packed or without a delivery week. */
  onTime: boolean | null;
  /** In progress only: the step the order is in at computedAt. */
  currentStep: StepKey | null;
  /** In progress only: stations with an element of the order on them now (in progress or on pause). */
  currentStationNos: number[];
  /**
   * Those of currentStationNos where the order's elements are all on pause
   * (a PAUSE card), none in progress: "Station 30 (pause)".
   */
  pausedStationNos: number[];
  /** Estimate. Null when packed or without typical times. */
  forecastReadyAt: Iso | null;
  forecastRemainingSeconds: number | null;
  forecastBasis: "document" | "seen_elements" | null;
  /** In progress with a due time: already late, or the forecast lands after it. */
  atRisk: boolean | null;
  computedAt: Iso;
}

/** core.elements: one row per barcode seen in a scan. */
export interface ElementRow {
  barcode: string;
  orderNo: number;
  position: number | null;
  subPosition: number | null;
  piece: number | null;
  elementTypeId: string | null;
  /** Its position is on the 3E list. Null without a document. */
  inDocument: boolean | null;
  system: string | null;
  widthMm: number | null;
  heightMm: number | null;
  firstScanAt: Iso;
  lastScanAt: Iso;
  /** Station numbers in the order visited, one entry per pass. */
  stationPath: number[];
  /** First start to last end of its passes (to computedAt while one is open). */
  totalSeconds: number | null;
  totalWorkingSeconds: number | null;
  /** Sum of its passes. */
  touchSeconds: number;
  reworkCount: number;
  missingScanOutCount: number;
  inProgress: boolean;
  currentStationNo: number | null;
  assembledAt: Iso | null;
  packedAt: Iso | null;
  /**
   * Its standing check-out at a Pakning station: the latest one not undone,
   * null if none or if it was scanned in at an assembly station since (rework).
   */
  checkedOutAt: Iso | null;
}

/** core.station_intervals: one element at one station, In to Out. */
export interface StationIntervalRow {
  /** The In scan's id, or the Out scan's when the In is missing. */
  intervalId: string;
  orderNo: number;
  barcode: string;
  /** 0 when the scan carried no station number. */
  stationNo: number;
  /** Station name at scan time. */
  station: string;
  stationKind: StationKind;
  /** 1 for the first pass, 2+ for rework. Null on a missing scan-out. */
  visit: number | null;
  isRework: boolean;
  status: IntervalStatus;
  missingReason: MissingReason | null;
  startAt: Iso;
  /** Null while open and on a missing scan-out. */
  endAt: Iso | null;
  /** The In is missing: the start was put back from the Out's DurationSec. */
  startEstimated: boolean;
  durationSeconds: number | null;
  durationWorkingSeconds: number | null;
  /**
   * Split time (docs/read-model.md §2): the pass's share of its station's time
   * when several elements were on it at once; the whole time when alone. Up to
   * now while open, null on a missing scan-out. Set by the station-day rebuild
   * (it needs the other orders' passes): null when an order is derived.
   */
  allocatedSeconds: number | null;
  allocatedWorkingSeconds: number | null;
  /** Time since the element's previous Out, at any station. Null on its first pass. */
  waitBeforeSeconds: number | null;
  waitBeforeWorkingSeconds: number | null;
  elementTypeId: string | null;
  /** The day the pass counts on: the day it ended, or the day it started while it has no end. */
  localDay: LocalDay;
  inScanId: string | null;
  outScanId: string | null;
  /**
   * How the pass ended: the Event of its last row in snake case. shift_end:
   * the station stopped it at shift end (auto-stop). Null for a scan-out, and
   * while open or missing.
   */
  endEvent: EndEvent | null;
  /**
   * How the pass started: resume when a START after a PAUSE scanned it in
   * again (it continues the visit before it); pause on a paused row. Null for
   * an ordinary scan-in, and on rows written before the column (read as a scan).
   */
  startEvent: EndEvent | null;
  /**
   * Ended by a check-out at a Pakning station (end_event checked_out): a
   * moment, not a measured time. It counts as a pass ("Gennem i dag"), never
   * in a time per piece.
   */
  isCheckout: boolean;
}

/** core.order_steps: always seven rows per order. */
export interface OrderStepRow {
  orderNo: number;
  step: StepKey;
  seq: number;
  kind: StepKind;
  source: StepSource;
  /** First and last instant counted to the step. */
  startAt: Iso | null;
  endAt: Iso | null;
  /** Time counted to the step. Can be less than endAt - startAt when steps interleave. */
  durationSeconds: number | null;
  durationWorkingSeconds: number | null;
  workSeconds: number | null;
  workWorkingSeconds: number | null;
  waitSeconds: number | null;
  waitWorkingSeconds: number | null;
  /** Sum of the passes at this step's stations. */
  touchSeconds: number | null;
  /** The order is in this step at computedAt. */
  isOpen: boolean;
  /** False for assumed and missing steps: they are not part of the measured lead time. */
  countsInLead: boolean;
}

export interface StationGap {
  startAt: Iso;
  endAt: Iso;
  seconds: number;
}

export interface ElementTypeCount {
  elementTypeId: string | null;
  count: number;
  medianSeconds: number;
  meanSeconds: number;
}

/** core.station_day_facts: one row per station per Copenhagen day with activity. */
export interface StationDayFactsRow {
  stationNo: number;
  localDay: LocalDay;
  station: string;
  /** machine and buffer: a machine station (docs/machine-data.md §5). */
  stationKind: StationKind | MachineStationKind;
  /**
   * Finished visits that ended this day ("Gennem i dag"): an element's passes
   * here that make one visit (a break, a PAUSE and START) count once, on the
   * day its last pass ended. A visit with a pass in progress or on pause has
   * not ended.
   */
  countThrough: number;
  /** Distinct elements among them. */
  elementsThrough: number;
  reworkPasses: number;
  missingScanOutCount: number;
  /** Finished passes that ended this day stopped by the station at shift end (end_event shift_end). */
  autoStoppedCount: number;
  openCount: number;
  /** Median of the finished visits, each the sum of its passes' split time ("Tid pr. stk."). Null with none. */
  timePerPieceSeconds: number | null;
  timePerPieceWorkingSeconds: number | null;
  meanPieceSeconds: number | null;
  passSecondsTotal: number;
  /** Shift seconds of the whole day. 0 on a closed day. */
  availableSeconds: number;
  /** Shift seconds up to computedAt (equals availableSeconds once the day is over). */
  observedSeconds: number;
  /** Seconds with an element at the station, inside the day. */
  busySeconds: number;
  busyInShiftSeconds: number;
  /** Shift seconds with no element at the station, inside the standstill window. Pause time is not idle. */
  idleSeconds: number;
  /**
   * Shift seconds inside the day with elements on pause at the station (a
   * PAUSE card) and none in progress. Not busy and not a gap: a registered
   * break is never "Stod stille".
   */
  pausedSeconds: number;
  longestGapSeconds: number;
  /** The in-shift gaps of at least gapFloorSeconds. "Stod stille" is summed from these at read time. */
  gaps: StationGap[];
  /** Longest wait of an element before its pass here (passes ended or open this day). */
  longestWaitBeforeSeconds: number | null;
  longestWaitBeforeWorkingSeconds: number | null;
  firstScanAt: Iso | null;
  lastScanAt: Iso | null;
  byElementType: ElementTypeCount[];
  /** The day was over at computedAt. */
  isComplete: boolean;
  computedAt: Iso;
}

/** Everything derived for one order: replace the order's rows with these. */
export interface DerivedOrder {
  order: OrderRow;
  elements: ElementRow[];
  intervals: StationIntervalRow[];
  steps: OrderStepRow[];
}
