-- Command cards Start, Pause and Hold (docs/plan-scan-commands.md §8.2, step
-- 11): pairing knows how a pass started, and an element on pause has a row.
--
-- core.station_intervals.start_event: how the pass started, the Event of the
-- row that opened it in snake case. resume: a START after a PAUSE scanned it
-- in again, so it continues the visit before it however long the break.
-- pause: on a paused row (it starts at the pause). Null on an ordinary
-- scan-in, an In that is missing, and on rows written before this migration
-- (they read as a scan-in until the next rebuild of their order).
--
-- status paused: an element on pause at a station now (its last row anywhere
-- an Out with Event Pause, not closed by a Mark, at most 36 hours ago). One
-- row, start_at the pause, end_at null, no visit. Like missing_out it counts
-- in no time and no count; the pass before it (ended by the Pause Out) is an
-- ordinary done pass.
--
-- Safe to run again: every step checks first. Rows without an event (every
-- row today) are untouched.

alter table core.station_intervals add column if not exists start_event text;

alter table core.station_intervals drop constraint if exists station_intervals_start_event_check;
alter table core.station_intervals add constraint station_intervals_start_event_check
  check (start_event in ('pause', 'resume', 'hold', 'checked_out', 'undo', 'shift_end'));

comment on column core.station_intervals.start_event is
  'How the pass started: the Event of the row that opened it. resume: scanned in again by START after a PAUSE. pause: a paused row. Null: scanned in (or the In is missing).';

alter table core.station_intervals drop constraint if exists station_intervals_status_check;
alter table core.station_intervals add constraint station_intervals_status_check
  check (status in ('done', 'open', 'missing_out', 'paused'));

comment on table core.station_intervals is
  'Paired In/Out per element per station. status missing_out and paused rows never count in any time.';
