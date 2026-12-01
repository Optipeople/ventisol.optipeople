// The OptiCloud machine API the machine sync reads (docs/machine-data.md §2):
// state periods, registered stops, counters per hour and order runs, per
// machine. Only GETs, through `getApi` of the service client.
//
// FACTORY LOCAL TIME
//
// Every time these calls return is Copenhagen wall clock time without an
// offset ("2026-12-01T13:00:00"), and every window sent is read as wall
// clock time too. localToInstant turns a wall clock time into the real
// instant; localClock does the reverse for the windows. A value that comes
// with "Z" or "+00:00" is the same wall clock time mislabelled (OptiCloud
// serialises its local DateTimes as if they were UTC), so a zero offset is
// ignored; any other offset is honoured.
//
// Clock changes. In the spring hour that does not exist (02:00 to 03:00 on
// the last Sunday of March) a time is moved an hour on, as the clock was. In
// the autumn hour that happens twice (02:00 to 03:00 on the last Sunday of
// October) a time is read as the second one (winter time): without an offset
// the two cannot be told apart. Only the counters per hour, which list every
// hour, can: when 02:00 comes twice, the first is the summer hour.
//
// Nothing here logs a token or calls the live API from a test: the source is
// handed in.

import { addDays, dayKey, dayStart } from "@/lib/time";
import type { OptiCloudSource } from "./opticloud-service";

/** A source that can do an authenticated GET and give back the parsed JSON body as it came. */
export interface MachineApiSource {
  getApi(path: string): Promise<unknown>;
}

export function hasMachineApi(source: OptiCloudSource): source is OptiCloudSource & MachineApiSource {
  return typeof (source as Partial<MachineApiSource>).getApi === "function";
}

// --- time ---

const clockFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Copenhagen",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function wallClock(ms: number): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const p: Record<string, number> = {};
  for (const part of clockFormat.formatToParts(new Date(ms))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second };
}

/** Copenhagen's offset from UTC at instant `ms`, in ms. */
function offsetAt(ms: number): number {
  const c = wallClock(ms);
  return Date.UTC(c.y, c.mo - 1, c.d, c.h, c.mi, c.s) - Math.floor(ms / 1000) * 1000;
}

/** The instant of a Copenhagen wall clock time given as if it were UTC (Date.UTC of its fields). */
export function wallToInstant(wallAsUtc: number): number {
  // The offsets a day before and after are the only two this time can have.
  const before = offsetAt(wallAsUtc - 86_400_000);
  const after = offsetAt(wallAsUtc + 86_400_000);
  const valid = [wallAsUtc - before, wallAsUtc - after].filter((t) => wallAsUtc - offsetAt(t) === t);
  // Both: the autumn hour that happens twice, read as the second. None: the
  // spring hour that does not exist, moved on as the clock was.
  return valid.length > 0 ? Math.max(...valid) : wallAsUtc - before;
}

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,7}))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A factory local time ("2026-12-01T13:00:00") as an instant (epoch ms). Null when it is not a time. */
export function localToInstant(value: unknown): number | null {
  if (value == null) return null;
  const text = String(value).trim();
  const day = DATE_ONLY_RE.exec(text);
  if (day) return dayStart(text);
  const m = LOCAL_RE.exec(text);
  if (!m) return null;
  const fraction = m[7] ? Number(`0.${m[7]}`) * 1000 : 0;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0) + Math.round(fraction);
  if (Number.isNaN(wall)) return null;
  const zone = m[8]?.toUpperCase();
  if (zone && zone !== "Z" && !/^[+-]00:?00$/.test(zone)) {
    const sign = zone.startsWith("-") ? -1 : 1;
    const digits = zone.slice(1).replace(":", "");
    return wall - sign * (Number(digits.slice(0, 2)) * 3_600_000 + Number(digits.slice(2)) * 60_000);
  }
  return wallToInstant(wall);
}

/** Unix seconds that hold Copenhagen wall clock time as if it were UTC (the shift timeline). */
export function localUnixToInstant(seconds: unknown): number | null {
  const n = typeof seconds === "number" ? seconds : Number(seconds);
  if (seconds == null || seconds === "" || !Number.isFinite(n)) return null;
  // Milliseconds slipped in where seconds were expected.
  const ms = n > 1e11 ? n : n * 1000;
  return wallToInstant(Math.round(ms));
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** An instant as Copenhagen wall clock text without an offset, as the windows are sent. */
export function localClock(ms: number): string {
  const c = wallClock(ms);
  return `${c.y}-${pad(c.mo)}-${pad(c.d)}T${pad(c.h)}:${pad(c.mi)}:${pad(c.s)}`;
}

/** Local days from `from` to `to`, both included, oldest first. */
export function localDaysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  return days;
}

export { dayKey as localDay };

// --- reading the answers ---

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => v != null && typeof v === "object" && !Array.isArray(v);

/** A value by key, case-insensitively. */
export function field(o: Obj, ...names: string[]): unknown {
  for (const name of names) {
    if (name in o) return o[name];
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(o)) if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * The payload of an answer: the `data` of a ResponseViewModel envelope, or
 * the body itself for the calls that answer bare. Errors in the envelope
 * (they arrive with HTTP 200) throw.
 */
export function unwrap(body: unknown): unknown {
  if (isObj(body) && "data" in body && ("errors" in body || "meta" in body || Object.keys(body).length === 1)) {
    const errors = body.errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const text = errors
        .map((e) => (isObj(e) && "message" in e ? String(e.message) : typeof e === "string" ? e : JSON.stringify(e)))
        .join("; ");
      throw new Error(`OptiCloud returned errors: ${text}`);
    }
    return body.data;
  }
  return body;
}

/** An array in the payload: the payload itself, or the first array under one of `keys`. */
function arrayIn(payload: unknown, ...keys: string[]): Obj[] {
  if (Array.isArray(payload)) return payload.filter(isObj);
  if (isObj(payload)) {
    for (const key of keys) {
      const v = field(payload, key);
      if (Array.isArray(v)) return v.filter(isObj);
    }
  }
  return [];
}

const text = (v: unknown): string | null => {
  if (v == null) return null;
  const s = String(v).trim();
  return s.length > 0 ? s : null;
};

const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  return Number.isFinite(n) ? n : null;
};

const int = (v: unknown): number | null => {
  const n = num(v);
  return n == null ? null : Math.round(n);
};

const bool = (v: unknown): boolean | null => {
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1 || v === "1") return true;
  if (v === "false" || v === 0 || v === "0") return false;
  return null;
};

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());

// --- the rows stored ---

export interface MachineStateRow {
  machine_id: string;
  start_at: string;
  end_at: string | null;
  state: "running" | "stopped";
  event_id: string | null;
  shift_name: string | null;
  duration_seconds: number | null;
  source: "event_export" | "timeline";
}

export interface MachineStopRow {
  stop_id: string;
  machine_id: string;
  start_at: string;
  end_at: string | null;
  reason: string | null;
  configuration_name: string | null;
  category_name: string | null;
  is_planned: boolean | null;
  shift_name: string | null;
  duration_seconds: number | null;
  tags: unknown[] | null;
}

export interface MachineCounterHourRow {
  machine_id: string;
  counter: string;
  hour_start: string;
  produced: number;
  rejected: number;
}

export interface MachineRunRow {
  run_key: string;
  machine_id: string;
  order_number: string;
  start_at: string;
  end_at: string | null;
  counters: { name: string; produced: number; rejected: number }[];
}

/** RunTime / DownTime (and the timeline's words or numbers) to our two states. */
export function stateOf(category: unknown): "running" | "stopped" | null {
  if (typeof category === "number") return category === 1 ? "running" : category === 2 || category === 0 ? "stopped" : null;
  const t = text(category)?.toLowerCase().replace(/[\s_-]/g, "");
  if (!t) return null;
  if (t === "runtime" || t === "running" || t === "run" || t === "1") return "running";
  if (t === "downtime" || t === "stopped" || t === "stop" || t === "down" || t === "idle" || t === "2" || t === "0") {
    return "stopped";
  }
  return null;
}

/** GetEventExport for one machine: [{machineId, events:[...]}]. */
export function parseEventExport(payload: unknown, machineId: string): MachineStateRow[] {
  const rows: MachineStateRow[] = [];
  for (const block of arrayIn(payload, "items", "machines")) {
    const id = text(field(block, "machineId"));
    if (id && id.toLowerCase() !== machineId.toLowerCase()) continue;
    for (const e of arrayIn(field(block, "events"))) {
      const start = localToInstant(field(e, "eventStart"));
      const state = stateOf(field(e, "eventCategory"));
      if (start == null || state == null) continue;
      rows.push({
        machine_id: machineId,
        start_at: iso(start)!,
        end_at: iso(localToInstant(field(e, "eventEnd"))),
        state,
        event_id: text(field(e, "eventId")),
        shift_name: text(field(e, "shiftName")),
        duration_seconds: int(field(e, "durationInSeconds", "durationInSecond")),
        source: "event_export",
      });
    }
  }
  return rows;
}

/** GetShiftTimeline: {items:[{timeLineType, start, end}]}, unix seconds of local time. */
export function parseShiftTimeline(payload: unknown, machineId: string): MachineStateRow[] {
  const rows: MachineStateRow[] = [];
  for (const item of arrayIn(payload, "items", "timeLine", "timeline")) {
    const start = localUnixToInstant(field(item, "start"));
    const state = stateOf(field(item, "timeLineType", "type"));
    if (start == null || state == null) continue;
    const end = localUnixToInstant(field(item, "end"));
    rows.push({
      machine_id: machineId,
      start_at: iso(start)!,
      end_at: iso(end),
      state,
      event_id: null,
      shift_name: null,
      duration_seconds: end == null ? null : Math.round((end - start) / 1000),
      source: "timeline",
    });
  }
  return rows;
}

/** GetRegisterStops: {eventIndividualLogs:[...], totalPage}. */
export function parseRegisterStops(payload: unknown, machineId: string): { rows: MachineStopRow[]; totalPage: number | null } {
  const rows: MachineStopRow[] = [];
  for (const s of arrayIn(payload, "eventIndividualLogs", "items")) {
    const id = text(field(s, "wasteTimeEventId"));
    const start = localToInstant(field(s, "wasteStartDate") ?? field(s, "wasteStart"));
    if (!id || start == null) continue;
    const tags = field(s, "tags");
    rows.push({
      stop_id: id,
      machine_id: machineId,
      start_at: iso(start)!,
      end_at: iso(localToInstant(field(s, "wasteEndDate") ?? field(s, "wasteEnd"))),
      reason: text(field(s, "reason")),
      configuration_name: text(field(s, "wasteConfigurationName")),
      category_name: text(field(s, "categoryName")),
      is_planned: bool(field(s, "isPlanned")),
      shift_name: text(field(s, "shiftName")),
      duration_seconds: int(field(s, "durationInSecond", "durationInSeconds")),
      tags: Array.isArray(tags) ? tags : null,
    });
  }
  const total = isObj(payload) ? int(field(payload, "totalPage")) : null;
  return { rows, totalPage: total != null && total > 0 ? total : null };
}

/** ExternalExportUnitCounterPerHour: [{startTime, value, added, rejected}]. `produced` is `value`. */
export function parseCounterHours(payload: unknown, machineId: string, counter: string): MachineCounterHourRow[] {
  const byHour = new Map<string, MachineCounterHourRow>();
  /** Rows seen per wall clock time read as the second (winter) instant. */
  const seen = new Map<number, number>();
  for (const h of arrayIn(payload, "items")) {
    let start = localToInstant(field(h, "startTime"));
    if (start == null) continue;
    // The autumn hour comes twice with the same wall clock (02:00 to 03:00).
    // localToInstant reads it as the second (winter); when the answer holds
    // it twice, the first is the summer hour, an hour earlier.
    const n = seen.get(start) ?? 0;
    seen.set(start, n + 1);
    if (n === 0 && localClock(start - 3_600_000) === localClock(start)) {
      const twice =
        arrayIn(payload, "items").filter((o) => localToInstant(field(o, "startTime")) === start).length > 1;
      if (twice) start -= 3_600_000;
    }
    const row: MachineCounterHourRow = {
      machine_id: machineId,
      counter: counter.toLowerCase(),
      hour_start: iso(start)!,
      produced: int(field(h, "value")) ?? 0,
      rejected: int(field(h, "rejected")) ?? 0,
    };
    // A third row for the same instant: the later one wins.
    byHour.set(row.hour_start, row);
  }
  return [...byHour.values()];
}

/** ExternalExportUnitInformation: [{partInformationId, shiftId, timeStart, timeEnd, isDefaultPartInfo, identifierNumber, partCounter}]. */
export function parseUnitInformation(payload: unknown, machineId: string): MachineRunRow[] {
  const rows: MachineRunRow[] = [];
  for (const r of arrayIn(payload, "items")) {
    if (bool(field(r, "isDefaultPartInfo")) === true) continue;
    const order = text(field(r, "identifierNumber"));
    const rawStart = text(field(r, "timeStart"));
    const start = localToInstant(rawStart);
    if (!order || start == null) continue;
    const counters = arrayIn(field(r, "partCounter", "partCounters")).map((c) => ({
      name: text(field(c, "friendlyName", "internalName", "name")) ?? "",
      produced: int(field(c, "produced")) ?? 0,
      rejected: int(field(c, "rejected")) ?? 0,
    }));
    rows.push({
      run_key: [machineId, text(field(r, "partInformationId")) ?? "", text(field(r, "shiftId")) ?? "", rawStart].join(":"),
      machine_id: machineId,
      order_number: order,
      start_at: iso(start)!,
      end_at: iso(localToInstant(field(r, "timeEnd"))),
      counters,
    });
  }
  return rows;
}

/** GetPartCounters/{machineId}: the internal names, lower case. */
export function parseCounterNames(payload: unknown): string[] {
  const names = new Set<string>();
  for (const c of arrayIn(payload, "items", "partCounters", "counters")) {
    const name = text(field(c, "internalName", "name"));
    if (name) names.add(name.toLowerCase());
  }
  return [...names];
}

// --- the calls ---

/** Counters per machine when the machine does not list them (docs/machine-data.md §1). */
export const KNOWN_COUNTERS: Readonly<Record<string, readonly string[]>> = {
  "ef5f0f3c-baa6-45ec-aa00-08d85ecb2d4c": ["snit", "lot"],
  "29ae359e-43bc-4ede-357d-08df4f7b5cd8": ["welds", "welded", "released", "notarrived"],
  "14fb9a26-5ef7-4c73-12ad-08df4f8d3d27": ["ind", "ud", "element", "einzel"],
  "bdd5de36-15c9-4495-1e9e-08d85ecb8d6a": ["emne"],
};

/** Stops asked for per page. */
const STOPS_PAGE_SIZE = 200;
/** Stop pages read at most per window. */
const STOPS_MAX_PAGES = 20;

const q = (params: Record<string, string>) => new URLSearchParams(params).toString();

async function get(source: MachineApiSource, path: string): Promise<unknown> {
  return unwrap(await source.getApi(path));
}

/** The counter names of a machine: from OptiCloud, else the known table, else none. */
export async function fetchCounterNames(source: MachineApiSource, machineId: string): Promise<string[]> {
  try {
    const names = parseCounterNames(await get(source, `/api/Machine/GetPartCounters/${encodeURIComponent(machineId)}`));
    if (names.length > 0) return names;
  } catch {
    // Falls back below.
  }
  return [...(KNOWN_COUNTERS[machineId.toLowerCase()] ?? [])];
}

/** The window of whole local days, as instants: [start of `from`, start of the day after `to`). */
export function windowOf(from: string, to: string): { start: number; end: number } {
  return { start: dayStart(from), end: dayStart(addDays(to, 1)) };
}

const within = (iso: string, w: { start: number; end: number }) => {
  const t = Date.parse(iso);
  return t >= w.start && t < w.end;
};

export type StatesSource = "event_export" | "timeline" | "mixed" | "none";

export interface StatesFetch {
  rows: MachineStateRow[];
  /** The local days the export has rows for: there it is the truth, and timeline rows go. */
  exportDays: string[];
  source: StatesSource;
  /** The timeline was needed but could not be read (the export rows are still good). */
  timelineError?: unknown;
}

/**
 * State periods for local days `from`..`to`. GetEventExport takes `to` as a
 * whole date, so it is asked up to the day after and trimmed. Decided per
 * local day: when the export has nothing for today (it lags, and just after
 * midnight it has yesterday but not yet today), the shift timeline of today
 * stands in for today (source 'timeline'). A throw of the export throws.
 */
export async function fetchStates(
  source: MachineApiSource,
  machineId: string,
  from: string,
  to: string,
  now: number
): Promise<StatesFetch> {
  const w = windowOf(from, to);
  const exported = parseEventExport(
    await get(source, `/api/DataExport/GetEventExport?${q({ machineId, from: `${from}T00:00:00`, to: addDays(to, 1) })}`),
    machineId
  ).filter((r) => within(r.start_at, w));
  const exportDays = [...new Set(exported.map((r) => dayKey(Date.parse(r.start_at))))].sort();
  const today = dayKey(now);
  const exportSource: StatesSource = exported.length > 0 ? "event_export" : "none";
  if (today < from || today > to || exportDays.includes(today)) {
    return { rows: exported, exportDays, source: exportSource };
  }
  let timeline: MachineStateRow[];
  try {
    timeline = parseShiftTimeline(
      await get(source, `/api/RealtimeDashboard/GetShiftTimeline?${q({ machineId })}`),
      machineId
    ).filter((r) => within(r.start_at, w) && dayKey(Date.parse(r.start_at)) === today);
  } catch (err) {
    return { rows: exported, exportDays, source: exportSource, timelineError: err };
  }
  const source2: StatesSource =
    timeline.length === 0 ? exportSource : exported.length === 0 ? "timeline" : "mixed";
  return { rows: [...exported, ...timeline], exportDays, source: source2 };
}

/**
 * Registered stops that started in local days `from`..`to`, every page.
 * `complete` is false when the page limit cut the read short.
 */
export async function fetchStops(
  source: MachineApiSource,
  machineId: string,
  from: string,
  to: string
): Promise<{ rows: MachineStopRow[]; complete: boolean }> {
  const w = windowOf(from, to);
  const rows: MachineStopRow[] = [];
  let complete = false;
  for (let page = 1; page <= STOPS_MAX_PAGES; page++) {
    const parsed = parseRegisterStops(
      await get(
        source,
        `/api/Report/GetRegisterStops?${q({
          MachineId: machineId,
          DateStart: `${from}T00:00:00`,
          DateEnd: `${to}T23:59:59`,
          page: String(page),
          pageSize: String(STOPS_PAGE_SIZE),
        })}`
      ),
      machineId
    );
    rows.push(...parsed.rows);
    if (parsed.rows.length === 0 || parsed.totalPage == null || page >= parsed.totalPage) {
      complete = true;
      break;
    }
  }
  const byId = new Map(rows.filter((r) => within(r.start_at, w)).map((r) => [r.stop_id, r]));
  return { rows: [...byId.values()], complete };
}

/**
 * Hourly counts of one counter on one local day. `to` is 23:00 of the same
 * day: a `to` at the next midnight answers zeros. Hours that have not begun
 * at `now` are left out.
 */
export async function fetchCounterDay(
  source: MachineApiSource,
  machineId: string,
  counter: string,
  day: string,
  now: number
): Promise<MachineCounterHourRow[]> {
  const w = windowOf(day, day);
  return parseCounterHours(
    await get(
      source,
      `/api/Report/ExternalExportUnitCounterPerHour?${q({
        machineId,
        unitCounterName: counter,
        from: `${day}T00:00:00`,
        to: `${day}T23:00:00`,
      })}`
    ),
    machineId,
    counter
  ).filter((r) => within(r.hour_start, w) && Date.parse(r.hour_start) <= now);
}

/** Order runs that started in local days `from`..`to`, without the hidden default order. */
export async function fetchRuns(
  source: MachineApiSource,
  machineId: string,
  from: string,
  to: string
): Promise<MachineRunRow[]> {
  const w = windowOf(from, to);
  return parseUnitInformation(
    await get(
      source,
      `/api/Report/ExternalExportUnitInformation?${q({ machineId, from: `${from}T00:00:00`, to: `${to}T23:59:59` })}`
    ),
    machineId
  ).filter((r) => within(r.start_at, w));
}
