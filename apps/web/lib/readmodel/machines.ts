// Machine data into the read model (docs/machine-data.md §3 to §5).
// The sync calls applyMachineChanges after raw machine rows landed.

import { applyMachine, type MachineApplyOptions, type MachineApplyResult, type MachineRemaining } from "./index";

export type { MachineApplyOptions, MachineApplyResult, MachineRemaining };

export interface MachineChanges {
  /** Orders whose raw machine rows were inserted or changed. */
  orderNos: number[];
  /** Europe/Copenhagen days (yyyy-mm-dd) whose raw machine rows were inserted or changed. */
  localDays: string[];
}

/**
 * Rebuild core.machine_events, the orders' steps 1 to 4 and the machine
 * station days touched by changes. Call it on every sync run, with empty
 * lists when nothing changed: today's machine station days move with the
 * clock. Opens its own service transactions (never call it inside one).
 *
 * With `options.deadline` (epoch ms) it starts no new piece of work after
 * the deadline (at least one piece always runs) and returns what it did not
 * get to in `remaining`: keep those orders and days queued and hand them over
 * again on the next call. Without a deadline `remaining` is always empty.
 */
export async function applyMachineChanges(
  changes: MachineChanges,
  now: number,
  options: MachineApplyOptions = {}
): Promise<MachineApplyResult> {
  return applyMachine(changes, now, options);
}
