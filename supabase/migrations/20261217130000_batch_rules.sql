-- The rules of the Ugeplan batch proposal (docs/ugeplan.md, "Batchforslag"),
-- editable by a planner: the numbers and lists of BatchRulesConfig
-- (apps/web/lib/weekplan/rules-config.ts) as jsonb. Append-only: every save
-- and every revert is a new row, the newest row is the rules in force, so
-- the history and undo come from the rows themselves. app.audit_log has each
-- change too (batchrules.update, batchrules.revert).
--
-- Kept apart from config.settings weld_capacity_per_day (/kapacitet): the
-- proposal's welds per day is its own number.

create table if not exists config.batch_rule_versions (
  id              bigint generated always as identity primary key,
  rules           jsonb not null check (jsonb_typeof(rules) = 'object'),
  note            text check (char_length(note) <= 500),
  created_at      timestamptz not null default now(),
  -- Null for the seeded defaults only: a user's row is checked to be its own.
  created_by      text default app.current_user_id(),
  created_by_name text check (char_length(created_by_name) <= 200)
);
comment on table config.batch_rule_versions is
  'Versions of the batch proposal rules (lib/weekplan/rules-store.ts). Newest row is in force. Append-only: never updated or deleted.';

alter table config.batch_rule_versions enable row level security;
grant select on config.batch_rule_versions to authenticated;
-- Insert on these columns only: id and created_at cannot be chosen. No update, no delete.
grant insert (rules, note, created_by, created_by_name) on config.batch_rule_versions to authenticated;

-- Read: the roles with reports.view (every portal role), as the Ugeplan page.
drop policy if exists batch_rule_versions_select on config.batch_rule_versions;
create policy batch_rule_versions_select on config.batch_rule_versions
  for select to authenticated
  using ((select app.has_role('admin', 'ledelse', 'planner', 'viewer')));

-- Write: batchrules.edit (admin, planner), and only as itself.
drop policy if exists batch_rule_versions_insert on config.batch_rule_versions;
create policy batch_rule_versions_insert on config.batch_rule_versions
  for insert to authenticated
  with check (
    (select app.has_role('admin', 'planner'))
    and created_by = (select app.current_user_id())
  );

-- Seed: today's rules, DEFAULT_BATCH_RULES_CONFIG. Keep the two the same.
insert into config.batch_rule_versions (rules, note, created_by)
select '{
  "maxUnits": 12,
  "foilMixBelow": 3,
  "colourMixBelow": 4,
  "smallBatchBelow": 6,
  "doorsPerDay": 17,
  "weldsPerDay": 90,
  "days": 5,
  "bigCustomers": [
    {"name": "JS Service", "match": "\\bjs[\\s.-]*service\\b"},
    {"name": "Link Betong", "match": "\\blink[\\s-]*betong\\b"},
    {"name": "Bygma Balslev", "match": "\\bbygma\\b.*\\bbal?slev\\b"}
  ],
  "sequence": ["Døre", "Danline", "Vinduer", "SV & SJV"],
  "systems": {
    "danline": ["DANLINE"],
    "sv": ["\\bSV\\b", "\\bSJV?\\b", "stald"],
    "softlineIndustri": ["SOFTLINE", "INDUSTRI"]
  },
  "colours": {
    "white": ["hvid", "white", "weiss", "weiß"],
    "grey": ["grå", "gra", "grey", "gray", "grau"]
  }
}'::jsonb, 'Standardregler (Bentes regler for batch)', null
where not exists (select 1 from config.batch_rule_versions);
