// The result types of the report layer: what pages and chat tools receive.
// JSON friendly throughout: timestamps are ISO 8601 UTC strings, days are
// Europe/Copenhagen "yyyy-MM-dd", durations whole seconds, unknown is null
// (show it as "Ingen data endnu", never as 0).
//
// Definitions behind the numbers: docs/reports.md and docs/read-model.md.

import type {
  ElementRow,
  ElementTypeCount,
  OrderRow,
  OrderStepRow,
  StationGap,
  StationIntervalRow,
  StationStatusKey,
  StepKey,
  StepKind,
  StepSource,
  WorkCalendar,
} from "@/lib/derive";
import type { OrderDocumentHeader, OrderPosition } from "@/lib/orderdoc/types";

/** ISO 8601 UTC instant. */
export type Iso = string;
/** Europe/Copenhagen calendar day, yyyy-MM-dd. */
export type Day = string;

/** working: only time inside the shifts counts. wall: every second counts. */
export type Clock = "working" | "wall";

/**
 * A duration on both clocks. `seconds` is the headline: the working-time
 * value when the clock is "working" (setting deduct_off_shift, or the `clock`
 * parameter), else the wall-clock value.
 */
export interface Duration {
  seconds: number | null;
  wallSeconds: number | null;
  workingSeconds: number | null;
}

/** The read-time settings (config.settings) the reports were computed with. */
export interface ReportSettings {
  useWorkingTime: boolean;
  slowThresholdPercent: number;
  standstillThresholdMinutes: number;
  longDwellThresholdMinutes: number;
  calculationDeviationThresholdPercent: number;
  lateThresholdDays: number;
  bufferCapacity: number | null;
  schirmerAssumedMinutesPerBatch: number | null;
}

export interface Period {
  from: Day;
  to: Day;
}

export interface Paged<T> {
  rows: T[];
  /** Matches before paging. */
  total: number;
  /** 1-based. */
  page: number;
  pageSize: number;
}

// ---------------------------------------------------------------------------
// Overblik
// ---------------------------------------------------------------------------

/** The KPIs of the orders packed in one period. */
export interface KpiSet {
  ordersPacked: number;
  elementsPacked: number;
  /** Gennemløbstid pr. ordre: mean of start to packed. Null with no orders. */
  lead: Duration;
  /** Ventetid pr. ordre: mean of the time with no element at a station. */
  wait: Duration;
  /** Produktionstid pr. ordre: lead minus wait. */
  work: Duration;
  /** Leveret til tiden, percent of the orders that have a delivery week. Null when none has. */
  onTimePercent: number | null;
  onTimeOrders: number;
  /** Packed orders with a delivery week (the base of onTimePercent). */
  onTimeKnown: number;
  reworkOrders: number;
}

export interface KpiChange {
  /** Percent change of the headline lead time. Negative is faster. Null when either side is missing. */
  leadPercent: number | null;
  waitPercent: number | null;
  /** Percentage points. */
  onTimePoints: number | null;
  ordersPercent: number | null;
}

export interface PeriodKpis {
  clock: Clock;
  period: Period;
  previousPeriod: Period;
  current: KpiSet;
  previous: KpiSet;
  change: KpiChange;
}

/** One week or month of "Gennemløbstid pr. ordre". Empty buckets have null durations. */
export interface LeadTimePoint {
  bucket: "week" | "month";
  bucketStart: Day;
  bucketEnd: Day;
  isoYear: number;
  /** ISO week of bucketStart (only meaningful for week buckets). */
  isoWeek: number;
  /** "43" for a week, "okt." for a month. */
  label: string;
  ordersPacked: number;
  lead: Duration;
  work: Duration;
  wait: Duration;
}

/** One of the seven steps, averaged per order over a period. */
export interface StepTime {
  step: StepKey;
  seq: number;
  kind: StepKind;
  label: string;
  /** scans or machine: measured. assumed: a setting, show as "antaget". none: "Ingen data endnu". */
  source: StepSource;
  /** True when the step is part of the measured lead time. */
  countsInLead: boolean;
  /** Packed orders in the period. */
  orders: number;
  ordersWithData: number;
  /** Average time per order in the step. The measured steps add up to the average lead time. */
  duration: Duration;
  /** The part of it with an element at a station. */
  work: Duration;
  /** The part of it with nothing being worked on. For a waiting step: all of it. */
  wait: Duration;
}

export interface BottleneckStation {
  stationNo: number;
  name: string;
  kind: string;
  passes: number;
  /** Average wait of an element before its pass here (since its previous Out). */
  avgWaitBefore: Duration;
  longestWaitBefore: Duration;
}

export interface Bottleneck {
  clock: Clock;
  period: Period;
  ordersPacked: number;
  /** Average lead time of the same orders: the sum of the measured steps. */
  lead: Duration;
  steps: StepTime[];
  /** The step with the largest average waiting time. Null when nothing waits or there are no orders. */
  bottleneck: { step: StepKey; label: string; waitSeconds: number } | null;
  /** Danish, ready to show: "Bufferen er flaskehalsen. Her venter en ordre i snit 2 t 10 min." */
  sentence: string;
  /** Steps with no data yet (source none), by label: say so beside the sentence. */
  missingSteps: string[];
  /** Waiting in front of each station, largest first. */
  stations: BottleneckStation[];
}

export interface TodayStrip {
  day: Day;
  /** Every order not packed. */
  ordersInProgress: number;
  /** Of them, scanned within the last 14 days. */
  ordersActive: number;
  /** In progress and late or at risk. */
  ordersAtRisk: number;
  ordersPackedToday: number;
  /** Finished passes that ended today, all stations. */
  passesToday: number;
  /** Distinct elements among them. */
  elementsThrough: number;
  /** Distinct elements through packing today. */
  elementsPacked: number;
  /** Stations with an element on them now. */
  stationsRunning: number;
  /** Active assembly and packing stations. */
  stationsTotal: number;
  /** Machine and buffer stations with a running period around now (docs/machine-data.md). */
  machinesRunning: number;
  /** Active machine and buffer stations. */
  machinesTotal: number;
}

export interface KpiSummary {
  clock: Clock;
  kpis: PeriodKpis;
  bottleneck: Bottleneck;
  today: TodayStrip;
  stationsToday: StationAttention;
  /** In-progress orders that are late or at risk, most urgent first (at most 10). */
  ordersToWatch: InProgressOrderRow[];
  ordersToWatchTotal: number;
}

// ---------------------------------------------------------------------------
// Stationer
// ---------------------------------------------------------------------------

export type StationKindKey = "assembly" | "packing" | "machine" | "buffer";

export interface StationInfo {
  stationNo: number;
  name: string;
  kind: StationKindKey;
  /** "Montage", "Pakning", "Maskine", "Liggetid". */
  kindLabel: string;
  sortOrder: number;
  active: boolean;
  normalTimes: { elementTypeId: string; seconds: number }[];
  /** "Max i gang" (config.stations.max_open): elements that may be in progress here at once. 1: one at a time. */
  maxOpen: number;
}

/** One station for a day or a period. Every number is null while hasData is false. */
export interface StationRow {
  stationNo: number;
  name: string;
  kind: StationKindKey;
  kindLabel: string;
  /** In config.stations. False: seen in scans only. */
  configured: boolean;
  /** False: no facts for the day or period (a machine with no connector, or an idle station). */
  hasData: boolean;
  /** Gennem: finished passes that ended in the day or period. */
  countThrough: number | null;
  elementsThrough: number | null;
  reworkPasses: number | null;
  openCount: number | null;
  missingScanOutCount: number | null;
  /**
   * Passes the station stopped at shift end that ended in the day (they count
   * in every time). Null without data, and over a period.
   */
  autoStoppedCount: number | null;
  /**
   * Elements on pause at the station now (a PAUSE card) that went on pause
   * this day. Null without data, and over a period.
   */
  pausedCount: number | null;
  /**
   * Pausetid: shift time with elements on pause and none in progress. Not
   * work and not standstill. Null without data, and over a period.
   */
  pausedSeconds: number | null;
  /** Tid pr. stk.: the median time of a piece (a visit: its passes summed). */
  timePerPiece: Duration;
  meanPieceSeconds: number | null;
  /** Normalt: the normal times weighted by the element types that went through. Null without normal times. */
  normalSeconds: number | null;
  /** Mod normalt, percent. Null without both figures. */
  deviationPercent: number | null;
  /** Stod stille: the gaps of at least the threshold, summed. 0 shows as "Ingen". Null without data. */
  standstillSeconds: number | null;
  /** Longest wait of an element before this station, on the headline clock. */
  longestWaitBeforeSeconds: number | null;
  /** Average wait before this station (period rows only, null on a day row). */
  avgWaitBefore: Duration;
  status: StationStatusKey;
  /** "Normal", "Lang liggetid", "Langsommere", "Stod stille" or "Ingen data endnu". */
  statusLabel: string;
  /** Busy shift time over observed shift time, percent. */
  utilisationPercent: number | null;
  availableSeconds: number | null;
  observedSeconds: number | null;
  busyInShiftSeconds: number | null;
  /** The in-shift gaps of at least 5 minutes. */
  gaps: StationGap[];
  byElementType: ElementTypeCount[];
  firstScanAt: Iso | null;
  lastScanAt: Iso | null;
  /** Days with activity (1 for a day row). */
  daysActive: number;
  /** The day was over when the facts were computed (day rows; null for a period). */
  isComplete: boolean | null;
}

export interface StationAttention {
  /** Stations whose status is not Normal (and that have data). */
  count: number;
  stationNos: number[];
  names: string[];
  /** "3 stationer afviger fra det normale: Buffer, Station 30 og Montagebord 2" or "Alle stationer kører normalt". */
  sentence: string;
}

export interface StationDayReport {
  clock: Clock;
  day: Day;
  rows: StationRow[];
  attention: StationAttention;
}

export interface StationPeriodReport {
  clock: Clock;
  period: Period;
  rows: StationRow[];
  attention: StationAttention;
}

export interface TimelineInterval {
  intervalId: string;
  orderNo: number;
  barcode: string;
  position: number | null;
  subPosition: number | null;
  piece: number | null;
  elementTypeId: string | null;
  elementTypeName: string | null;
  /** paused: on pause at the station now (startAt the pause, no end, no time). */
  status: "done" | "open" | "missing_out" | "paused";
  missingReason: "stale" | "superseded" | null;
  visit: number | null;
  isRework: boolean;
  startAt: Iso;
  /** Null while open and on a missing scan-out. */
  endAt: Iso | null;
  startEstimated: boolean;
  /** How it ended: shift_end when the station stopped it at shift end, pause, hold. Null on a scan-out. */
  endEvent: string | null;
  /** How it started: resume when START after a PAUSE scanned it in again ("Fortsat"). Null on a scan-in. */
  startEvent: string | null;
  /** Stopped by the station at shift end: endAt is the shift end, not a scan. */
  autoStopped: boolean;
  /** Wall clock, In to Out. Null seconds while open and on a missing scan-out. */
  duration: Duration;
  /**
   * Split time: the pass's share of the station's time when several elements
   * were in progress there at once; the same as `duration` when it was alone.
   * Up to now while open, null seconds on a missing scan-out.
   */
  split: Duration;
  waitBefore: Duration;
}

export interface TypeDistribution {
  elementTypeId: string | null;
  /** The type's name, or "Uden type" for passes with no element type. */
  elementTypeName: string;
  passes: number;
  /** Wall clock. */
  minSeconds: number;
  p25Seconds: number;
  medianSeconds: number;
  p75Seconds: number;
  maxSeconds: number;
  meanSeconds: number;
  median: Duration;
  normalSeconds: number | null;
  /** Headline median against normal, percent. */
  deviationPercent: number | null;
}

export interface StationTrendPoint {
  weekStart: Day;
  isoYear: number;
  isoWeek: number;
  label: string;
  countThrough: number | null;
  timePerPiece: Duration;
  normalSeconds: number | null;
  deviationPercent: number | null;
  standstillSeconds: number | null;
}

export interface StationDetail {
  clock: Clock;
  day: Day;
  /** The station's row for the day. */
  station: StationRow;
  /** The day's passes, oldest first. The day's gaps are in station.gaps. */
  timeline: TimelineInterval[];
  /**
   * The working hours (config.calendar_shifts and calendar_closed_days).
   * Time outside the shifts is overtime.
   */
  calendar: WorkCalendar;
  /** The day's shift blocks, in order. Empty on a day without shifts (weekend, closed day). */
  shifts: { start: Iso; end: Iso }[];
  /** Per element type over the trend range. */
  distribution: TypeDistribution[];
  distributionPeriod: Period;
  /** One point per ISO week, oldest first, empty weeks included. */
  trend: StationTrendPoint[];
}

// ---------------------------------------------------------------------------
// Ordrer
// ---------------------------------------------------------------------------

/** on_time: Til tiden. late: Forsinket. at_risk: Risiko for forsinkelse. unknown: no delivery week or no forecast. */
export type DeliveryStatusKey = "on_time" | "late" | "at_risk" | "unknown";

export interface FinishedOrderRow {
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  deliveryYear: number | null;
  deliveryWeek: number | null;
  dueAt: Iso | null;
  /** Elementer: the 3E count, or the elements seen when there is no document. */
  elements: number;
  elementsExpected: number | null;
  elementsSeen: number;
  elementsPacked: number;
  startAt: Iso;
  packedAt: Iso;
  packedLocalDay: Day;
  /** Gennemløbstid. */
  lead: Duration;
  /** Heraf ventetid. */
  wait: Duration;
  /**
   * Produktionstid, the production time of the order: the time with at least one of
   * its elements at a station, in a KMW run or being cut at Schirmer, counted
   * once however many are worked on side by side. lead = work + wait on both
   * clocks, to the second.
   */
  work: Duration;
  touchSeconds: number;
  reworkCount: number;
  missingScanOutCount: number;
  onTime: boolean | null;
  status: DeliveryStatusKey;
  /** "Til tiden", "Forsinket" or "Ingen leveringsuge". */
  statusLabel: string;
  packedSource: "document" | "scans" | "checklist" | null;
  /** scans: no 3E document, say "uden produktionsliste". */
  expectedSource: "document" | "scans";
}

export interface InProgressOrderRow {
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  deliveryYear: number | null;
  deliveryWeek: number | null;
  dueAt: Iso | null;
  elements: number;
  elementsExpected: number | null;
  elementsSeen: number;
  elementsAssembled: number;
  elementsPacked: number;
  startAt: Iso;
  lastScanAt: Iso;
  currentStep: StepKey | null;
  currentStationNos: number[];
  /** Those of currentStationNos where the order's elements are all on pause. */
  pausedStationNos: number[];
  /** Er nu ved: station names ("Station 30 (pause)" on pause), else "Montage, venter" or "Venter før pakning". */
  currentLabel: string;
  /** Tid indtil nu, as of computedAt. */
  elapsed: Duration;
  work: Duration;
  wait: Duration;
  /** Forventet klar: an estimate. Null without typical times. */
  forecastReadyAt: Iso | null;
  forecastRemainingSeconds: number | null;
  /** seen_elements: no document, the forecast only speaks for the elements seen. */
  forecastBasis: "document" | "seen_elements" | null;
  atRisk: boolean | null;
  status: DeliveryStatusKey;
  /** "Til tiden", "Risiko for forsinkelse", "Forsinket" or "Ukendt". */
  statusLabel: string;
  reworkCount: number;
  missingScanOutCount: number;
  openCount: number;
  expectedSource: "document" | "scans";
  computedAt: Iso;
}

/** not_started: a 3E production list and no scan yet. cancelled: a manual "Annullér". */
export type AllOrderStatus = "not_started" | "in_progress" | "packed" | "cancelled";

/** Alle ordrer: one order from the production lists or the scans. */
export interface AllOrderRow {
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  deliveryYear: number | null;
  deliveryWeek: number | null;
  dueAt: Iso | null;
  /** The 3E count, else the elements seen. Null: a list with no positions read. */
  elements: number | null;
  /** Null when not started. */
  elementsPacked: number | null;
  status: AllOrderStatus;
  /** "Ikke startet", "I gang" or "Pakket". */
  statusLabel: string;
  firstScanAt: Iso | null;
  lastScanAt: Iso | null;
  packedAt: Iso | null;
  onTime: boolean | null;
  atRisk: boolean | null;
  /** A 3E production list is in. */
  hasDocument: boolean;
  /** The list's date (Dato, else print date). */
  documentDate: Day | null;
}

export interface FoundOrder {
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  status: "in_progress" | "packed" | "cancelled";
  deliveryYear: number | null;
  deliveryWeek: number | null;
  elementsExpected: number | null;
  elementsSeen: number;
  elementsPacked: number;
  startAt: Iso;
  packedAt: Iso | null;
  lastScanAt: Iso;
  /** What matched the query. */
  match: "order_no" | "order_no_prefix" | "customer" | "case_name";
}

export interface OrderHeader extends OrderRow {
  /** The 3E count, or the elements seen when there is no document. */
  elements: number;
  /** Gennemløbstid. Null durations until packed. */
  lead: Duration;
  /** Tid indtil nu (equals lead once packed). */
  elapsed: Duration;
  work: Duration;
  wait: Duration;
  deliveryStatus: DeliveryStatusKey;
  deliveryStatusLabel: string;
  /** "Pakket", or where the order is now. */
  currentLabel: string;
}

export interface OrderStep extends OrderStepRow {
  label: string;
  /** Time counted to the step. Draw startAt to endAt, print this. */
  duration: Duration;
  work: Duration;
  wait: Duration;
  /**
   * A deviation note points at this step. The route marks the stretch the
   * note is about (DeviationNote.stretch), not the whole step.
   */
  deviation: boolean;
  /**
   * The stretches of work inside the step, oldest first, when it is not work
   * from start to end. Schirmer, measured: the cuts of the order's own parts
   * (docs/machine-data.md §4). Montage and Pakning: the order's passes at the
   * stations, merged where they overlap, with the stations as `label`; on
   * Pakning with the assembly passes cut out, as that time is Montage work.
   * Between them the order waits. Empty: the step is all waiting (Montage with
   * no pass that counts, Pakning with every pass under Montage). Null on every
   * other step, and on Pakning with no pass with a time (check-outs only):
   * its bar is one piece.
   */
  workSpans: { startAt: Iso; endAt: Iso; label?: string | null }[] | null;
  /** Schirmer, measured: the labels the step is made from. Null on every other step. */
  labels: { firstAt: Iso; lastAt: Iso; count: number } | null;
}

export interface OrderElement extends ElementRow {
  elementTypeName: string | null;
  /** stationPath as station names, one per pass. */
  pathLabels: string[];
  total: Duration;
}

export interface OrderInterval extends StationIntervalRow {
  /** The station's name today (config.stations), else its name at scan time. */
  stationName: string;
  /** The normal time for this element type at this station. */
  normalSeconds: number | null;
  duration: Duration;
  waitBefore: Duration;
  /** Headline duration against normal, percent. */
  deviationPercent: number | null;
}

export type DeviationCode =
  | "packed_late"
  | "deadline_passed"
  | "forecast_late"
  | "rework"
  | "long_wait"
  | "slow_pass"
  | "missing_scan_out"
  | "missing_elements";

export interface DeviationNote {
  /** problem: it went wrong ("Her gik det galt"). watch: keep an eye on it ("Hold øje med"). */
  severity: "problem" | "watch";
  code: DeviationCode;
  /** Danish, ready to show. */
  text: string;
  step: StepKey | null;
  stationNo: number | null;
  barcode: string | null;
  seconds: number | null;
  /**
   * The stretch of the route the note is about: the wait before a pass
   * (long_wait) or the pass itself (slow_pass, rework, missing_scan_out).
   * Null: the note is about the step or the order as a whole.
   */
  stretch: NoteStretch | null;
}

export interface NoteStretch {
  /** The kind of time the stretch is. */
  kind: "work" | "wait";
  /** Null: from the start of the step. */
  startAt: Iso | null;
  /** Null: to the end of the step (a pass still open). */
  endAt: Iso | null;
}

export interface OrderDocumentInfo {
  fileName: string;
  orderNo: number | null;
  prefix: string | null;
  printDate: Day | null;
  /** Hand to MasterDataBlob/GetTempUrl for the PDF viewer. */
  blobReference: string | null;
  blobName: string | null;
  contentType: string | null;
  sizeBytes: number | null;
  syncedAt: Iso;
  /** Null: not parsed yet. */
  parsedAt: Iso | null;
  parserVersion: string | null;
  pageCount: number | null;
  header: OrderDocumentHeader | null;
  positions: OrderPosition[];
  /** What the parser could not read. */
  problems: string[];
}

export interface OrderDetail {
  clock: Clock;
  order: OrderHeader;
  /** Always seven, in route order. */
  steps: OrderStep[];
  elements: OrderElement[];
  /** Every pass, oldest first, missing scan-outs included. */
  intervals: OrderInterval[];
  notes: DeviationNote[];
  /** "Her gik det galt", "Hold øje med" or "Ingen afvigelser". */
  notesHeadline: string;
  documents: OrderDocumentInfo[];
  /** The way of each element through the machines before the stations; empty without machine data. */
  partPaths: OrderPartPath[];
}

export interface OrderStatusSummary {
  clock: Clock;
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  status: "in_progress" | "packed" | "cancelled";
  currentLabel: string;
  currentStep: StepKey | null;
  currentStationNos: number[];
  elements: number;
  elementsSeen: number;
  elementsAssembled: number;
  elementsPacked: number;
  /** Checked out at a Pakning station (the checklist); 0 without it. */
  elementsCheckedOut: number;
  startAt: Iso;
  packedAt: Iso | null;
  elapsed: Duration;
  deliveryYear: number | null;
  deliveryWeek: number | null;
  dueAt: Iso | null;
  forecastReadyAt: Iso | null;
  forecastBasis: "document" | "seen_elements" | null;
  deliveryStatus: DeliveryStatusKey;
  deliveryStatusLabel: string;
  /** Steps that are finished, by label. */
  stepsDone: string[];
  /**
   * Elements on pause at a station now (a PAUSE card): at the station, but no
   * work and no time until START. Oldest first.
   */
  pausedElements: { barcode: string; stationNo: number; stationName: string; since: Iso }[];
  /** Passes of the order that ended with a PAUSE card (a break, the time stopped). */
  pauses: number;
  /** Passes of the order that ended with a HOLD card (all stopped at the station). */
  held: number;
  computedAt: Iso;
}

export interface OrderRoute {
  clock: Clock;
  orderNo: number;
  status: "in_progress" | "packed" | "cancelled";
  lead: Duration;
  elapsed: Duration;
  work: Duration;
  wait: Duration;
  steps: OrderStep[];
  notes: DeviationNote[];
  notesHeadline: string;
  /** The way of each element through the machines; empty without machine data. */
  partPaths: OrderPartPath[];
}

// ---------------------------------------------------------------------------
// Ledelse
// ---------------------------------------------------------------------------

export interface CalcVsMeasuredRow {
  stationNo: number;
  stationName: string;
  stationKind: string | null;
  elementTypeId: string;
  elementTypeName: string;
  /** Kalkule: config.calculated_times. Null when none is entered. */
  calculatedSeconds: number | null;
  normalSeconds: number | null;
  passes: number;
  reworkPasses: number;
  /** Målt: the median pass time. Null durations with no passes. */
  measured: Duration;
  meanSeconds: number | null;
  /** (measured - calculated) / calculated, percent. Null without both. */
  deviationPercent: number | null;
  /** The deviation is larger than calculation_deviation_threshold_percent, either way. */
  flagged: boolean;
}

/** One element type across the stations where both a calculated and a measured time exist. */
export interface CalcVsMeasuredType {
  elementTypeId: string;
  elementTypeName: string;
  /** Sums over the stations with both figures. Null when no station has both. */
  calculatedSeconds: number | null;
  measuredSeconds: number | null;
  deviationPercent: number | null;
  flagged: boolean;
  /** Stations compared, and stations left out because one figure is missing. */
  stationsCompared: number;
  stationsIncomplete: number;
  passes: number;
}

export interface CalcVsMeasured {
  clock: Clock;
  period: Period;
  thresholdPercent: number;
  rows: CalcVsMeasuredRow[];
  byElementType: CalcVsMeasuredType[];
}

export interface ManagementNotes {
  /** First day of the month. */
  month: Day;
  /** Det vigtigste. */
  highlights: string[];
  /** Til beslutning. */
  decisions: string[];
  updatedAt: Iso | null;
  updatedBy: string | null;
}

/** Everything the monthly report shows. This object is what a snapshot stores. */
export interface MonthReport {
  version: 1;
  month: Day;
  period: Period;
  generatedAt: Iso;
  clock: Clock;
  settings: ReportSettings;
  /** The month against the month before. The three Ledelse KPIs are lead, onTimePercent and wait. */
  kpis: PeriodKpis;
  /** Twelve months ending with this one. */
  leadTimeMonthly: LeadTimePoint[];
  /** The weeks of the month. */
  leadTimeWeekly: LeadTimePoint[];
  bottleneck: Bottleneck;
  stations: StationRow[];
  stationAttention: StationAttention;
  calcVsMeasured: CalcVsMeasured;
  notes: ManagementNotes;
  missingScanOuts: number;
  /** Stop reasons per machine in the month. Missing in snapshots frozen before the machines came. */
  machineStops?: MachineStopsReport;
}

export interface MonthReportResult {
  report: MonthReport;
  /** True: read from rpt.snapshots. False: computed now. */
  frozen: boolean;
  frozenAt: Iso | null;
  pdfPath: string | null;
}

export interface SnapshotInfo {
  month: Day;
  frozenAt: Iso;
  pdfPath: string | null;
}

export interface FreezeResult {
  month: Day;
  /** False: the month was frozen already and was left alone. */
  written: boolean;
  frozenAt: Iso;
}

// ---------------------------------------------------------------------------
// Lists, and the two chat questions without data
// ---------------------------------------------------------------------------

export interface MissingScanOut {
  intervalId: string;
  orderNo: number;
  customer: string | null;
  barcode: string;
  position: number | null;
  subPosition: number | null;
  piece: number | null;
  elementTypeId: string | null;
  stationNo: number;
  stationName: string;
  stationKind: string;
  /** When it was scanned In. */
  startAt: Iso;
  /** auto_stopped: when the station stopped it at shift end. Null on a missing scan-out. */
  endAt: Iso | null;
  /** The day the In was scanned (missing), or the day of the stop (auto_stopped). */
  localDay: Day;
  /**
   * missing: never scanned out, counts in no time. auto_stopped: not scanned
   * out either, but the station stopped it at shift end (a forgotten scan-out
   * that was caught); it counts in times up to the stop.
   */
  kind: "missing" | "auto_stopped";
  /** stale: no Out within 36 hours. superseded: a later In took its place. Null on an auto-stop. */
  missingReason: "stale" | "superseded" | null;
  /**
   * "Ingen ud-scanning i 36 timer", "Afløst af en senere ind-scanning", or
   * "Stoppet ved vagtskifte 14:00".
   */
  reasonLabel: string;
  orderStatus: "in_progress" | "packed" | "cancelled";
}

export interface IncompletePackedOrder {
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  status: "in_progress" | "packed" | "cancelled";
  deliveryYear: number | null;
  deliveryWeek: number | null;
  elementsExpected: number | null;
  elementsSeen: number;
  elementsPacked: number;
  /** Checked out at a Pakning station (0 before the checklist). */
  elementsCheckedOut: number;
  /** The 3E positions not fully packed, or, once anything is checked out, not fully checked out. */
  missingElements: { position: number; subPosition: number; expected: number; seen: number; packed: number; checkedOut?: number }[];
  lastScanAt: Iso;
}

export interface BaselineSuggestionRow {
  stationNo: number;
  stationName: string;
  stationKind: string | null;
  /** Null: passes with no element type (cannot become a normal time). */
  elementTypeId: string | null;
  elementTypeName: string | null;
  samples: number;
  /** The suggestion: the median pass time on the headline clock. */
  suggestedSeconds: number;
  median: Duration;
  meanSeconds: number;
  p25Seconds: number;
  p75Seconds: number;
  /** The normal time in force, and where it came from. */
  currentSeconds: number | null;
  currentSource: "manual" | "baseline" | null;
}

export interface BaselineSuggestion {
  clock: Clock;
  period: Period;
  weeks: number;
  rows: BaselineSuggestionRow[];
}

export interface CapacityDay {
  day: Day;
  /** ISO weekday, 1 Monday. */
  weekday: number;
  closed: boolean;
  closedName: string | null;
  /** Shift time of the day from the calendar. */
  shiftSeconds: number;
  plannedOrders: number | null;
  plannedLoadSeconds: number | null;
}

export interface CapacityPlan {
  /** False until planned orders are delivered from 3E. */
  available: false;
  reason: "no_planned_orders";
  /** Danish, ready to show. */
  message: string;
  weekStart: Day;
  isoWeek: number;
  /** What is known: the calendar. */
  days: CapacityDay[];
  assemblyStations: number;
  /** Orders in progress with this delivery week. */
  openOrdersDue: number;
}

/** One delivery week of /kapacitet: welds still to make against what KMW Weld can make. */
export interface CapacityWeek {
  /** Monday. */
  weekStart: Day;
  isoWeek: number;
  /** Calendar shift time of the week, closed days removed. */
  shiftSeconds: number;
  /** Days with shift time that are not closed. */
  workingDays: number;
  /** maxWeldsPerDay × workingDays; null when the setting is missing. */
  maxWelds: number | null;
  /** plannedWeldsPerDay × workingDays; null when the setting is missing. */
  plannedWelds: number | null;
  /** Welds still to make on the orders due this week; overdue orders count in the first week. */
  loadWelds: number;
  /** The elements those welds belong to (elements not finished). */
  loadElements: number;
  /** Orders in the week. */
  orders: number;
}

/** One order behind a week's load. */
export interface CapacityOrder {
  /** The week it counts in: its delivery week, or the first week when it is overdue. */
  weekStart: Day;
  orderNo: string;
  /** The customer, from the order or its production list. */
  name: string | null;
  /** Monday of the delivery week (3E gives a week, not a day). */
  deliveryDate: Day | null;
  /** Elements on the production list. */
  elements: number;
  /**
   * All of them once packed, or when the order was welded before KMW sent data; else the greatest of
   * welded on KMW and scanned through assembly.
   */
  finishedElements: number;
  /**
   * What finishedElements comes from; null when it is 0. "pre_kmw": delivery week before the week KMW
   * data starts in and not one KMW frame, so taken as welded before the data, not seen welded.
   */
  finishedSource: "packed" | "pre_kmw" | "weld" | "scan" | null;
  remainingElements: number;
  /** Welds the order needs: per element its outer frame plus one per sash. */
  welds: number;
  /** Welds KMW has made of them. */
  weldedWelds: number;
  /** Elements with every weld made on KMW. */
  weldedElements: number;
  /** Welds still to make: the order's load. 0 once packed or welded before KMW data. */
  remainingWelds: number;
  /** A position has no cutting list, so its welds are estimated from its fields. */
  weldsEstimated: boolean;
  /** In core.orders: has scans or machine events. */
  started: boolean;
  /** Delivery week before the current week, with welds remaining. */
  overdue: boolean;
}

/** One production week of /kapacitet: what KMW Weld made in it. */
export interface CapacityProducedWeek {
  /** Monday. */
  weekStart: Day;
  isoWeek: number;
  workingDays: number;
  maxWelds: number | null;
  plannedWelds: number | null;
  /** Welds made in the week (Europe/Copenhagen); null when KMW sent no data yet. */
  welds: number | null;
  /** Distinct elements with a weld in the week; null as welds. */
  elements: number | null;
  /** KMW data starts inside the week, after its Monday: the figures are not a whole week's. */
  partial: boolean;
}

/** The capacity view (rpt.capacity_welds). */
export interface CapacityWeeks {
  /** Monday of the first week. */
  from: Day;
  weeks: CapacityWeek[];
  orders: CapacityOrder[];
  /** The production weeks up to and including the current one, oldest first. */
  produced: CapacityProducedWeek[];
  /** Welds KMW Weld can make per working day (config.settings weld_capacity_per_day); null when missing. */
  maxWeldsPerDay: number | null;
  /** Welds per working day the week is planned at (config.settings weld_planned_per_day); null when missing. */
  plannedWeldsPerDay: number | null;
  /** The first weld KMW sent (ISO instant); null when there is none. */
  dataFrom: string | null;
}

export interface StaffingDay {
  stationNo: number;
  stationName: string;
  stationKind: string | null;
  localDay: Day;
  countThrough: number;
  timePerPiece: Duration;
  busyInShiftSeconds: number;
  observedSeconds: number;
  people: number | null;
}

export interface StaffingAnalysis {
  /** False until the number of people per station is recorded somewhere. */
  available: false;
  reason: "no_staffing_data";
  message: string;
  clock: Clock;
  period: Period;
  /** What is known: output per station per day. */
  days: StaffingDay[];
}

// ---------------------------------------------------------------------------
// Machines and the buffer (docs/machine-data.md, docs/reports.md §9)
// ---------------------------------------------------------------------------

/** A running or stopped period of a machine, clipped to the day (and to now while open). */
export interface MachineStateSpan {
  state: "running" | "stopped";
  startAt: Iso;
  endAt: Iso;
  /** Still running or stopped at `now`. */
  open: boolean;
  seconds: number;
}

/** One shift block of the day from the work calendar (Indstillinger). */
export interface MachineShift {
  startAt: Iso;
  endAt: Iso;
}

/** A registered stop with its reason, clipped to the day. */
export interface MachineStop {
  startAt: Iso;
  endAt: Iso;
  open: boolean;
  /** The stop's own duration as OptiCloud registered it; null while open. */
  seconds: number | null;
  /** "Ikke registreret" when the operator gave none. */
  reason: string;
  category: string | null;
  planned: boolean;
}

/** One counter in one hour. */
export interface MachineCounterHour {
  counter: string;
  /** Danish name of the counter. */
  label: string;
  hourStart: Iso;
  produced: number;
  rejected: number;
}

export interface MachineCounterTotal {
  counter: string;
  label: string;
  produced: number;
  rejected: number;
}

/** Stops of one reason at one machine over a period. */
export interface MachineStopReason {
  stationNo: number;
  name: string;
  reason: string;
  category: string | null;
  planned: boolean;
  stops: number;
  seconds: number;
  longestSeconds: number | null;
}

export interface MachineStopsByStation {
  stationNo: number;
  name: string;
  kind: string;
  stops: number;
  seconds: number;
  /** The longest first. */
  reasons: MachineStopReason[];
}

export interface MachineStopsReport {
  period: Period;
  stops: number;
  seconds: number;
  stations: MachineStopsByStation[];
}

/** One machine or the buffer on one day. */
export interface MachineDay {
  clock: Clock;
  day: Day;
  /** The station row of the day (rpt.station_day), as on Stationer. */
  station: StationRow;
  /** Running and stopped periods, oldest first. */
  states: MachineStateSpan[];
  /** Null without state data. */
  runningSeconds: number | null;
  stoppedSeconds: number | null;
  /** The day's shift blocks, oldest first. Empty: no shift this day. */
  shifts: MachineShift[];
  /** Running time outside the shifts (overtime). Null without state data. */
  overtimeSeconds: number | null;
  /** Registered stops, oldest first. */
  stops: MachineStop[];
  /** The day's stops per reason, the longest first. */
  stopReasons: MachineStopReason[];
  /** Hourly counters, by counter and hour. */
  counters: MachineCounterHour[];
  /** The day's sum per counter, the main counter first. */
  counterTotals: MachineCounterTotal[];
  /** The counter the page charts: Schirmer snit, KMW welded, buffer ud. Null without counters. */
  mainCounter: string | null;
  /** The buffer station only. */
  buffer: BufferDay | null;
}

/** The buffer's state in one 5-minute slot (list VentisolKmwBuffer). */
export interface BufferFillPoint {
  at: Iso;
  percentOccupied: number | null;
  parts: number | null;
  elements: number | null;
  orders: number | null;
  oldestPartMinutes: number | null;
  partsOver4h: number | null;
  partsOver24h: number | null;
}

/** The buffer over one day against its capacity. */
export interface BufferDay {
  day: Day;
  /** config.settings buffer_capacity, in elements. */
  capacity: number | null;
  fill: BufferFillPoint[];
  peakElements: number | null;
  peakPercent: number | null;
  averagePercent: number | null;
}

/** An order with parts in the buffer now. */
export interface BufferOrder {
  orderNo: number;
  customer: string | null;
  caseName: string | null;
  deliveryYear: number | null;
  deliveryWeek: number | null;
  dueAt: Iso | null;
  parts: number;
  elements: number;
  firstInAt: Iso;
  /** Since the first part of the order entered the buffer. */
  waitingSeconds: number;
  partsOver4h: number;
  partsOver24h: number;
}

/** The buffer now: the newest fill level and the orders waiting longest. */
export interface BufferNow {
  /** False: no fill level and no part in the buffer yet ("Ingen data endnu"). */
  hasData: boolean;
  stationNo: number | null;
  stationName: string | null;
  /** config.settings buffer_capacity, in elements. */
  capacity: number | null;
  /** The slot of the newest fill level. */
  at: Iso | null;
  percentOccupied: number | null;
  /** Elements in the buffer against the capacity, in percent. */
  capacityPercent: number | null;
  freeCompartments: number | null;
  parts: number | null;
  elements: number | null;
  orders: number | null;
  oldestPartMinutes: number | null;
  oldestOrderNo: number | null;
  partsOver4h: number | null;
  partsOver24h: number | null;
  /** The orders waiting longest, oldest first. */
  waiting: BufferOrder[];
  /** Orders in the buffer, before the list was cut. */
  waitingTotal: number;
}

/** One element's way through the machines before the stations. */
export interface OrderPartPath {
  barcode: string;
  position: number | null;
  subPosition: number | null;
  piece: number | null;
  elementTypeName: string | null;
  schirmerParts: number;
  labelledFirstAt: Iso | null;
  labelledLastAt: Iso | null;
  weldStartAt: Iso | null;
  weldEndAt: Iso | null;
  weldSeconds: number | null;
  cleanedAt: Iso | null;
  bufferInAt: Iso | null;
  /** Null while a part is still in the buffer. */
  bufferOutAt: Iso | null;
  bufferParts: number;
  bufferOpen: number;
  /** From buffer in to buffer out (or to now while in). */
  bufferSeconds: number | null;
  stationAt: Iso | null;
  stationNo: number | null;
  stationName: string | null;
}
