-- Manual order events (docs/read-model.md §4, Manual events). A portal user
-- marks an order packed ("Markér som pakket"), cancelled ("Annullér"), or
-- moves it to a step or station ("Flyt position") when the scans and machine
-- data are incomplete. Raw scans are never changed: each correction is its
-- own row here, and lib/derive reads the standing ones.
--
-- Undo sets undone_at and undone_by; rows are never deleted, so who set and
-- who removed a mark stays on record (app.audit_log has both as well).
--
-- core.orders: status gets cancelled, packed_source gets manual, and three
-- columns say what derive made of the events (manual_status, manual_move_at,
-- manual_move_station_no). The writer fills them on the next derive of an
-- order; the portal re-derives an order right after a mark is set or undone.
-- Safe to run again: every step checks first.

create table if not exists app.order_manual_events (
  id              bigint generated always as identity primary key,
  order_no        integer not null check (order_no >= 1000),
  kind            text not null check (kind in ('packed', 'cancelled', 'moved')),
  -- moved only: the route step, and the station when the step has one.
  step            text check (step in
                    ('schirmer', 'wait_kmw', 'kmw', 'buffer', 'assembly', 'wait_packing', 'packing')),
  station_no      integer,
  note            text check (char_length(note) <= 500),
  created_at      timestamptz not null default now(),
  created_by      text not null default app.current_user_id(),
  created_by_name text,
  undone_at       timestamptz,
  undone_by       text,
  undone_by_name  text,
  check ((kind = 'moved') = (step is not null)),
  check (kind = 'moved' or station_no is null),
  check ((undone_at is null) = (undone_by is null))
);
comment on table app.order_manual_events is
  'Manual corrections of an order (packed, cancelled, moved). Undo sets undone_at; never deleted. Read by lib/derive.';

create index if not exists order_manual_events_order_idx on app.order_manual_events (order_no, created_at desc);
create index if not exists order_manual_events_standing_idx on app.order_manual_events (order_no) where undone_at is null;

alter table app.order_manual_events enable row level security;
grant select on app.order_manual_events to authenticated;
-- Insert and undo on these columns only: id, created_at and the rest cannot be chosen.
grant insert (order_no, kind, step, station_no, note, created_by, created_by_name) on app.order_manual_events to authenticated;
grant update (undone_at, undone_by, undone_by_name) on app.order_manual_events to authenticated;

drop policy if exists order_manual_events_select on app.order_manual_events;
create policy order_manual_events_select on app.order_manual_events
  for select to authenticated
  using ((select app.has_role('admin', 'ledelse', 'planner', 'viewer')));

-- A user can only set a mark as itself.
drop policy if exists order_manual_events_insert on app.order_manual_events;
create policy order_manual_events_insert on app.order_manual_events
  for insert to authenticated
  with check (
    (select app.has_role('admin', 'ledelse', 'planner'))
    and created_by = (select app.current_user_id())
  );

-- Undo once, as itself.
drop policy if exists order_manual_events_undo on app.order_manual_events;
create policy order_manual_events_undo on app.order_manual_events
  for update to authenticated
  using ((select app.has_role('admin', 'ledelse', 'planner')) and undone_at is null)
  with check (
    (select app.has_role('admin', 'ledelse', 'planner'))
    and undone_by = (select app.current_user_id())
  );

-- ---------------------------------------------------------------------------
-- core.orders
-- ---------------------------------------------------------------------------

alter table core.orders drop constraint if exists orders_status_check;
alter table core.orders add constraint orders_status_check
  check (status in ('in_progress', 'packed', 'cancelled'));

alter table core.orders drop constraint if exists orders_packed_source_check;
alter table core.orders add constraint orders_packed_source_check
  check (packed_source in ('document', 'scans', 'checklist', 'manual'));
comment on column core.orders.packed_source is
  'How packed was decided: document, scans, checklist, or manual (a manual packed event only).';

alter table core.orders add column if not exists manual_status text;
alter table core.orders drop constraint if exists orders_manual_status_check;
alter table core.orders add constraint orders_manual_status_check
  check (manual_status in ('packed', 'cancelled'));
comment on column core.orders.manual_status is
  'The latest standing manual packed or cancelled event (app.order_manual_events), or null.';

alter table core.orders add column if not exists manual_move_at timestamptz;
comment on column core.orders.manual_move_at is
  'A standing manual move later than every scan and machine event: its time. current_step is its step.';

alter table core.orders add column if not exists manual_move_station_no integer;
comment on column core.orders.manual_move_station_no is
  'The station of that manual move, when it named one.';
