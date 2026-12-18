// The derive layer of the read model: raw scans in, core.* rows out. Pure.
// Definitions: docs/read-model.md.

export * from "./types";
export {
  ALWAYS_OPEN,
  DEFAULT_CALENDAR,
  addWorkingSeconds,
  isoWeekMonday,
  isoWeekday,
  localInstant,
  parseClock,
  shiftBlocksOn,
  workingMsBetween,
  workingSecondsBetween,
} from "./calendar";
export { endOrNow, kindOf, pairHistory, type PairOptions, type PairedInterval } from "./pairing";
export {
  DEFAULT_PARALLEL_SPLIT,
  PARALLEL_SPLITS,
  splitStationTime,
  type ParallelSplit,
  type SplitPass,
  type SplitShare,
} from "./allocate";
export { deriveOrder, deriveOrders, dueAtFor, resolveParams, roundParts } from "./order";
export {
  DEFAULT_THRESHOLDS,
  STATION_STATUS_LABELS,
  deriveStationDay,
  median,
  normalForMix,
  stationStatus,
  type StationStatus,
  type StationStatusKey,
  type StationThresholds,
} from "./station";
export {
  currentLabel,
  forecastOrder,
  forecastRemainingSeconds,
  type Forecast,
  type ForecastElement,
  type ForecastInput,
} from "./forecast";
export {
  affectedBy,
  mergeStationDays,
  needsClockRefresh,
  stationDaysTouched,
  type Affected,
  type StationDay,
} from "./plan";
export {
  EMPTY_RAW_MACHINE_DATA,
  MAIN_COUNTERS,
  deriveMachineEvents,
  deriveMachineStationDay,
  machineEventsByOrder,
  machineOf,
  mainCounterOf,
  orderMachine,
  originOf,
  SCHIRMER_CUT_CAP_SECONDS,
  schirmerCuts,
  schirmerCutSpan,
  withPreviousLabels,
  type MachineEventOrigin,
  type MachineStation,
  type OrderMachine,
  type SchirmerLabel,
  type RawCounterHour,
  type RawKmwBufferSlot,
  type RawKmwFrame,
  type RawKmwPart,
  type RawMachineData,
  type RawMachineRun,
  type RawMachineState,
  type RawMachineStop,
  type RawSchirmerPart,
} from "./machine";
export { CORE_TABLES, JSONB_FIELDS, insertSql, toDbRow, toSnake, type CoreTable } from "./rows";
