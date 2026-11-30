-- Command cards Start, Pause and Hold (docs/plan-scan-commands.md §8.3, step
-- 12): pieces are counted by visit, and pause time has its own figure.
--
-- core.station_day_facts.paused_seconds: shift seconds of the day with
-- elements on pause at the station and none in progress. Not busy time and
-- not a gap, so a registered break is never "Stod stille".
--
-- core.orders.paused_station_nos: those of current_station_nos where the
-- order's elements are all on pause ("Station 30 (pause)").
--
-- count_through and the time per piece now count visits, not passes. That
-- moves past figures a little where the 60 minute rule joined passes, so the
-- read model is rebuilt from the start on the first sync run after the
-- deploy (DERIVE_VERSION in apps/web/lib/readmodel/index.ts). Until then the
-- new columns read 0 and '{}'.
--
-- rpt.station_day gives paused_seconds, rpt.orders_in_progress
-- paused_station_nos. New output columns mean new functions: dropped, made
-- again, granted again. Safe to run again: every step checks first.

alter table core.station_day_facts add column if not exists paused_seconds integer not null default 0;
comment on column core.station_day_facts.paused_seconds is
  'Shift seconds with elements on pause at the station (a PAUSE card) and none in progress. Not busy, not a gap.';

alter table core.orders add column if not exists paused_station_nos integer[] not null default '{}';
comment on column core.orders.paused_station_nos is
  'Stations of current_station_nos where the order''s elements are all on pause, none in progress.';

comment on column core.station_day_facts.count_through is
  'Finished visits that ended this day: the passes of one visit (a break, a PAUSE and START) count once.';

-- ---------------------------------------------------------------------------
-- rpt.station_day: as before, plus paused_seconds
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
  paused_seconds                      integer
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
    f.paused_seconds
  from keys k
  left join config.stations c on c.station_no = k.station_no
  left join core.station_day_facts f on f.station_no = k.station_no and f.local_day = p_day
  order by 4, 1;
$$;

revoke all on function rpt.station_day(date) from public, anon;
grant execute on function rpt.station_day(date) to authenticated;

-- ---------------------------------------------------------------------------
-- rpt.orders_in_progress: as before, plus paused_station_nos
-- ---------------------------------------------------------------------------

drop function if exists rpt.orders_in_progress(timestamptz, text, text, text, text, integer, integer, boolean, timestamptz, integer, integer);

-- I gang nu: orders not packed.
--   p_status  'late' (the deadline has passed), 'at_risk' (the forecast lands
--             after the deadline), 'on_time', 'unknown' (cannot be said), or
--             null for all. Same rule as orderDeliveryStatus() in the wrapper.
--   p_sort    order, customer, elements, start, elapsed, forecast, due,
--             last_scan. Anything else sorts by start.

create function rpt.orders_in_progress(
  p_now          timestamptz,
  p_search       text default null,
  p_status       text default null,
  p_sort         text default 'start',
  p_dir          text default 'desc',
  p_limit        integer default 50,
  p_offset       integer default 0,
  p_working      boolean default true,
  p_active_since timestamptz default null,
  p_delivery_year integer default null,
  p_delivery_week integer default null
)
returns table (
  order_no                   integer,
  customer                   text,
  case_name                  text,
  delivery_year              integer,
  delivery_week              integer,
  due_at                     timestamptz,
  elements_expected          integer,
  elements_seen              integer,
  elements_assembled         integer,
  elements_packed            integer,
  start_at                   timestamptz,
  last_scan_at               timestamptz,
  elapsed_seconds            integer,
  elapsed_working_seconds    integer,
  work_seconds               integer,
  work_working_seconds       integer,
  wait_seconds               integer,
  wait_working_seconds       integer,
  current_step               text,
  current_station_nos        integer[],
  paused_station_nos         integer[],
  forecast_ready_at          timestamptz,
  forecast_remaining_seconds integer,
  forecast_basis             text,
  at_risk                    boolean,
  rework_count               integer,
  missing_scan_out_count     integer,
  open_count                 integer,
  expected_source            text,
  computed_at                timestamptz,
  total_count                bigint
)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_pattern text := rpt.like_escape(p_search);
  v_digits  text := case when btrim(coalesce(p_search, '')) ~ '^[0-9]+$' then btrim(p_search) end;
  v_dir     text := case when lower(coalesce(p_dir, '')) = 'asc' then 'asc' else 'desc' end;
  v_order   text;
begin
  v_order := case p_sort
    when 'order' then 'o.order_no'
    when 'customer' then 'o.customer'
    when 'elements' then 'coalesce(o.elements_expected, o.elements_seen)'
    when 'elapsed' then case when p_working then 'o.elapsed_working_seconds' else 'o.elapsed_seconds' end
    when 'forecast' then 'o.forecast_ready_at'
    when 'due' then 'o.due_at'
    when 'last_scan' then 'o.last_scan_at'
    else 'o.start_at'
  end;

  return query execute format($q$
    select o.order_no, o.customer, o.case_name, o.delivery_year, o.delivery_week, o.due_at,
           o.elements_expected, o.elements_seen, o.elements_assembled, o.elements_packed,
           o.start_at, o.last_scan_at, o.elapsed_seconds, o.elapsed_working_seconds,
           o.work_seconds, o.work_working_seconds, o.wait_seconds, o.wait_working_seconds,
           o.current_step, o.current_station_nos, o.paused_station_nos, o.forecast_ready_at,
           o.forecast_remaining_seconds, o.forecast_basis, o.at_risk, o.rework_count,
           o.missing_scan_out_count, o.open_count, o.expected_source, o.computed_at,
           count(*) over ()
    from core.orders o
    where o.status = 'in_progress'
      and ($1::timestamptz is null or o.last_scan_at >= $1)
      and ($2::text is null
           or ($2 = 'late' and o.due_at <= $3)
           or ($2 = 'at_risk' and o.at_risk and o.due_at > $3)
           or ($2 = 'on_time' and o.at_risk = false and o.due_at > $3)
           or ($2 = 'unknown' and o.at_risk is null and (o.due_at is null or o.due_at > $3)))
      and ($4::text is null
           or o.customer ilike '%%' || $4 || '%%'
           or o.case_name ilike '%%' || $4 || '%%'
           or ($5::text is not null and (o.order_no::text) like $5 || '%%'))
      and ($8::integer is null or o.delivery_year = $8)
      and ($9::integer is null or o.delivery_week = $9)
    order by %s %s nulls last, o.order_no desc
    limit $6 offset $7
  $q$, v_order, v_dir)
  using p_active_since, p_status, p_now, v_pattern, v_digits,
        greatest(1, least(coalesce(p_limit, 50), 1000)), greatest(0, coalesce(p_offset, 0)),
        p_delivery_year, p_delivery_week;
end
$$;

revoke all on function rpt.orders_in_progress(timestamptz, text, text, text, text, integer, integer, boolean, timestamptz, integer, integer) from public, anon;
grant execute on function rpt.orders_in_progress(timestamptz, text, text, text, text, integer, integer, boolean, timestamptz, integer, integer) to authenticated;
