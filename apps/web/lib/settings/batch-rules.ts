// Batchregler: the rules of the batch proposal on /ugeplan, as the settings
// page reads and writes them. The rules, their validation and their history
// are in lib/weekplan/rules-store.ts; this turns them into what the page
// shows and its writes into an ActionResult with Danish messages per field.

import { withUser, type Claims } from "@/lib/db";
import {
  BatchRulesInvalidError,
  BatchRulesStaleError,
  BatchRuleVersionNotFoundError,
  listBatchRuleVersions,
  loadBatchRules,
  parseBatchRulesConfig,
  revertBatchRules,
  saveBatchRules,
  versionChanges,
  type BatchRulesConfig,
  type SavedBatchRules,
} from "@/lib/weekplan/rules-store";
import { fail, INVALID_MESSAGE, Refused, runWrite, type ActionFail, type ActionResult } from "./result";

/** Versions shown under Historik. */
export const BATCH_RULES_HISTORY_LIMIT = 50;

export const BATCH_RULES_STALE_MESSAGE =
  "Reglerne er ændret af en anden, mens du redigerede (måske fra AI-chatten). Genindlæs siden og prøv igen.";

export type BatchRulesHistoryEntry = {
  id: string;
  createdAt: Date;
  /** Who saved it, null for the seeded defaults. */
  createdBy: string | null;
  createdByName: string | null;
  note: string | null;
  /** Danish, one line per change from the version before it. Empty for the first; UNREADABLE_VERSION_TEXT when not valid. */
  changes: string[];
  /** The oldest version there is: the seeded defaults, or the first save. */
  first: boolean;
  /** False when the stored rules no longer validate: it cannot be restored. */
  valid: boolean;
};

export type BatchRulesView = {
  config: BatchRulesConfig;
  /** The version in force, null when the defaults hold without a row. */
  versionId: string | null;
  source: "stored" | "default" | "invalid";
  history: BatchRulesHistoryEntry[];
};

/** The rules in force and their history, newest first, as the user in `claims`. */
export function getBatchRulesView(claims: Claims): Promise<BatchRulesView> {
  return withUser(claims, async (db) => {
    const current = await loadBatchRules(db);
    // One more than shown, so the oldest shown has something to compare with.
    const versions = await listBatchRuleVersions(db, BATCH_RULES_HISTORY_LIMIT + 1);
    const history = versions.slice(0, BATCH_RULES_HISTORY_LIMIT).map((v, i) => {
      const previous = versions[i + 1];
      return {
        id: v.id,
        createdAt: v.createdAt,
        createdBy: v.createdBy,
        createdByName: v.createdByName,
        note: v.note,
        changes: versionChanges(v, previous),
        first: !previous,
        valid: v.valid,
      };
    });
    return { config: current.config, versionId: current.versionId, source: current.source, history };
  });
}

function saved(result: SavedBatchRules, done: string): ActionResult {
  if (!result.changed) return { ok: true, message: "Ingen ændringer. Reglerne er som før." };
  return { ok: true, message: done };
}

function invalidRules(error: BatchRulesInvalidError): ActionFail {
  const keys = Object.keys(error.errors);
  const onlyForm = keys.length === 1 && keys[0] === "form";
  return fail(onlyForm ? error.errors.form : INVALID_MESSAGE, error.errors);
}

/**
 * Saves the whole rule set from the page as a new version. `baseVersionId`
 * is the version the page was showing: when another save (the AI chat, a
 * colleague) came in between, nothing is written and the user is asked to
 * reload, so their form does not quietly undo that change.
 */
export async function saveBatchRulesFromPage(
  claims: Claims,
  input: { config: unknown; note?: unknown; baseVersionId?: unknown },
  userName: string | null
): Promise<ActionResult> {
  const parsed = parseBatchRulesConfig(input?.config);
  if (!parsed.ok) return invalidRules(new BatchRulesInvalidError(parsed.errors));
  const note = typeof input.note === "string" ? input.note : null;
  const base = typeof input.baseVersionId === "string" ? input.baseVersionId : null;

  return runWrite(claims, async (db) => {
    try {
      // The store checks the base after taking its lock, so a chat save in between is seen.
      const options = input.baseVersionId !== undefined ? { userName, expectedVersionId: base } : { userName };
      return saved(await saveBatchRules(db, parsed.config, note, options), "Batchreglerne er gemt.");
    } catch (error) {
      if (error instanceof BatchRulesStaleError) throw new Refused(fail(BATCH_RULES_STALE_MESSAGE));
      if (error instanceof BatchRulesInvalidError) throw new Refused(invalidRules(error));
      throw error;
    }
  });
}

/** Makes version `versionId` the rules again, as a new version. */
export async function revertBatchRulesFromPage(
  claims: Claims,
  versionId: unknown,
  userName: string | null
): Promise<ActionResult> {
  if (typeof versionId !== "string" || versionId === "") {
    return fail("Versionen findes ikke længere. Genindlæs siden.");
  }
  return runWrite(claims, async (db) => {
    try {
      return saved(
        await revertBatchRules(db, versionId, null, { userName }),
        `Reglerne fra version ${versionId} gælder igen.`
      );
    } catch (error) {
      if (error instanceof BatchRuleVersionNotFoundError) {
        throw new Refused(fail("Versionen findes ikke længere. Genindlæs siden."));
      }
      if (error instanceof BatchRulesInvalidError) throw new Refused(invalidRules(error));
      throw error;
    }
  });
}
