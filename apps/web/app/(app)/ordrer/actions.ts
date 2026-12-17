"use server";

// Manual order events from the order list and the order page: Markér som
// pakket, Annullér, Flyt position, and undo. Each checks the capability (the
// friendly line), writes through lib/manual-events as the user (row level
// security and the audit row), then re-derives the order so every report and
// the station screens follow, and refreshes the pages.

import { revalidatePath } from "next/cache";
import { getPortalAccess, getSession } from "@/lib/auth";
import { setManualEvent, undoManualEvent } from "@/lib/manual-events";
import { can } from "@/lib/portal/roles";
import { applyManualEventChanges } from "@/lib/readmodel";
import { fail, FORBIDDEN_MESSAGE, type ActionResult } from "@/lib/settings/result";

const SESSION_MESSAGE = "Din session er udløbet. Genindlæs siden og log ind igen.";
const DEGRADED_MESSAGE = "Din rolle kunne ikke hentes lige nu. Prøv igen om lidt.";
const UNEXPECTED_MESSAGE = "Ændringen kunne ikke gemmes. Prøv igen om lidt.";

async function run(
  write: (claims: Parameters<typeof setManualEvent>[0], userName: string | null) => Promise<ActionResult & { orderNo?: number }>
): Promise<ActionResult> {
  try {
    const access = await getPortalAccess();
    if (!access) return fail(SESSION_MESSAGE);
    if (access.roleDegraded) return fail(DEGRADED_MESSAGE);
    if (!can(access.role, "orders.correct")) return fail(FORBIDDEN_MESSAGE);
    const session = await getSession();
    const userName = session.status === "ok" ? (session.user.name ?? session.user.email) : null;

    const result = await write(access.claims, userName);
    if (!result.ok) return result;
    if (result.orderNo != null) {
      // The write has committed. A failure here is not the user's to fix:
      // the next sync run re-derives the order anyway.
      try {
        await applyManualEventChanges([result.orderNo], Date.now());
      } catch (error) {
        console.error("Ordrer: the read model was not refreshed after a manual event:", error);
      }
    }
    revalidatePath("/", "layout");
    return { ok: true };
  } catch (error) {
    console.error("Ordrer: a manual event failed unexpectedly:", error);
    return fail(UNEXPECTED_MESSAGE);
  }
}

/** kind packed, cancelled or moved; target a MoveTarget value for moved. */
export async function setManualEventAction(
  orderNo: number,
  kind: string,
  target: string | null,
  note: string | null
): Promise<ActionResult> {
  return run((claims, userName) =>
    setManualEvent(
      claims,
      {
        orderNo,
        kind: kind as "packed" | "cancelled" | "moved",
        target: target ?? undefined,
        note: note ?? null,
      },
      userName
    )
  );
}

export async function undoManualEventAction(id: string): Promise<ActionResult> {
  return run((claims, userName) => undoManualEvent(claims, id, userName));
}
