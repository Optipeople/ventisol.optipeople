-- Undo of the Ugeplan batch rules walks back: a revert row (a restore on
-- /indstillinger/batchregler or undo_batch_rules in the chat) says which
-- version's rules it made the rules again. The next undo skips past it
-- (undoTarget in apps/web/lib/weekplan/rules-store.ts), so A, B, C, undo,
-- undo gives A, not C again. Null for an ordinary save and the seed.

alter table config.batch_rule_versions
  add column if not exists reverted_to bigint;

comment on column config.batch_rule_versions.reverted_to is
  'For a revert: the version whose rules this row made the rules again. Null for a save.';

-- Insert stays limited to the columns a user may choose.
grant insert (rules, note, created_by, created_by_name, reverted_to) on config.batch_rule_versions to authenticated;
