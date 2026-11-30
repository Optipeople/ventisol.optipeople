-- Command cards Start, Pause and Hold (docs/plan-scan-commands.md §8.4, step
-- 13): what the pages and the chat need to show a pause.
--
-- rpt.station_day: as before, plus paused_count, the elements on pause at
-- the station now that went on pause that day (status paused).
--
-- rpt.station_timeline: as before, plus start_event (resume: "Fortsat"), and
-- the paused rows that started in the day (an element on pause now: start_at
-- the pause, no end, no time). A paused row has no split time.
--
-- New output columns mean new functions: dropped, made again, granted again.
-- Safe to run again.

-- ---------------------------------------------------------------------------
-- rpt.station_day: as before, plus paused_count
-- ---------------------------------------------------------------------------

drop function if exists rpt.station_day(date);

create function rpt.station_day(p_day date)
returns table (
  station_no                          integer,
  name                                text,
  kind                                text,
  sort_order                          integer,
  configured                          boolean,
  has_facts                           boolean,
  count_through                       integer,
  elements_through                    integer,
  rework_passes                       integer,
  missing_scan_out_count              integer,
  open_count                          integer,
  time_per_piece_seconds              integer,
  time_per_piece_working_seconds      integer,
  mean_piece_seconds                  integer,
  pass_seconds_total                  integer,
  available_seconds                   integer,
  observed_seconds                    integer,
  busy_seconds                        integer,
  busy_in_shift_seconds               integer,
  idle_seconds                        integer,
  longest_gap_seconds                 integer,
  gaps                                jsonb,
  longest_wait_before_seconds         integer,
  longest_wait_before_working_seconds integer,
  first_scan_at                       timestamptz,
  last_scan_at                        timestamptz,
  by_element_type                     jsonb,
  is_complete                         boolean,
  computed_at                         timestamptz,
  days_active                         integer,
  normal_times                        jsonb,
  auto_stopped_count                  integer,
  paused_seconds                      integer,
  paused_count                        integer
)
language sql
stable
set search_path = ''
as $$
  with keys as (
    select c.station_no from config.stations c where c.active
    union
    select f.station_no from core.station_day_facts f where f.local_day = p_day
  )
  select
    k.station_no,
    coalesce(c.name, f.station, 'Station nr. ' || k.station_no),
    coalesce(c.kind, f.station_kind),
    coalesce(c.sort_order, 1000000 + k.station_no),
    c.station_no is not null,
    f.station_no is not null,
    f.count_through, f.elements_through, f.rework_passes, f.missing_scan_out_count, f.open_count,
    f.time_per_piece_seconds, f.time_per_piece_working_seconds, f.mean_piece_seconds, f.pass_seconds_total,
    f.available_seconds, f.observed_seconds, f.busy_seconds, f.busy_in_shift_seconds, f.idle_seconds,
    f.longest_gap_seconds, f.gaps, f.longest_wait_before_seconds, f.longest_wait_before_working_seconds,
    f.first_scan_at, f.last_scan_at, f.by_element_type, f.is_complete, f.computed_at,
    case when f.station_no is not null then 1 end,
    coalesce((
      select jsonb_agg(jsonb_build_object('elementTypeId', n.element_type_id, 'seconds', n.seconds)
                       order by n.element_type_id)
      from config.normal_times n
      where n.station_no = k.station_no
    ), '[]'::jsonb),
    f.auto_stopped_count,
    f.paused_seconds,
    (select count(*)::integer
       from core.station_intervals i
      where i.station_no = k.station_no and i.status = 'paused' and i.local_day = p_day)
  from keys k
  left join config.stations c on c.station_no = k.station_no
  left join core.station_day_facts f on f.station_no = k.station_no and f.local_day = p_day
  order by 4, 1;
$$;

revoke all on function rpt.station_day(date) from public, anon;
grant execute on function rpt.station_day(date) to authenticated;

-- ---------------------------------------------------------------------------
-- rpt.station_timeline: as before, plus start_event and the paused rows
-- ---------------------------------------------------------------------------

drop function if exists rpt.station_timeline(integer, timestamptz, timestamptz);

create function rpt.station_timeline(p_station_no integer, p_day_start timestamptz, p_day_end timestamptz)
returns table (
  interval_id                 text,
  order_no                    integer,
  barcode                     text,
  "position"                  integer,
  sub_position                integer,
  piece                       integer,
  element_type_id             text,
  element_type_name           text,
  status                      text,
  missing_reason              text,
  visit                       integer,
  is_rework                   boolean,
  start_at                    timestamptz,
  end_at                      timestamptz,
  start_estimated             boolean,
  duration_seconds            integer,   -- wall clock
  duration_working_seconds    integer,
  wait_before_seconds         integer,
  wait_before_working_seconds integer,
  allocated_seconds           integer,   -- split time; null on missing_out
  allocated_working_seconds   integer,
  end_event                   text,      -- shift_end: stopped at shift end; pause, hold
  start_event                 text       -- resume: scanned in again by START after a PAUSE; pause on a paused row
)
language sql
stable
set search_path = ''
as $$
  select i.interval_id, i.order_no, i.barcode, e.position, e.sub_position, e.piece,
         i.element_type_id, t.name, i.status, i.missing_reason, i.visit, i.is_rework,
         i.start_at, i.end_at, i.start_estimated, i.duration_seconds, i.duration_working_seconds,
         i.wait_before_seconds, i.wait_before_working_seconds,
         case when i.status in ('done', 'open') then coalesce(i.allocated_seconds, i.duration_seconds) end,
         case when i.status in ('done', 'open') then coalesce(i.allocated_working_seconds, i.duration_working_seconds) end,
         i.end_event, i.start_event
  from core.station_intervals i
  left join core.elements e on e.barcode = i.barcode
  left join config.element_types t on t.id = i.element_type_id
  where i.station_no = p_station_no
    and i.start_at < p_day_end
    and (
      i.end_at >= p_day_start
      or (i.status = 'open')
      or (i.status in ('missing_out', 'paused') and i.start_at >= p_day_start)
    )
  order by i.start_at, i.interval_id;
$$;

revoke all on function rpt.station_timeline(integer, timestamptz, timestamptz) from public, anon;
grant execute on function rpt.station_timeline(integer, timestamptz, timestamptz) to authenticated;
