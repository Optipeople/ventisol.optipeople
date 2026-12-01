// Machine data into the read model (docs/machine-data.md §3 to §5).
// The sync calls applyMachineChanges after raw machine rows landed.

import { applyMachine, type ApplyResult } from "./index";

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
 */
export async function applyMachineChanges(changes: MachineChanges, now: number): Promise<ApplyResult> {
  return applyMachine(changes, now);
}
