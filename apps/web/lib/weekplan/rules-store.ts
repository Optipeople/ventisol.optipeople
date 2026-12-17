// The batch proposal's rules in the database: config.batch_rule_versions,
// append-only. The current rules are the newest row; with no row (or one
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
};

const COLUMNS = "id, rules, note, created_at, created_by, created_by_name";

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
  };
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

const cleanNote = (note: string | null | undefined) => {
  const t = (note ?? "").trim();
  return t ? t.slice(0, MAX_NOTE_LENGTH) : null;
};

async function insertVersion(db: Db, config: BatchRulesConfig, note: string | null, options: WriteOptions): Promise<string> {
  const rows = await db.query<{ id: string | number }>(
    `insert into config.batch_rule_versions (rules, note, created_by, created_by_name)
     values ($1::jsonb, $2, app.current_user_id(), $3)
     returning id`,
    [JSON.stringify(config), note, options.userName?.trim().slice(0, 200) || null]
  );
  return String(rows[0].id);
}

/**
 * Saves `next` on top of the current rules as a new version: a whole config,
 * or only the fields to change (BatchRulesPatch). Validated first: throws
 * BatchRulesInvalidError (Danish messages per field) and writes nothing when
 * it does not hold. Nothing is written either when nothing changes.
 */
export async function saveBatchRules(
  db: Db,
  next: BatchRulesPatch,
  note: string | null = null,
  options: WriteOptions = {}
): Promise<SavedBatchRules> {
  const current = await loadBatchRules(db);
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
  const target = await getBatchRuleVersion(db, versionId);
  if (!target) throw new BatchRuleVersionNotFoundError(versionId);
  if (!target.valid) throw new BatchRulesInvalidError({ form: "Den version af reglerne kan ikke længere bruges." });
  const current = await loadBatchRules(db);
  const before = current.config;
  const after = target.config;
  const changes = diffBatchRules(before, after);
  if (changes.length === 0) return { before, after: before, versionId: current.versionId, changed: false, changes };

  const text = cleanNote(note) ?? `Tilbage til version ${target.id}`;
  const newId = await insertVersion(db, after, text, options);
  await audit(db, "batchrules.revert", newId, {
    from: target.id,
    before,
    after,
    note: text,
    changes: changes.map((c) => c.text),
  });
  return { before, after, versionId: newId, changed: true, changes };
}
