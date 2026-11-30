import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { eventField, parseBarcode, parseScanEvent, toEndEvent, type Direction, type Scan } from "@/lib/scans";
import { at, pass, scan } from "@/lib/test-helpers";
import { DEFAULT_CALENDAR } from "./calendar";
import { pairHistory, type PairedInterval } from "./pairing";

// ---------------------------------------------------------------------------
// The shared vectors (docs/scan-rules-vectors.json), as its _doc says to run
// them, and once more over the full history with no read window: the read
// model has no window, and must still count the same.
// ---------------------------------------------------------------------------

interface VectorEvent {
  id: string;
  barcode: string;
  stationNo: number;
  station: string;
  stationKind: string;
  direction: Direction;
  /** The row's Event; missing means Scan. */
  event?: string;
  time: string;
  durationSec: number | null;
}

interface VectorCase {
  name: string;
  now: string;
  todayStart: string;
  windowStart: string;
  /** "Max i gang" per station number, as a string key. A station not listed has 1. */
  maxOpen?: Record<string, number>;
  /** Waits for a rule not built yet (see the file's _doc). Skipped until its tag is in BUILT. */
  needs?: string;
  events: VectorEvent[];
  expected: {
    /** endEvent ShiftEnd: auto-stopped. activeSec: compared when given. */
    done: { barcode: string; stationNo: number; start: string; end: string; activeSec?: number; endEvent?: string }[];
    /** beforeSec: compared when given. */
    inProgress: { stationNo: number; barcode: string; since: string; beforeSec?: number }[];
    /** Missing means none. */
    paused?: { stationNo: number; barcode: string; since: string; beforeSec: number }[];
  };
}

const file = fileURLToPath(new URL("../../../../docs/scan-rules-vectors.json", import.meta.url));
const { cases } = JSON.parse(readFileSync(file, "utf8")) as { cases: VectorCase[] };
const ms = (iso: string) => Date.parse(iso);

// The "needs" tags this pairing follows.
const BUILT: string[] = ["shift-end", "events", "checkout"];
const ready = cases.filter((c) => !c.needs || BUILT.includes(c.needs));
const waiting = cases.filter((c) => !ready.includes(c));

function toScan(e: VectorEvent): Scan {
  const parts = parseBarcode(e.barcode);
  if (!parts) throw new Error(`bad barcode in vectors: ${e.barcode}`);
  return { ...parts, id: e.id, barcode: e.barcode, station: e.station, stationNo: e.stationNo, stationKind: e.stationKind, direction: e.direction, time: ms(e.time), durationSec: e.durationSec, device: null, ...eventField(e.event) };
}

const maxOpenOf = (c: VectorCase) =>
  Object.fromEntries(Object.entries(c.maxOpen ?? {}).map(([stationNo, n]) => [Number(stationNo), n]));

/** In progress compares sorted by stationNo, then since, then barcode. */
const byStationSince = (
  a: { stationNo: number; since: number; barcode: string },
  b: { stationNo: number; since: number; barcode: string }
) => a.stationNo - b.stationNo || a.since - b.since || a.barcode.localeCompare(b.barcode);

/**
 * The vectors' records are chains: the passes of one element at one station
 * joined where a pass ended by a Pause is followed by one started by a
 * Resume. The read model keeps the passes (and numbers them one visit); this
 * joins them back, with the paused row (if any) at the chain's end.
 */
interface Chain {
  passes: PairedInterval[];
  paused: PairedInterval | null;
}

function chains(intervals: PairedInterval[]): Chain[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const out: Chain[] = [];
  const last = new Map<string, Chain>();
  for (const iv of sorted) {
    if (iv.status === "missing_out") continue;
    const key = `${iv.barcode}|${iv.stationNo}`;
    const prev = last.get(key);
    const tail = prev?.passes[prev.passes.length - 1];
    if (iv.status === "paused") {
      if (prev && tail?.outScanId === iv.outScanId) prev.paused = iv;
      else throw new Error(`a paused row with no pass before it: ${iv.id}`);
      continue;
    }
    if (prev && !prev.paused && tail?.status === "done" && tail.endEvent === "pause" && iv.startEvent === "resume") {
      prev.passes.push(iv);
      continue;
    }
    const chain = { passes: [iv], paused: null };
    out.push(chain);
    last.set(key, chain);
  }
  return out;
}

const secs = (passes: PairedInterval[]) => passes.reduce((n, p) => n + ((p.end as number) - p.start) / 1000, 0);

function check(c: VectorCase, scans: Scan[]) {
  const intervals = pairHistory(scans, { now: ms(c.now), maxOpen: maxOpenOf(c) });
  const all = chains(intervals);
  const tailOf = (ch: Chain) => ch.passes[ch.passes.length - 1];
  const done = all
    .filter((ch) => tailOf(ch).status === "done" && !ch.paused && (tailOf(ch).end as number) >= ms(c.todayStart))
    .map((ch) => ({
      barcode: ch.passes[0].barcode,
      stationNo: ch.passes[0].stationNo,
      start: ch.passes[0].start,
      end: tailOf(ch).end,
      activeSec: secs(ch.passes),
      endEvent: tailOf(ch).endEvent,
      autoStopped: tailOf(ch).autoStopped,
    }))
    .sort((a, b) => (a.end as number) - (b.end as number) || a.stationNo - b.stationNo || a.barcode.localeCompare(b.barcode));
  const expectedDone = c.expected.done
    .map((d) => ({
      barcode: d.barcode,
      stationNo: d.stationNo,
      start: ms(d.start),
      end: ms(d.end),
      activeSec: d.activeSec ?? (ms(d.end) - ms(d.start)) / 1000,
      endEvent: toEndEvent(parseScanEvent(d.endEvent)),
      autoStopped: d.endEvent === "ShiftEnd",
    }))
    .sort((a, b) => a.end - b.end || a.stationNo - b.stationNo || a.barcode.localeCompare(b.barcode));
  expect(done).toEqual(expectedDone);

  const withBefore = c.expected.inProgress.some((p) => p.beforeSec != null);
  const inProgress = all
    .filter((ch) => tailOf(ch).status === "open")
    .map((ch) => ({
      stationNo: tailOf(ch).stationNo,
      barcode: tailOf(ch).barcode,
      since: tailOf(ch).start,
      ...(withBefore ? { beforeSec: secs(ch.passes.slice(0, -1)) } : {}),
    }))
    .sort(byStationSince);
  const expectedInProgress = c.expected.inProgress
    .map((p) => ({
      stationNo: p.stationNo,
      barcode: p.barcode,
      since: ms(p.since),
      ...(withBefore ? { beforeSec: p.beforeSec ?? 0 } : {}),
    }))
    .sort(byStationSince);
  expect(inProgress).toEqual(expectedInProgress);

  const paused = all
    .filter((ch) => ch.paused)
    .map((ch) => ({ stationNo: ch.paused!.stationNo, barcode: ch.paused!.barcode, since: ch.paused!.start, beforeSec: secs(ch.passes) }))
    .sort(byStationSince);
  const expectedPaused = (c.expected.paused ?? [])
    .map((p) => ({ stationNo: p.stationNo, barcode: p.barcode, since: ms(p.since), beforeSec: p.beforeSec }))
    .sort(byStationSince);
  expect(paused).toEqual(expectedPaused);
}

describe("shared scan-rule vectors against pairHistory", () => {
  it("has cases", () => expect(cases.length).toBeGreaterThan(0));

  it.skip.each(waiting.map((c) => [c.name] as const))("waits for its rule: %s", () => {});

  it.each(ready.map((c) => [c.name, c] as const))("windowed: %s", (_n, c) => {
    check(c, c.events.map(toScan).filter((s) => s.time >= ms(c.windowStart)));
  });

  it.each(ready.map((c) => [c.name, c] as const))("full history: %s", (_n, c) => {
    check(c, c.events.map(toScan));
  });
});

// ---------------------------------------------------------------------------
// What the read model adds: missing scan-outs, visits, scan ids
// ---------------------------------------------------------------------------

const NOW = at("12:00");

describe("pairHistory", () => {
  it("keeps the scan ids of a pair", () => {
    const [a, b] = pass(at("07:00"), at("07:10"));
    const [iv] = pairHistory([b, a], { now: NOW });
    expect(iv).toMatchObject({ id: a.id, inScanId: a.id, outScanId: b.id, status: "done", visit: 1, stationKind: "assembly" });
  });

  it("an In with no Out is open while recent, a missing scan-out after 36 hours", () => {
    const open = scan("In", at("07:00"));
    expect(pairHistory([open], { now: at("07:00") + 36 * 3_600_000 })[0]).toMatchObject({ status: "open", end: null, visit: 1 });
    expect(pairHistory([open], { now: at("07:00") + 36 * 3_600_000 + 1 })[0]).toMatchObject({
      status: "missing_out",
      missingReason: "stale",
      end: null,
      visit: null,
    });
  });

  it("the stale limit is a parameter", () => {
    const open = scan("In", at("07:00"));
    expect(pairHistory([open], { now: at("09:01"), staleOpenSeconds: 7200 })[0].status).toBe("missing_out");
  });

  it("a double In keeps the later one and lists the earlier as a missing scan-out", () => {
    const first = scan("In", at("07:00"));
    const second = scan("In", at("07:30"));
    const out = scan("Out", at("07:40"), { durationSec: 600 });
    const ivs = pairHistory([first, second, out], { now: NOW });
    expect(ivs.map((iv) => [iv.id, iv.status, iv.missingReason, iv.visit])).toEqual([
      [first.id, "missing_out", "superseded", null],
      [second.id, "done", null, 1],
    ]);
  });

  it("a missing scan-out does not make the next pass a rework", () => {
    const ivs = pairHistory(
      [scan("In", at("07:00")), ...pass(at("08:00"), at("08:10")), ...pass(at("09:30"), at("09:35"))],
      { now: NOW }
    );
    expect(ivs.map((iv) => iv.visit)).toEqual([null, 1, 2]);
  });

  it("a pass back after a short pause continues the visit, a longer gap is rework", () => {
    const ivs = pairHistory(
      [
        ...pass(at("07:00"), at("09:30")),
        ...pass(at("10:30"), at("11:00")), // back exactly 60 min later: a pause
        ...pass(at("12:01"), at("12:10")), // back after 61 min: rework
      ],
      { now: NOW }
    );
    expect(ivs.map((iv) => iv.visit)).toEqual([1, 1, 2]);
  });

  it("with a calendar the gap is shift time, so the night is a pause", () => {
    const next = "2026-10-22";
    const scans = [
      ...pass(at("13:00"), at("13:50")),
      ...pass(at("06:20", next), at("07:00", next)), // 10 + 20 min of shift: a pause
      ...pass(at("08:30", next), at("09:00", next)), // 90 min of shift: rework
    ];
    const later = at("12:00", next);
    expect(pairHistory(scans, { now: later, calendar: DEFAULT_CALENDAR }).map((iv) => iv.visit)).toEqual([1, 1, 2]);
    // Wall clock, as without a calendar, the night is long enough to be rework.
    expect(pairHistory(scans, { now: later }).map((iv) => iv.visit)).toEqual([1, 2, 3]);
  });

  it("a short gap is still rework when the element was at another station in between", () => {
    const ivs = pairHistory(
      [
        ...pass(at("07:00"), at("07:10")),
        ...pass(at("07:12"), at("07:20"), { station: "Station 20", stationNo: 2 }),
        ...pass(at("07:25"), at("07:30")),
      ],
      { now: NOW }
    );
    expect(ivs.map((iv) => [iv.stationNo, iv.visit])).toEqual([[1, 1], [2, 1], [1, 2]]);
  });

  it("rework visits are numbered per station", () => {
    const ivs = pairHistory(
      [
        ...pass(at("07:00"), at("07:10")),
        ...pass(at("07:20"), at("07:30"), { station: "Station 20", stationNo: 2 }),
        ...pass(at("08:00"), at("08:05")),
      ],
      { now: NOW }
    );
    expect(ivs.map((iv) => [iv.stationNo, iv.visit])).toEqual([[1, 1], [2, 1], [1, 2]]);
  });

  it("two elements open at one station: the earlier is a missing scan-out", () => {
    const a = scan("In", at("07:00"));
    const b = scan("In", at("07:30"), { barcode: "058556050102", piece: 2 });
    const ivs = pairHistory([a, b], { now: NOW });
    expect(ivs.map((iv) => [iv.id, iv.status])).toEqual([[a.id, "missing_out"], [b.id, "open"]]);
  });

  it("an open In older than another order's open In at the station is a missing scan-out", () => {
    const a = scan("In", at("07:00"));
    expect(pairHistory([a], { now: NOW, otherOpenInsByStation: { 1: [at("08:00")] } })[0]).toMatchObject({
      status: "missing_out",
      missingReason: "superseded",
    });
    expect(pairHistory([a], { now: NOW, otherOpenInsByStation: { 1: [at("06:00")], 2: [at("09:00")] } })[0].status).toBe("open");
    // A tie in time: the In handed in stays open, as before.
    expect(pairHistory([a], { now: NOW, otherOpenInsByStation: { 1: [at("07:00")] } })[0].status).toBe("open");
  });

  it("at a station with Max i gang 3, three elements are open at once and a fourth supersedes the oldest", () => {
    const el = (piece: number, time: number) =>
      scan("In", time, { barcode: `0585560501${String(piece).padStart(2, "0")}`, piece });
    const ins = [el(1, at("07:00")), el(2, at("07:10")), el(3, at("07:20"))];
    expect(pairHistory(ins, { now: NOW, maxOpen: { 1: 3 } }).map((iv) => iv.status)).toEqual(["open", "open", "open"]);
    // The other stations keep 1.
    expect(pairHistory(ins, { now: NOW, maxOpen: { 2: 3 } }).map((iv) => iv.status)).toEqual([
      "missing_out",
      "missing_out",
      "open",
    ]);
    const ivs = pairHistory([...ins, el(4, at("07:30"))], { now: NOW, maxOpen: { 1: 3 } });
    expect(ivs.map((iv) => [iv.piece, iv.status, iv.missingReason])).toEqual([
      [1, "missing_out", "superseded"],
      [2, "open", null],
      [3, "open", null],
      [4, "open", null],
    ]);
  });

  it("at a station with Max i gang 3, the open Ins of other orders take their places too", () => {
    const a = scan("In", at("07:00"));
    const b = scan("In", at("07:20"), { barcode: "058556050102", piece: 2 });
    const others = { 1: [at("07:10"), at("07:30")] };
    const ivs = pairHistory([a, b], { now: NOW, maxOpen: { 1: 3 }, otherOpenInsByStation: others });
    expect(ivs.map((iv) => [iv.id, iv.status])).toEqual([[a.id, "missing_out"], [b.id, "open"]]);
    expect(
      pairHistory([a, b], { now: NOW, maxOpen: { 1: 4 }, otherOpenInsByStation: others }).map((iv) => iv.status)
    ).toEqual(["open", "open"]);
  });

  it("an Out with no In is timed back from DurationSec, over any distance", () => {
    const out = scan("Out", at("07:00"), { durationSec: 5 * 86_400 });
    expect(pairHistory([out], { now: NOW })[0]).toMatchObject({
      start: at("07:00") - 5 * 86_400_000,
      end: at("07:00"),
      startEstimated: true,
      inScanId: null,
      outScanId: out.id,
    });
  });

  it("pairs over weeks: there is no read window", () => {
    const a = scan("In", at("07:00", "2026-09-01"));
    const b = scan("Out", at("07:00", "2026-10-20"));
    expect(pairHistory([a, b], { now: NOW })[0]).toMatchObject({ status: "done", start: a.time, end: b.time, startEstimated: false });
  });

  it("a scan with no station number gets station 0", () => {
    const [iv] = pairHistory(pass(at("07:00"), at("07:10"), { stationNo: null }), { now: NOW });
    expect(iv).toMatchObject({ stationNo: 0, status: "done" });
  });
});

// ---------------------------------------------------------------------------
// Stop at shift end (docs/plan-shift-end.md §4.6, §7.2)
// ---------------------------------------------------------------------------

describe("pairHistory at shift end", () => {
  const NEXT_DAY = "2026-10-22";

  it("a ShiftEnd Out ends the pass like any Out, auto-stopped", () => {
    const a = scan("In", at("13:20"));
    const b = scan("Out", at("14:00"), { event: "ShiftEnd", durationSec: 2400 });
    expect(pairHistory([a, b], { now: NOW + 86_400_000 })[0]).toMatchObject({
      status: "done",
      start: a.time,
      end: b.time,
      endEvent: "shift_end",
      autoStopped: true,
      outScanId: b.id,
    });
  });

  it("a late Out within 12 hours ends the pass instead; the ShiftEnd is ignored", () => {
    const a = scan("In", at("13:20"));
    const b = scan("Out", at("14:00"), { event: "ShiftEnd", durationSec: 2400 });
    const late = scan("Out", at("15:10"), { durationSec: 6600 });
    const ivs = pairHistory([a, b, late], { now: NOW + 86_400_000 });
    expect(ivs).toHaveLength(1);
    expect(ivs[0]).toMatchObject({ start: a.time, end: late.time, endEvent: null, autoStopped: false, outScanId: late.id });
  });

  it("a late Out more than 12 hours after is skipped, not a second pass", () => {
    const a = scan("In", at("13:20"));
    const b = scan("Out", at("14:00"), { event: "ShiftEnd", durationSec: 2400 });
    const late = scan("Out", at("07:00", NEXT_DAY), { durationSec: 63_600 });
    const ivs = pairHistory([a, b, late], { now: at("12:00", NEXT_DAY) });
    expect(ivs.map((iv) => [iv.start, iv.end, iv.autoStopped])).toEqual([[a.time, b.time, true]]);
  });

  it("the next morning's pass after an auto-stop continues the visit, not rework", () => {
    const a = scan("In", at("13:20"));
    const b = scan("Out", at("14:00"), { event: "ShiftEnd", durationSec: 2400 });
    // Wall clock: 17 hours, far over the 60 minute pause.
    const [c, d] = pass(at("07:00", NEXT_DAY), at("07:30", NEXT_DAY));
    const ivs = pairHistory([a, b, c, d], { now: at("12:00", NEXT_DAY) });
    expect(ivs.map((iv) => [iv.visit, iv.autoStopped])).toEqual([
      [1, true],
      [1, false],
    ]);
    // The same gap after a scan-out is rework.
    const [e, f] = pass(at("13:20"), at("14:00"));
    expect(pairHistory([e, f, c, d], { now: at("12:00", NEXT_DAY) }).map((iv) => iv.visit)).toEqual([1, 2]);
  });

  it("a Mark never pairs; one with ShiftEnd after a Pause Out marks that pass auto-stopped", () => {
    const a = scan("In", at("08:00"));
    const b = scan("Out", at("08:30"), { event: "Pause", durationSec: 1800 });
    const mark = scan("Mark", at("14:00"), { event: "ShiftEnd" });
    const ivs = pairHistory([a, b, mark], { now: NOW + 86_400_000 });
    expect(ivs).toHaveLength(1);
    expect(ivs[0]).toMatchObject({ start: a.time, end: b.time, endEvent: "shift_end", autoStopped: true });
    // A Mark alone is nothing.
    expect(pairHistory([scan("Mark", at("14:00"), { event: "Hold" })], { now: NOW })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Command cards: PAUSE, START (Resume), HOLD (docs/plan-scan-commands.md §8.2)
// ---------------------------------------------------------------------------

describe("pairHistory with pauses", () => {
  const STATION_30 = { station: "Station 30", stationNo: 3 };

  it("keeps a paused element as one paused row, besides its done pass", () => {
    const a = scan("In", at("08:00"), STATION_30);
    const b = scan("Out", at("10:00"), { ...STATION_30, event: "Pause", durationSec: 7200 });
    const ivs = pairHistory([a, b], { now: at("11:00") });
    expect(ivs.map((iv) => [iv.status, iv.start, iv.end, iv.visit, iv.startEvent, iv.endEvent])).toEqual([
      ["done", a.time, b.time, 1, null, "pause"],
      ["paused", b.time, null, null, "pause", null],
    ]);
    expect(ivs[1]).toMatchObject({ id: `${b.id}:pause`, inScanId: null, outScanId: b.id, stationNo: 3 });
  });

  it("a 2 hour pause is visit 1: the Resume continues the visit", () => {
    const scans = [
      scan("In", at("08:00"), STATION_30),
      scan("Out", at("09:00"), { ...STATION_30, event: "Pause", durationSec: 3600 }),
      scan("In", at("11:00"), { ...STATION_30, event: "Resume" }),
      scan("Out", at("11:30"), { ...STATION_30, event: "Hold", durationSec: 1800 }),
    ];
    for (const calendar of [undefined, DEFAULT_CALENDAR]) {
      const ivs = pairHistory(scans, { now: at("12:00"), calendar });
      expect(ivs.map((iv) => [iv.status, iv.visit, iv.startEvent, iv.endEvent])).toEqual([
        ["done", 1, null, "pause"],
        ["done", 1, "resume", "hold"],
      ]);
    }
    // The same gap with an ordinary scan back in is rework.
    const plain = [scans[0], scans[1], scan("In", at("11:00"), STATION_30), scans[3]];
    expect(pairHistory(plain, { now: at("12:00") }).map((iv) => iv.visit)).toEqual([1, 2]);
  });

  it("a resumed element is in progress again, and no longer paused", () => {
    const scans = [
      scan("In", at("08:00"), STATION_30),
      scan("Out", at("09:00"), { ...STATION_30, event: "Pause", durationSec: 3600 }),
      scan("In", at("09:15"), { ...STATION_30, event: "Resume" }),
    ];
    expect(pairHistory(scans, { now: at("10:00") }).map((iv) => [iv.status, iv.startEvent, iv.visit])).toEqual([
      ["done", null, 1],
      ["open", "resume", 1],
    ]);
  });

  it("a Mark closes a pause: the pass ends with its event, and nothing is paused", () => {
    const a = scan("In", at("08:00"), STATION_30);
    const b = scan("Out", at("08:20"), { ...STATION_30, event: "Pause", durationSec: 1200 });
    const mark = scan("Mark", at("08:50"), { ...STATION_30, event: "Hold" });
    const ivs = pairHistory([a, b, mark], { now: at("12:00") });
    expect(ivs.map((iv) => [iv.status, iv.end, iv.endEvent])).toEqual([["done", b.time, "hold"]]);
  });

  it("a stale pause writes nothing: the pause simply ended", () => {
    const a = scan("In", at("08:00"), STATION_30);
    const b = scan("Out", at("09:00"), { ...STATION_30, event: "Pause", durationSec: 3600 });
    const fresh = pairHistory([a, b], { now: b.time + 36 * 3_600_000 });
    expect(fresh.map((iv) => iv.status)).toEqual(["done", "paused"]);
    const stale = pairHistory([a, b], { now: b.time + 36 * 3_600_000 + 1 });
    expect(stale.map((iv) => [iv.status, iv.endEvent])).toEqual([["done", "pause"]]);
  });

  it("a PAUSE and a START in the same second: the Pause Out ends the pass, the Resume opens the next", () => {
    const a = scan("In", at("10:00"), STATION_30);
    const b = scan("Out", at("10:30"), { ...STATION_30, event: "Pause", durationSec: 1800 });
    const c = scan("In", at("10:30"), { ...STATION_30, event: "Resume" });
    // Handed in either way round.
    for (const scans of [[a, b, c], [a, c, b]]) {
      const ivs = pairHistory(scans, { now: at("11:00") });
      expect(ivs.map((iv) => [iv.status, iv.start, iv.end, iv.startEvent, iv.endEvent, iv.visit])).toEqual([
        ["done", a.time, b.time, null, "pause", 1],
        ["open", c.time, null, "resume", null, 1],
      ]);
    }
  });

  it("a late Pause Out after a ShiftEnd ends that pass on pause: the element is paused", () => {
    const a = scan("In", at("13:20"), STATION_30);
    const b = scan("Out", at("14:00"), { ...STATION_30, event: "ShiftEnd", durationSec: 2400 });
    const late = scan("Out", at("14:30"), { ...STATION_30, event: "Pause", durationSec: 4200 });
    const ivs = pairHistory([a, b, late], { now: at("15:00") });
    expect(ivs.map((iv) => [iv.status, iv.start, iv.end, iv.endEvent])).toEqual([
      ["done", a.time, late.time, "pause"],
      ["paused", late.time, null, null],
    ]);
    // A Mark still closes it.
    const mark = scan("Mark", at("14:45"), { ...STATION_30, event: "Hold" });
    expect(pairHistory([a, b, late, mark], { now: at("15:00") }).map((iv) => [iv.status, iv.endEvent])).toEqual([
      ["done", "hold"],
    ]);
  });

  it("a paused element scanned anywhere since is not paused here", () => {
    const scans = [
      scan("In", at("08:00"), STATION_30),
      scan("Out", at("09:00"), { ...STATION_30, event: "Pause", durationSec: 3600 }),
      scan("In", at("09:30"), { station: "Station 40", stationNo: 4 }),
    ];
    expect(pairHistory(scans, { now: at("10:00") }).map((iv) => [iv.status, iv.stationNo])).toEqual([
      ["done", 3],
      ["open", 4],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Pakning: check-outs and undos (docs/plan-packing-checklist.md §5, §7)
// ---------------------------------------------------------------------------

describe("pairHistory with check-outs", () => {
  const PACK = { station: "Pakning", stationNo: 7, stationKind: "Packing" };
  const checkOut = (time: number, extra: Partial<Scan> = {}) =>
    scan("Out", time, { ...PACK, event: "CheckedOut", durationSec: 0, ...extra });
  const undo = (time: number, extra: Partial<Scan> = {}) => scan("Mark", time, { ...PACK, event: "Undo", ...extra });

  it("a check-out with no In is a done pass of no length, isCheckout", () => {
    const c = checkOut(at("08:00"));
    const [iv] = pairHistory([c], { now: NOW });
    expect(iv).toMatchObject({
      status: "done",
      start: c.time,
      end: c.time,
      stationKind: "packing",
      endEvent: "checked_out",
      isCheckout: true,
      startEstimated: true,
      outScanId: c.id,
      visit: 1,
    });
  });

  it("an ordinary pass is not a check-out", () => {
    expect(pairHistory(pass(at("07:00"), at("07:10")), { now: NOW })[0].isCheckout).toBe(false);
  });

  it("an Undo at the same time as its check-out still cancels it", () => {
    expect(pairHistory([undo(at("08:00")), checkOut(at("08:00"))], { now: NOW })).toEqual([]);
  });

  it("an Undo cancels only a check-out at its own station and of its own element", () => {
    const keep = checkOut(at("08:00"));
    const other = checkOut(at("08:01"), { barcode: "058556050102", piece: 2 });
    const ivs = pairHistory([keep, other, undo(at("08:02"), { station: "Pakning 2", stationNo: 8 })], { now: NOW });
    expect(ivs.map((iv) => iv.id)).toEqual([keep.id, other.id]);
    const after = pairHistory([keep, other, undo(at("08:02"), { barcode: "058556050102", piece: 2 })], { now: NOW });
    expect(after.map((iv) => iv.id)).toEqual([keep.id]);
  });

  it("an Undo before a check-out does not cancel it", () => {
    const c = checkOut(at("08:00"));
    expect(pairHistory([undo(at("07:59")), c], { now: NOW }).map((iv) => iv.id)).toEqual([c.id]);
  });

  it("an Undo never touches an ordinary pass at packing", () => {
    const [a, b] = pass(at("07:00"), at("07:10"), PACK);
    expect(pairHistory([a, b, undo(at("07:20"))], { now: NOW })).toHaveLength(1);
  });

  it("a check-out after a ShiftEnd is its own pass, not a late Out", () => {
    const a = scan("In", at("13:00"), PACK);
    const b = scan("Out", at("14:00"), { ...PACK, event: "ShiftEnd", durationSec: 3600 });
    const c = checkOut(at("15:00"));
    const ivs = pairHistory([a, b, c], { now: NOW + 86_400_000 });
    expect(ivs.map((iv) => [iv.start, iv.end, iv.endEvent, iv.isCheckout])).toEqual([
      [a.time, b.time, "shift_end", false],
      [c.time, c.time, "checked_out", true],
    ]);
  });
});
