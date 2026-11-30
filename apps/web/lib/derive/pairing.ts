// Pairing over the full scan history. The same rules as the station screen
// and lib/report.ts (docs/opticloud-scans.md, "Rules"), with two differences
// that only add information:
//
//   - lib/report.ts drops an In that never got its Out. Here it is kept as an
//     interval with status "missing_out", so Indstillinger can list it. It
//     never counts in any time or count.
//   - There is no 36 hour read window. The 36 hours only decide when an open
//     In stops being "in progress" and becomes a missing scan-out.
//
// docs/scan-rules-vectors.json runs against this in pairing.test.ts.

import { dedupeScans, LATE_OUT_MAX_MS, maxOpenAt, numberVisits, stationKey, type MaxOpen } from "@/lib/report";
import { isPacking, toEndEvent, type EndEvent, type Scan } from "@/lib/scans";
import { workingMsBetween } from "./calendar";
import { DEFAULT_PARAMS, type IntervalStatus, type MissingReason, type StationKind, type WorkCalendar } from "./types";

export interface PairedInterval {
  /** The In scan's id, or the Out scan's when the In is missing. */
  id: string;
  barcode: string;
  orderNo: number;
  position: number | null;
  subPosition: number | null;
  piece: number | null;
  station: string;
  /** 0 when the scan carried no station number. */
  stationNo: number;
  stationKind: StationKind;
  /** Epoch ms. */
  start: number;
  /** Epoch ms. Null while open and on a missing scan-out. */
  end: number | null;
  status: IntervalStatus;
  missingReason: MissingReason | null;
  startEstimated: boolean;
  /** 1 for the first pass, 2+ for rework. Null on a missing scan-out. */
  visit: number | null;
  inScanId: string | null;
  outScanId: string | null;
  /**
   * The Event of the row that ended the pass (core.station_intervals.end_event):
   * shift_end when the station stopped it at shift end. Null for an ordinary
   * Out, and while open or missing.
   */
  endEvent: EndEvent | null;
  /**
   * The Event of the row that started the pass (core.station_intervals.start_event):
   * resume when a START after a PAUSE scanned it in again, pause on a paused
   * row (it starts at the pause). Null for an ordinary In, and when the In is
   * missing.
   */
  startEvent: EndEvent | null;
  /** Stopped by the station at shift end, not scanned out (endEvent shift_end). */
  autoStopped: boolean;
  /**
   * Ended by a check-out at a Pakning station (endEvent checked_out,
   * docs/plan-packing-checklist.md §5): a moment, not a measured time. It
   * counts as a pass at packing, never in a time per piece.
   */
  isCheckout: boolean;
}

export interface PairOptions {
  now: number;
  /** Default 36 hours, as the station app. */
  staleOpenSeconds?: number;
  /** "Max i gang" per station number (config.stations.max_open). A station not listed has 1. */
  maxOpen?: MaxOpen;
  /** See DeriveContext.otherOpenInsByStation. */
  otherOpenInsByStation?: Record<number, number[]>;
  /**
   * Shifts: the gap before a pass back at the same station is measured in
   * shift time, so out at the end of the day and in the next morning is a
   * pause, not rework. Left out: wall clock.
   */
  calendar?: WorkCalendar;
}

/**
 * On a tie: an ordinary In, a Pause Out, a Resume In, any other Out, a Mark.
 * An In before an Out so a zero-length pass still pairs; a Pause Out before
 * the Resume In of a START in the same second, or the Resume would supersede
 * the running pass and the Pause Out pair with nothing; a Mark (closing a
 * pause, an Undo) after the Out it is about.
 */
function tieRank(s: Scan): number {
  if (s.direction === "Mark") return 4;
  if (s.direction === "In") return s.event === "Resume" ? 2 : 0;
  return s.event === "Pause" ? 1 : 3;
}

/** Chronological; on a tie as `tieRank`. */
function byTime(a: Scan, b: Scan): number {
  if (a.time !== b.time) return a.time - b.time;
  return tieRank(a) - tieRank(b);
}

const pairKey = (s: Scan) => `${s.barcode}\u0000${stationKey(s)}`;

export function kindOf(scan: Pick<Scan, "stationKind">): StationKind {
  return isPacking(scan) ? "packing" : "assembly";
}

function make(scan: Scan, start: number, end: number | null, extra: Partial<PairedInterval>): PairedInterval {
  return {
    id: scan.id,
    barcode: scan.barcode,
    orderNo: scan.orderNo,
    position: scan.position,
    subPosition: scan.subPosition,
    piece: scan.piece,
    station: scan.station,
    stationNo: scan.stationNo ?? 0,
    stationKind: kindOf(scan),
    start,
    end,
    status: "done",
    missingReason: null,
    startEstimated: false,
    visit: null,
    inScanId: null,
    outScanId: null,
    endEvent: null,
    startEvent: null,
    autoStopped: false,
    isCheckout: false,
    ...extra,
  };
}

/** How an Out (or a Mark closing a pause) ends its pass. */
function ending(row: Scan): Pick<PairedInterval, "endEvent" | "autoStopped" | "isCheckout"> {
  const endEvent = toEndEvent(row.event);
  return { endEvent, autoStopped: endEvent === "shift_end", isCheckout: endEvent === "checked_out" };
}

/** Where an interval ends for counting: its Out, or now while it is open. */
export function endOrNow(iv: Pick<PairedInterval, "start" | "end">, now: number): number {
  return iv.end ?? Math.max(iv.start, now);
}

/**
 * The open Ins that are in progress: per station the latest, as many as its
 * "Max i gang", where the open Ins of other orders at the station take their
 * place too. One of these wins a tie in time against another order's (as
 * before there was a max), and among these the one handed in first.
 */
function inProgress(fresh: Scan[], opts: PairOptions): Set<Scan> {
  const byStation = new Map<string, Scan[]>();
  for (const scan of fresh) {
    const key = stationKey(scan);
    const list = byStation.get(key);
    if (list) list.push(scan);
    else byStation.set(key, [scan]);
  }
  const kept = new Set<Scan>();
  for (const list of byStation.values()) {
    const stationNo = list[0].stationNo;
    const others = stationNo != null ? (opts.otherOpenInsByStation?.[stationNo] ?? []) : [];
    // Own first, then the others; the stable sort keeps that order on a tie.
    const entries = [...list.map((scan) => ({ time: scan.time, scan })), ...others.map((time) => ({ time, scan: null }))];
    entries.sort((a, b) => b.time - a.time);
    for (const e of entries.slice(0, maxOpenAt(opts.maxOpen, stationNo))) if (e.scan) kept.add(e.scan);
  }
  return kept;
}

/**
 * Pairs In and Out per station (StationNo) and barcode over whatever scans
 * are handed in, oldest first; on a tie in time as `tieRank`.
 *
 * - In then Out: a done interval.
 * - A second In while one is open on the same element and station: the later
 *   In wins; the earlier becomes a missing scan-out (superseded).
 * - An Out with no open In: the start is put back from DurationSec
 *   (startEstimated). Without DurationSec it cannot be timed and is skipped.
 * - A late Out (docs/plan-shift-end.md §4.6): an Out with no open In, at most
 *   12 hours after a ShiftEnd Out of the same element at the same station
 *   with no In between, ends that pass instead (the ShiftEnd is ignored).
 *   Later than that it is skipped.
 * - A Mark carries no time and never pairs. One right after a Pause Out of
 *   the same element at the same station closes the pause: that pass ends
 *   with the Mark's event (shift_end when the station stopped it).
 * - A check-out (docs/plan-packing-checklist.md §5): an Out with CheckedOut
 *   pairs like any Out (with no In, a pass of no length from DurationSec 0),
 *   isCheckout, and is never a late Out. A Mark with Undo cancels the latest
 *   check-out of the same element at the same station that ends at or before
 *   it and is not cancelled yet: both are dropped. With none, it does nothing.
 * - Paused: an element whose last In or Out anywhere is an Out with Pause,
 *   not closed by a Mark since, at most staleOpenSeconds ago. Its pass ends
 *   at the Pause Out as any pass (done, endEvent pause), and one more row
 *   says it is on pause there now: status paused, start the Pause Out, no
 *   end, no visit. That row counts in no time and no count. Older than
 *   staleOpenSeconds it is not written: the pause simply ended.
 * - An In still open at the end: open (in progress) while it is at most
 *   staleOpenSeconds old, a missing scan-out (stale) after that. A station
 *   works on at most its "Max i gang" elements at once (`maxOpen`, 1 unless
 *   set): of the open Ins at one station only that many of the latest are
 *   open, counting those of other orders (`otherOpenInsByStation`); the
 *   older ones are missing scan-outs (superseded).
 *
 * Visits number the done and open intervals per element and station, oldest
 * first; a pass back after a short pause continues its visit (numberVisits),
 * and so does the next pass after one stopped at shift end, and a pass
 * started by a Resume (a START after a PAUSE), however long the break.
 * Sorted by start.
 */
export function pairHistory(scans: Scan[], opts: PairOptions): PairedInterval[] {
  const { now } = opts;
  const staleMs = (opts.staleOpenSeconds ?? DEFAULT_PARAMS.staleOpenSeconds) * 1000;
  const sorted = dedupeScans(scans).sort(byTime);
  const open = new Map<string, Scan>();
  // The pass each element and station last ended, until its next In: a late
  // Out or a Mark may still change how it ends.
  const closed = new Map<string, PairedInterval>();
  const result: PairedInterval[] = [];
  // The last In or Out of each element, at any station.
  const lastRow = new Map<string, Scan>();

  const missing = (scan: Scan, reason: MissingReason) =>
    result.push(make(scan, scan.time, null, { status: "missing_out", missingReason: reason, inScanId: scan.id }));
  const done = (key: string, iv: PairedInterval) => {
    result.push(iv);
    closed.set(key, iv);
    if (iv.isCheckout) {
      const list = checkouts.get(key);
      if (list) list.push(iv);
      else checkouts.set(key, [iv]);
    }
  };
  // Check-outs per element and station, oldest first, and those an Undo cancelled.
  const checkouts = new Map<string, PairedInterval[]>();
  const cancelled = new Set<PairedInterval>();

  for (const scan of sorted) {
    const key = pairKey(scan);
    if (scan.direction !== "Mark") lastRow.set(scan.barcode, scan);
    if (scan.direction === "In") {
      const earlier = open.get(key);
      if (earlier) missing(earlier, "superseded");
      open.set(key, scan);
      closed.delete(key);
      continue;
    }
    if (scan.direction === "Mark" && scan.event === "Undo") {
      const list = checkouts.get(key) ?? [];
      for (let i = list.length - 1; i >= 0; i--) {
        const iv = list[i];
        if (cancelled.has(iv) || iv.end == null || iv.end > scan.time) continue;
        cancelled.add(iv);
        if (closed.get(key) === iv) closed.delete(key);
        break;
      }
      continue;
    }
    if (scan.direction === "Mark") {
      const last = closed.get(key);
      if (last?.endEvent === "pause") {
        Object.assign(last, ending(scan));
        closed.delete(key);
      }
      continue;
    }
    const opening = open.get(key);
    if (opening) {
      open.delete(key);
      done(
        key,
        make(opening, opening.time, scan.time, {
          inScanId: opening.id,
          outScanId: scan.id,
          startEvent: toEndEvent(opening.event),
          ...ending(scan),
        })
      );
      continue;
    }
    const stopped = closed.get(key);
    if (scan.event !== "CheckedOut" && stopped?.autoStopped && stopped.end != null && scan.time >= stopped.end) {
      // A late Out after a ShiftEnd: within 12 hours it ends the pass, later it is skipped.
      if (scan.time - stopped.end <= LATE_OUT_MAX_MS) {
        Object.assign(stopped, { end: scan.time, outScanId: scan.id, ...ending(scan) });
        // A late Pause Out leaves the pass on pause: a Mark may still close it,
        // and it gets its paused row.
        if (stopped.endEvent !== "pause") closed.delete(key);
      }
      continue;
    }
    // A ShiftEnd after the element was already scanned out (a real Out that
    // came in late from another PC, before the stop time): the element is done,
    // and the stop must not count its time again from its DurationSec.
    if (scan.event === "ShiftEnd" && closed.has(key)) continue;
    if (scan.durationSec != null) {
      done(
        key,
        make(scan, scan.time - scan.durationSec * 1000, scan.time, { startEstimated: true, outScanId: scan.id, ...ending(scan) })
      );
    }
  }

  if (cancelled.size > 0) {
    const kept = result.filter((iv) => !cancelled.has(iv));
    result.length = 0;
    result.push(...kept);
  }

  // Of the open Ins that are not stale, the latest per station are in progress.
  const fresh: Scan[] = [];
  for (const scan of open.values()) {
    if (now - scan.time > staleMs) missing(scan, "stale");
    else fresh.push(scan);
  }
  const current = inProgress(fresh, opts);
  for (const scan of fresh) {
    if (current.has(scan))
      result.push(make(scan, scan.time, null, { status: "open", inScanId: scan.id, startEvent: toEndEvent(scan.event) }));
    else missing(scan, "superseded");
  }

  // On pause now: the pass a Pause Out ended, when that Out is still the
  // element's last row anywhere and no Mark closed it.
  const paused: PairedInterval[] = [];
  for (const iv of closed.values()) {
    if (iv.endEvent !== "pause" || iv.end == null || now - iv.end > staleMs) continue;
    const last = lastRow.get(iv.barcode);
    if (!last || last.id !== iv.outScanId || last.event !== "Pause") continue;
    paused.push({
      ...iv,
      id: `${iv.outScanId}:pause`,
      start: iv.end,
      end: null,
      status: "paused",
      startEstimated: false,
      inScanId: null,
      startEvent: "pause",
      endEvent: null,
      autoStopped: false,
    });
  }

  result.sort((a, b) => a.start - b.start || endOrNow(a, now) - endOrNow(b, now));
  const { calendar } = opts;
  numberVisits(
    result.filter((iv) => iv.status !== "missing_out" && iv.status !== "paused"),
    (iv) => `${iv.stationNo}\u0000${iv.stationNo === 0 ? iv.station : ""}`,
    calendar ? (from, to) => workingMsBetween(from, to, calendar) : undefined,
    // The same work going on after the station stopped it at shift end, or
    // after a break (PAUSE, then START): not rework.
    (prev, next) => prev.autoStopped || next.startEvent === "resume"
  );
  if (paused.length === 0) return result;
  return [...result, ...paused].sort((a, b) => a.start - b.start || endOrNow(a, now) - endOrNow(b, now));
}
