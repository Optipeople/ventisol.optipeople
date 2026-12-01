// Fixture mode's machine data: fixtures/machine-lists.json (the four gateway
// lists) and fixtures/machine-api.json (the machine API of Schirmer, KMW
// Svejser and KMW Buffer), written by a generator from the orders 58588 to
// 58590 of fixtures/scans.json, on the days 2026-10-20 and 2026-10-21
// (referenceDay).
//
// Tests read the files as they are (machineFixtureFiles). Under `next dev`
// the scans come from the synthetic history (lib/readmodel/fixture-history.ts),
// which ends today with other order numbers, so the machine fixtures are laid
// on it (machineFixtureFor):
//
//   days     the reference day becomes the history's last working day, the
//            working day before it the one before, and so on; the time of day
//            stays.
//   orders   each fixture order becomes the history order whose first scan is
//            closest to its own (shifted) first station arrival, its elements
//            the history order's elements in the order they were first
//            scanned. Order numbers below 1000 (test parts) stay.
//   now      rows that begin after `now` are left out, later times on a row
//            that began are cleared.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadFixtureHistory } from "@/lib/readmodel/fixture-history";
import type { MasterDataRow } from "@/lib/scans";
import { addDays, dayKey, dayStart } from "@/lib/time";

export interface MachineListsFile {
  referenceDay: string;
  VentisolSchirmerParts: MasterDataRow[];
  VentisolKmwFrames: MasterDataRow[];
  VentisolKmwParts: MasterDataRow[];
  VentisolKmwBuffer: MasterDataRow[];
}

export type MachineListName = Exclude<keyof MachineListsFile, "referenceDay">;

export const MACHINE_LIST_NAMES: readonly MachineListName[] = [
  "VentisolSchirmerParts",
  "VentisolKmwFrames",
  "VentisolKmwParts",
  "VentisolKmwBuffer",
];

export interface MachineApiFixture {
  partCounters: { internalName: string; friendlyName: string }[];
  /** GetEventExport answer: [{machineId, events:[...]}]. */
  events: { machineId: string; events: { eventStart: string; eventEnd: string | null }[] }[];
  /** GetShiftTimeline answer of the reference day. */
  timeline: { items: { timeLineType: string; start: number; end: number }[] };
  stops: { wasteStart: string; wasteEnd: string | null }[];
  /** Per counter, per local day: the ExternalExportUnitCounterPerHour answer. */
  counters: Record<string, Record<string, { startTime: string }[]>>;
  runs: { timeStart: string; timeEnd: string | null }[];
}

export interface MachineApiFile {
  referenceDay: string;
  machines: Record<string, MachineApiFixture>;
}

let files: Promise<{ lists: MachineListsFile; api: MachineApiFile }> | null = null;

/** The two fixture files as they are. */
export function machineFixtureFiles(): Promise<{ lists: MachineListsFile; api: MachineApiFile }> {
  files ??= (async () => {
    const read = async <T>(name: string) =>
      JSON.parse(await readFile(join(process.cwd(), "fixtures", name), "utf8")) as T;
    return { lists: await read<MachineListsFile>("machine-lists.json"), api: await read<MachineApiFile>("machine-api.json") };
  })();
  files.catch(() => (files = null));
  return files;
}

const isWeekday = (day: string) => {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return dow >= 1 && dow <= 5;
};

/** Weekdays from `from` to `to` (negative when `from` is later). */
function weekdaysBetween(from: string, to: string): number {
  let n = 0;
  if (from <= to) for (let d = from; d < to; d = addDays(d, 1)) n += isWeekday(addDays(d, 1)) ? 1 : 0;
  else for (let d = from; d > to; d = addDays(d, -1)) n -= isWeekday(d) ? 1 : 0;
  return n;
}

export interface MachineFixture {
  lists: Record<MachineListName, MasterDataRow[]>;
  api: Record<string, MachineApiFixture>;
  /** A fixture local day to the day it is shown on. */
  mapDay: (day: string) => string;
}

const TIME_KEYS = new Set([
  "labelTime",
  "weldStart",
  "weldEnd",
  "leftWelder",
  "bufferInfeed",
  "enteredBuffer",
  "firstSeen",
  "elementComplete",
  "leftBuffer",
  "arrivedStation",
  "leftLine",
]);

const ORDER_TIME: Record<MachineListName, string> = {
  VentisolSchirmerParts: "labelTime",
  VentisolKmwFrames: "weldStart",
  VentisolKmwParts: "firstSeen",
  VentisolKmwBuffer: "time",
};

const US_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2}) (AM|PM)$/;

function parseUs(text: string): number {
  const m = US_RE.exec(text)!;
  const h = (Number(m[4]) % 12) + (m[7] === "PM" ? 12 : 0);
  return Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2]), h, Number(m[5]), Number(m[6]));
}

function formatUs(ms: number): string {
  const d = new Date(ms);
  const h = d.getUTCHours();
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()} ${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
}

let lastBuilt: { minute: number; fixture: Promise<MachineFixture> } | null = null;

/** The machine fixtures laid on the fixture history at `now`. Kept for the minute: a sync run asks it for every page and call. */
export function machineFixtureFor(now: number): Promise<MachineFixture> {
  const minute = Math.floor(now / 60_000);
  if (lastBuilt?.minute !== minute) {
    const fixture = buildMachineFixture(now);
    lastBuilt = { minute, fixture };
    fixture.catch(() => (lastBuilt = null));
  }
  return lastBuilt!.fixture;
}

async function buildMachineFixture(now: number): Promise<MachineFixture> {
  const [{ lists, api }, history] = await Promise.all([machineFixtureFiles(), loadFixtureHistory(now)]);
  const ref = lists.referenceDay;
  const last = history.days.length - 1;
  const mapDay = (day: string) => {
    const index = last + weekdaysBetween(ref, day);
    return history.days[Math.max(0, Math.min(last, index))];
  };
  // An instant keeps its local time of day on the mapped day.
  const shift = (ms: number) => {
    const day = dayKey(ms);
    return dayStart(mapDay(day)) + (ms - dayStart(day));
  };
  // Local wall clock text: only the date changes.
  const shiftLocal = (text: string | null) => (text == null ? null : `${mapDay(text.slice(0, 10))}${text.slice(10)}`);

  // Orders: by the first station arrival.
  const firstArrival = new Map<number, number>();
  for (const row of lists.VentisolKmwParts) {
    const v = row.values as Record<string, unknown>;
    if (typeof v.arrivedStation !== "string" || typeof v.orderNo !== "number") continue;
    const t = shift(Date.parse(`${v.arrivedStation}Z`));
    firstArrival.set(v.orderNo, Math.min(firstArrival.get(v.orderNo) ?? Infinity, t));
  }
  const historyFirst = new Map<number, { at: number; elements: string[] }>();
  for (const row of [...history.rows].reverse()) {
    const v = row.values as { orderNo: number; barcode: string; scanTime: string };
    const known = historyFirst.get(v.orderNo) ?? { at: Date.parse(v.scanTime), elements: [] };
    if (!known.elements.includes(v.barcode)) known.elements.push(v.barcode);
    historyFirst.set(v.orderNo, known);
  }
  const orderMap = new Map<number, number>();
  const used = new Set<number>();
  for (const [orderNo, at] of [...firstArrival].sort((a, b) => a[1] - b[1])) {
    let best: number | null = null;
    for (const [candidate, info] of historyFirst) {
      if (used.has(candidate)) continue;
      if (best == null || Math.abs(info.at - at) < Math.abs(historyFirst.get(best)!.at - at)) best = candidate;
    }
    if (best != null) {
      orderMap.set(orderNo, best);
      used.add(best);
    }
  }
  // Elements: the fixture order's elements by first arrival, onto the history order's.
  const elementMap = new Map<string, string>();
  const fixtureElements = new Map<number, string[]>();
  for (const row of [...lists.VentisolKmwParts].sort((a, b) =>
    String(a.values.arrivedStation ?? "~").localeCompare(String(b.values.arrivedStation ?? "~"))
  )) {
    const v = row.values as { orderNo: number; elementBarcode: string };
    const list = fixtureElements.get(v.orderNo) ?? [];
    if (!list.includes(v.elementBarcode)) list.push(v.elementBarcode);
    fixtureElements.set(v.orderNo, list);
  }
  for (const [orderNo, elements] of fixtureElements) {
    const target = orderMap.get(orderNo);
    if (target == null) continue;
    const theirs = historyFirst.get(target)?.elements ?? [];
    const prefix = `0${String(target).padStart(5, "0")}`;
    elements.forEach((el, i) => elementMap.set(el, theirs[i] ?? `${prefix}${el.slice(6)}`));
  }
  const mapElement = (el: string) => elementMap.get(el) ?? el;
  const mapOrder = (o: unknown) => (typeof o === "number" ? (orderMap.get(o) ?? o) : o);

  const outLists = {} as Record<MachineListName, MasterDataRow[]>;
  for (const name of MACHINE_LIST_NAMES) {
    outLists[name] = [];
    for (const row of lists[name]) {
      const v: Record<string, unknown> = { ...row.values };
      if (name === "VentisolKmwBuffer") {
        const t = shift(parseUs(String(v.time)));
        if (t > now) continue;
        v.time = formatUs(t);
        v.oldestOrderNo = mapOrder(v.oldestOrderNo);
        outLists[name].push({ id: row.id, createdDate: new Date(t + 4000).toISOString(), values: v });
        continue;
      }
      const start = shift(Date.parse(`${v[ORDER_TIME[name]]}Z`));
      if (start > now) continue;
      for (const key of TIME_KEYS) {
        if (typeof v[key] !== "string") continue;
        const t = shift(Date.parse(`${v[key]}Z`));
        v[key] = t > now ? null : new Date(t).toISOString().slice(0, 19);
      }
      if (name === "VentisolKmwParts" && v.leftBuffer == null && v.enteredBuffer != null) {
        v.status = "Buffer";
        v.location = "buffer";
      }
      const el = typeof v.elementBarcode === "string" ? v.elementBarcode : null;
      if (el) {
        const to = mapElement(el);
        for (const key of ["barcode", "scanId", "partKey", "frameKey", "partId"]) {
          if (typeof v[key] === "string") v[key] = (v[key] as string).replace(el, to);
        }
        v.elementBarcode = to;
        v.elementId = to.slice(0, 10);
      }
      v.orderNo = mapOrder(v.orderNo);
      if (typeof v.commission === "string") v.commission = String(v.orderNo);
      outLists[name].push({ id: row.id, createdDate: new Date(start + 2000).toISOString(), values: v });
    }
  }

  const outApi: Record<string, MachineApiFixture> = {};
  for (const [machineId, m] of Object.entries(api.machines)) {
    const counters: MachineApiFixture["counters"] = {};
    for (const [counter, days] of Object.entries(m.counters)) {
      counters[counter] = {};
      for (const [day, hours] of Object.entries(days)) {
        counters[counter][mapDay(day)] = hours.map((h) => ({ ...h, startTime: shiftLocal(h.startTime)! }));
      }
    }
    outApi[machineId] = {
      partCounters: m.partCounters,
      events: m.events.map((b) => ({
        ...b,
        events: b.events.map((e) => ({ ...e, eventStart: shiftLocal(e.eventStart)!, eventEnd: shiftLocal(e.eventEnd) })),
      })),
      timeline: {
        items: m.timeline.items.map((i) => {
          const day = new Date(i.start * 1000).toISOString().slice(0, 10);
          const delta = (Date.parse(`${mapDay(day)}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 1000;
          return { ...i, start: i.start + delta, end: i.end + delta };
        }),
      },
      stops: m.stops.map((s) => ({ ...s, wasteStart: shiftLocal(s.wasteStart)!, wasteEnd: shiftLocal(s.wasteEnd) })),
      counters,
      runs: m.runs.map((r) => ({ ...r, timeStart: shiftLocal(r.timeStart)!, timeEnd: shiftLocal(r.timeEnd) })),
    };
  }
  return { lists: outLists, api: outApi, mapDay };
}

/**
 * Answers a machine API path from the fixture, as OptiCloud would: windows
 * by local day, the shift timeline only for `today`. Unknown paths throw.
 */
export function answerMachineApi(api: Record<string, MachineApiFixture>, path: string, today: string): unknown {
  const [pathname, query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  const id = (params.get("machineId") ?? params.get("MachineId") ?? pathname.split("/").pop() ?? "").toLowerCase();
  const m = api[id];
  const day = (key: string) => (params.get(key) ?? "").slice(0, 10);
  const inDays = (text: string | null, from: string, to: string) => text != null && text.slice(0, 10) >= from && text.slice(0, 10) <= to;
  const envelope = (data: unknown) => ({ data, errors: [], meta: null });
  switch (pathname) {
    case `/api/Machine/GetPartCounters/${pathname.split("/").pop()}`:
      return envelope(m?.partCounters ?? []);
    case "/api/DataExport/GetEventExport": {
      // `to` is a whole date and not included.
      const from = day("from");
      const to = addDays(day("to"), -1);
      return (m?.events ?? []).map((b) => ({ ...b, events: b.events.filter((e) => inDays(e.eventStart, from, to)) }));
    }
    case "/api/RealtimeDashboard/GetShiftTimeline": {
      const items = (m?.timeline.items ?? []).filter((i) => new Date(i.start * 1000).toISOString().slice(0, 10) === today);
      return envelope({ items });
    }
    case "/api/Report/GetRegisterStops": {
      const rows = (m?.stops ?? []).filter((s) => inDays(s.wasteStart, day("DateStart"), day("DateEnd")));
      return envelope({ eventIndividualLogs: rows, totalPage: 1 });
    }
    case "/api/Report/ExternalExportUnitCounterPerHour": {
      const counter = (params.get("unitCounterName") ?? "").toLowerCase();
      return envelope(m?.counters[counter]?.[day("from")] ?? []);
    }
    case "/api/Report/ExternalExportUnitInformation":
      return envelope((m?.runs ?? []).filter((r) => inDays(r.timeStart, day("from"), day("to"))));
    default:
      throw new Error(`OptiCloud ${pathname} failed: 404.`);
  }
}
