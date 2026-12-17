// The batch proposal's rules in the database: config.batch_rule_versions,
// append-only. Every write takes one transaction-level advisory lock first
// (lockBatchRules), then reads the rules in force, then inserts, so two saves
// (the page and the AI chat) never build on the same old version. The current rules are the newest row; with no row (or one
// that no longer reads) they are DEFAULT_BATCH_RULES_CONFIG. A save and a
// revert each add a row and one audit row (batchrules.update,
// batchrules.revert) in the same transaction. The shape and its validation
// are in rules-config.ts. Docs: docs/ugeplan.md ("Batchforslag").
//
// No role checks here: every function runs on the caller's withUser
// transaction and row level security decides (read: every portal role;
// insert: admin and planner, as themselves). Wrap a write in runWrite
// (lib/settings/result.ts) to get the database's "no" as a Danish result;
// the friendly first line is can(role, "batchrules.edit").

import { withUser, type Claims, type Db } from "@/lib/db";
import { audit } from "@/lib/portal/audit";
import {
  applyBatchRulesPatch,
  DEFAULT_BATCH_RULES_CONFIG,
  diffBatchRules,
  parseBatchRulesConfig,
  toBatchRules,
  type BatchRuleChange,
  type BatchRules,
  type BatchRulesConfig,
  type BatchRulesPatch,
} from "./rules-config";

export {
  applyBatchRulesPatch,
  BATCH_RULE_LISTS,
  BATCH_RULE_NUMBERS,
  batchRuleLabel,
  batchRulesConfigSchema,
  DEFAULT_BATCH_RULES_CONFIG,
  diffBatchRules,
  parseBatchRulesConfig,
  toBatchRules,
  type BatchRuleChange,
  type BatchRules,
  type BatchRulesConfig,
  type BatchRulesPatch,
} from "./rules-config";

/** A note is at most this long (the table checks it too). */
export const MAX_NOTE_LENGTH = 500;

/** Thrown by a save with rules that do not validate. Nothing is written. */
export class BatchRulesInvalidError extends Error {
  constructor(readonly errors: Record<string, string>) {
    super(Object.values(errors)[0] ?? "Reglerne er ikke gyldige.");
    this.name = "BatchRulesInvalidError";
  }
}

/** Thrown by a save whose `expectedVersionId` is no longer the version in force. Nothing is written. */
export class BatchRulesStaleError extends Error {
  constructor(
    readonly expectedVersionId: string | null,
    readonly currentVersionId: string | null
  ) {
    super("Batchreglerne er ændret, siden de blev hentet.");
    this.name = "BatchRulesStaleError";
  }
}

/** Thrown by a revert to a version that does not exist. Nothing is written. */
export class BatchRuleVersionNotFoundError extends Error {
  constructor(readonly versionId: string) {
    super(`Version ${versionId} af batchreglerne findes ikke.`);
    this.name = "BatchRuleVersionNotFoundError";
  }
}

export interface BatchRuleVersion {
  id: string;
  config: BatchRulesConfig;
  /** False when the stored rules no longer validate; `config` is then the defaults. */
  valid: boolean;
  note: string | null;
  createdAt: Date;
  /** OptiCloud user id; null for the seeded defaults. */
  createdBy: string | null;
  createdByName: string | null;
  /** For a revert (a restore or an undo): the version whose rules it made the rules again. */
  revertedTo: string | null;
}

export interface LoadedBatchRules {
  config: BatchRulesConfig;
  /** toBatchRules(config): what weekPlanProposal takes. */
  rules: BatchRules;
  /** The version in force; null when there is none and the defaults hold. */
  versionId: string | null;
  /** "stored": the newest row; "default": no row; "invalid": the newest row does not validate, the defaults hold. */
  source: "stored" | "default" | "invalid";
  version: BatchRuleVersion | null;
}

export interface SavedBatchRules {
  before: BatchRulesConfig;
  after: BatchRulesConfig;
  /** The new version, or the current one when nothing changed. */
  versionId: string | null;
  /** False when `after` equals `before`: no row and no audit was written. */
  changed: boolean;
  changes: BatchRuleChange[];
}

type Row = {
  id: string | number;
  rules: unknown;
  note: string | null;
  created_at: Date | string;
  created_by: string | null;
  created_by_name: string | null;
  reverted_to: string | number | null;
};

const COLUMNS = "id, rules, note, created_at, created_by, created_by_name, reverted_to";

function toVersion(row: Row): BatchRuleVersion {
  const parsed = parseBatchRulesConfig(row.rules);
  return {
    id: String(row.id),
    config: parsed.ok ? parsed.config : DEFAULT_BATCH_RULES_CONFIG,
    valid: parsed.ok,
    note: row.note,
    createdAt: new Date(row.created_at),
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    revertedTo: row.reverted_to == null ? null : String(row.reverted_to),
  };
}

/** Said of a stored version that no longer validates, in the history. */
export const UNREADABLE_VERSION_TEXT = "Kan ikke læses. Standardreglerne gjaldt i stedet.";

/**
 * What changed in `version` from `previous` (the version before it), in
 * Danish, for the history. A version that does not validate cannot be
 * compared: it says so instead of a made-up diff against the defaults. Empty
 * for the first version.
 */
export function versionChanges(version: BatchRuleVersion, previous: BatchRuleVersion | undefined): string[] {
  if (!version.valid) return [UNREADABLE_VERSION_TEXT];
  if (!previous) return [];
  return diffBatchRules(previous.config, version.config).map((c) => c.text);
}

/** Any number, the same in every write: pg_advisory_xact_lock's key for the batch rules. */
const BATCH_RULES_LOCK = 7_260_217;

/** One batch rules writer at a time; released at commit (works through the transaction pooler). */
async function lockBatchRules(db: Db): Promise<void> {
  await db.query("select pg_advisory_xact_lock($1::bigint)", [BATCH_RULES_LOCK]);
}

/** The rules in force on `db`'s transaction. */
export async function loadBatchRules(db: Db): Promise<LoadedBatchRules> {
  const rows = await db.query<Row>(`select ${COLUMNS} from config.batch_rule_versions order by id desc limit 1`);
  const version = rows[0] ? toVersion(rows[0]) : null;
  const config = version?.config ?? DEFAULT_BATCH_RULES_CONFIG;
  return {
    config,
    rules: toBatchRules(config),
    versionId: version?.id ?? null,
    source: !version ? "default" : version.valid ? "stored" : "invalid",
    version,
  };
}

/** The same, as the user in `claims`. */
export function loadBatchRulesFor(claims: Claims): Promise<LoadedBatchRules> {
  return withUser(claims, loadBatchRules);
}

/** The versions, newest first. */
export async function listBatchRuleVersions(db: Db, limit = 50): Promise<BatchRuleVersion[]> {
  const rows = await db.query<Row>(`select ${COLUMNS} from config.batch_rule_versions order by id desc limit $1`, [
    Math.max(1, Math.min(500, Math.trunc(limit) || 1)),
  ]);
  return rows.map(toVersion);
}

/** One version, or null. */
export async function getBatchRuleVersion(db: Db, versionId: string): Promise<BatchRuleVersion | null> {
  if (!/^\d{1,18}$/.test(versionId)) return null;
  const rows = await db.query<Row>(`select ${COLUMNS} from config.batch_rule_versions where id = $1::bigint`, [versionId]);
  return rows[0] ? toVersion(rows[0]) : null;
}

export interface WriteOptions {
  /** The user's name, kept with the version for the history (a planner cannot read other users' names). */
  userName?: string | null;
}

export interface SaveOptions extends WriteOptions {
  /**
   * The version the caller's rules were based on (null: the defaults with no
   * row). When given and another version is in force by the time the lock is
   * held, nothing is written: BatchRulesStaleError.
   */
  expectedVersionId?: string | null;
}

const cleanNote = (note: string | null | undefined) => {
  const t = (note ?? "").trim();
  return t ? t.slice(0, MAX_NOTE_LENGTH) : null;
};

async function insertVersion(
  db: Db,
  config: BatchRulesConfig,
  note: string | null,
  options: WriteOptions,
  revertedTo: string | null = null
): Promise<string> {
  const rows = await db.query<{ id: string | number }>(
    `insert into config.batch_rule_versions (rules, note, created_by, created_by_name, reverted_to)
     values ($1::jsonb, $2, app.current_user_id(), $3, $4::bigint)
     returning id`,
    [JSON.stringify(config), note, options.userName?.trim().slice(0, 200) || null, revertedTo]
  );
  return String(rows[0].id);
}

/**
 * Saves `next` on top of the current rules as a new version: a whole config,
 * or only the fields to change (BatchRulesPatch). Validated first: throws
 * BatchRulesInvalidError (Danish messages per field) and writes nothing when
 * it does not hold. Nothing is written either when nothing changes. A patch
 * applies to the rules in force once the lock is held, never to an older
 * read; with `expectedVersionId` a stale base throws BatchRulesStaleError.
 */
export async function saveBatchRules(
  db: Db,
  next: BatchRulesPatch,
  note: string | null = null,
  options: SaveOptions = {}
): Promise<SavedBatchRules> {
  await lockBatchRules(db);
  const current = await loadBatchRules(db);
  if (options.expectedVersionId !== undefined && current.versionId !== options.expectedVersionId) {
    throw new BatchRulesStaleError(options.expectedVersionId, current.versionId);
  }
  const parsed = parseBatchRulesConfig(applyBatchRulesPatch(current.config, next));
  if (!parsed.ok) throw new BatchRulesInvalidError(parsed.errors);
  const before = current.config;
  const after = parsed.config;
  const changes = diffBatchRules(before, after);
  if (changes.length === 0) return { before, after: before, versionId: current.versionId, changed: false, changes };

  const versionId = await insertVersion(db, after, cleanNote(note), options);
  await audit(db, "batchrules.update", versionId, {
    before,
    after,
    note: cleanNote(note),
    changes: changes.map((c) => c.text),
  });
  return { before, after, versionId, changed: true, changes };
}

/**
 * Makes an older version the rules again, as a new version with its rules
 * (history is never rewritten). Throws BatchRuleVersionNotFoundError for an
 * unknown version, BatchRulesInvalidError for one that no longer validates.
 */
export async function revertBatchRules(
  db: Db,
  versionId: string,
  note: string | null = null,
  options: WriteOptions = {}
): Promise<SavedBatchRules> {
  await lockBatchRules(db);
  const target = await getBatchRuleVersion(db, versionId);
  if (!target) throw new BatchRuleVersionNotFoundError(versionId);
  if (!target.valid) throw new BatchRulesInvalidError({ form: "Den version af reglerne kan ikke længere bruges." });
  const current = await loadBatchRules(db);
  const before = current.config;
  const after = target.config;
  const changes = diffBatchRules(before, after);
  if (changes.length === 0) return { before, after: before, versionId: current.versionId, changed: false, changes };

  const text = cleanNote(note) ?? `Tilbage til version ${target.id}`;
  const newId = await insertVersion(db, after, text, options, target.id);
  await audit(db, "batchrules.revert", newId, {
    from: target.id,
    before,
    after,
    note: text,
    changes: changes.map((c) => c.text),
  });
  return { before, after, versionId: newId, changed: true, changes };
}

/**
 * The version an undo goes back to: the one before the change in force,
 * skipping the versions earlier undos (and restores) already went back past.
 * A revert row says which version it made the rules again (`reverted_to`), so
 * A, B, C, undo (to B), undo goes to A, not back to C. Null when there is
 * nothing before.
 */
export async function undoTarget(db: Db): Promise<string | null> {
  const rows = await db.query<{ id: string | number; reverted_to: string | number | null }>(
    "select id, reverted_to from config.batch_rule_versions order by id desc"
  );
  if (rows.length === 0) return null;
  const revertedTo = new Map(rows.map((r) => [String(r.id), r.reverted_to == null ? null : String(r.reverted_to)]));
  // Follow the reverts back to the version whose rules are in force.
  let v = String(rows[0].id);
  const seen = new Set<string>();
  while (!seen.has(v)) {
    seen.add(v);
    const to = revertedTo.get(v);
    if (!to || !revertedTo.has(to)) break;
    v = to;
  }
  const before = rows.find((r) => BigInt(r.id) < BigInt(v));
  return before ? String(before.id) : null;
}

/**
 * Undoes the change in force (undoTarget), as a new version. Null, and
 * nothing written, when there is nothing to undo.
 */
export async function undoBatchRuleChange(
  db: Db,
  note: string | null = null,
  options: WriteOptions = {}
): Promise<{ target: string; saved: SavedBatchRules } | null> {
  await lockBatchRules(db);
  const target = await undoTarget(db);
  if (!target) return null;
  return { target, saved: await revertBatchRules(db, target, note, options) };
}
