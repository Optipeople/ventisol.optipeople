-- Period figures count visits, as the day figures do (docs/plan-scan-commands.md
-- §8.3, docs/read-model.md §7).
--
-- core.station_day_facts (and so rpt.station_day) count a piece per visit: the
-- passes of one element at one station that make one visit (a short break, a
-- PAUSE and START, a stop at shift end and the next morning) are one piece, on
-- the day the visit ended, with the sum of its passes as its time. Until now
-- rpt.station_performance counted single passes, so the Stationer "Periode"
-- tab, a station's weekly trend and the Overblik bottleneck gave another count
-- and a shorter time per piece than the same days on the day view.
--
-- rpt.station_performance now builds visits from core.station_intervals the
-- way lib/derive/station.ts (deriveStationDay) does:
--   - a visit is the done and open passes of one element at one station with
--     the same visit number;
--   - it counts when every pass is done and its last pass (by start) is not on
--     pause now (no paused row for that Pause Out), in the bucket of the day
--     its last pass ended (that pass's local_day);
--   - its time is the sum of its passes' split time (allocated, else wall
--     clock); its shift time the same sum when every pass has one;
--   - a visit ended by a check-out counts through but in no time per piece;
--   - by element type: the type of the last pass.
-- rework_passes and the waits stay per pass (as the day facts). Same
-- signature and columns as before. rpt.station_type_distribution still counts
-- single passes (a documented exception, docs/reports.md).
--
-- Nothing to rebuild: it reads the same rows. Safe to run again.

create or replace function rpt.station_performance(
  p_from date,
  p_to date,
  p_station_no integer default null,
  p_bucket text default 'all'
)
returns table (
  bucket_start                        date,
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
  avg_wait_before_seconds             integer,
  avg_wait_before_working_seconds     integer,
  first_scan_at                       timestamptz,
  last_scan_at                        timestamptz,
  by_element_type                     jsonb,
  days_active                         integer,
  normal_times                        jsonb
)
language sql
stable
security invoker
set search_path = ''
as $$
  with iv as (
    -- The done passes of the period: rework and waits are per pass.
    select i.station_no, i.station, i.station_kind, i.is_rework, i.start_at,
           i.wait_before_seconds, i.wait_before_working_seconds,
           case p_bucket
             when 'day' then i.local_day
             when 'week' then date_trunc('week', i.local_day::timestamp)::date
             when 'month' then date_trunc('month', i.local_day::timestamp)::date
             else p_from
           end as bucket_start
    from core.station_intervals i
    where i.status = 'done'
      and i.local_day between p_from and p_to
      and (p_station_no is null or i.station_no = p_station_no)
  ),
  vkeys as (
    -- The visits that may end in the period: those with a pass done in it.
    select distinct i.station_no, i.barcode, coalesce(i.visit::text, i.interval_id) as vkey
    from core.station_intervals i
    where i.status = 'done'
      and i.local_day between p_from and p_to
      and (p_station_no is null or i.station_no = p_station_no)
  ),
  visits as (
    select k.station_no, k.barcode,
           bool_and(p.status = 'done') as all_done,
           (array_agg(p.local_day order by p.start_at desc, p.end_at desc nulls first))[1] as last_day,
           (array_agg(p.out_scan_id order by p.start_at desc, p.end_at desc nulls first))[1] as last_out,
           (array_agg(p.is_checkout order by p.start_at desc, p.end_at desc nulls first))[1] as is_checkout,
           (array_agg(p.element_type_id order by p.start_at desc, p.end_at desc nulls first))[1] as element_type_id,
           sum(coalesce(p.allocated_seconds, p.duration_seconds))::integer as seconds,
           case when count(*) = count(coalesce(p.allocated_working_seconds, p.duration_working_seconds))
                then sum(coalesce(p.allocated_working_seconds, p.duration_working_seconds))::integer
           end as working_seconds
    from vkeys k
    join core.station_intervals p
      on p.station_no = k.station_no
     and p.barcode = k.barcode
     and coalesce(p.visit::text, p.interval_id) = k.vkey
     and p.status in ('done', 'open')
    group by k.station_no, k.barcode, k.vkey
  ),
  ended as (
    select v.*,
           case p_bucket
             when 'day' then v.last_day
             when 'week' then date_trunc('week', v.last_day::timestamp)::date
             when 'month' then date_trunc('month', v.last_day::timestamp)::date
             else p_from
           end as bucket_start
    from visits v
    where v.all_done
      and v.last_day between p_from and p_to
      -- Its last pass ended by a PAUSE that still holds: the visit goes on.
      and not exists (
        select 1 from core.station_intervals z
        where z.status = 'paused' and z.station_no = v.station_no and z.out_scan_id = v.last_out
      )
  ),
  vagg as (
    select e.station_no, e.bucket_start,
           count(*)::integer as count_through,
           count(distinct e.barcode)::integer as elements_through,
           round((percentile_cont(0.5) within group (order by e.seconds)
             filter (where not e.is_checkout))::numeric)::integer as time_per_piece_seconds,
           round((percentile_cont(0.5) within group (order by e.working_seconds)
             filter (where not e.is_checkout))::numeric)::integer as time_per_piece_working_seconds,
           round(avg(e.seconds) filter (where not e.is_checkout))::integer as mean_piece_seconds,
           coalesce(sum(e.seconds) filter (where not e.is_checkout), 0)::integer as pass_seconds_total
    from ended e
    group by e.station_no, e.bucket_start
  ),
  pagg as (
    select iv.station_no, iv.bucket_start,
           (count(*) filter (where iv.is_rework))::integer as rework_passes,
           max(iv.wait_before_seconds) as longest_wait_before_seconds,
           max(iv.wait_before_working_seconds) as longest_wait_before_working_seconds,
           round(avg(iv.wait_before_seconds))::integer as avg_wait_before_seconds,
           round(avg(iv.wait_before_working_seconds))::integer as avg_wait_before_working_seconds,
           (array_agg(iv.station order by iv.start_at desc))[1] as station,
           (array_agg(iv.station_kind order by iv.start_at desc))[1] as station_kind
    from iv
    group by iv.station_no, iv.bucket_start
  ),
  types as (
    select t.station_no, t.bucket_start,
           jsonb_agg(jsonb_build_object(
             'elementTypeId', t.element_type_id,
             'count', t.n,
             'medianSeconds', t.median_seconds,
             'medianWorkingSeconds', t.median_working_seconds,
             'meanSeconds', t.mean_seconds
           ) order by t.element_type_id) as by_element_type
    from (
      select e.station_no, e.bucket_start, e.element_type_id,
             count(*)::integer as n,
             round(percentile_cont(0.5) within group (order by e.seconds)::numeric)::integer as median_seconds,
             round(percentile_cont(0.5) within group (order by e.working_seconds)::numeric)::integer as median_working_seconds,
             round(avg(e.seconds))::integer as mean_seconds
      from ended e
      where not e.is_checkout
      group by e.station_no, e.bucket_start, e.element_type_id
    ) t
    group by t.station_no, t.bucket_start
  ),
  facts as (
    select f.*,
           case p_bucket
             when 'day' then f.local_day
             when 'week' then date_trunc('week', f.local_day::timestamp)::date
             when 'month' then date_trunc('month', f.local_day::timestamp)::date
             else p_from
           end as bucket_start
    from core.station_day_facts f
    where f.local_day between p_from and p_to
      and (p_station_no is null or f.station_no = p_station_no)
  ),
  dayagg as (
    select f.station_no, f.bucket_start,
           count(*)::integer as days_active,
           sum(f.missing_scan_out_count)::integer as missing_scan_out_count,
           -- Elements on the station now: only the newest day knows.
           (array_agg(f.open_count order by f.local_day desc))[1] as open_count,
           sum(f.available_seconds)::integer as available_seconds,
           sum(f.observed_seconds)::integer as observed_seconds,
           sum(f.busy_seconds)::integer as busy_seconds,
           sum(f.busy_in_shift_seconds)::integer as busy_in_shift_seconds,
           sum(f.idle_seconds)::integer as idle_seconds,
           max(f.longest_gap_seconds) as longest_gap_seconds,
           min(f.first_scan_at) as first_scan_at,
           max(f.last_scan_at) as last_scan_at,
           (array_agg(f.station order by f.local_day desc))[1] as station,
           (array_agg(f.station_kind order by f.local_day desc))[1] as station_kind
    from facts f
    group by f.station_no, f.bucket_start
  ),
  gapagg as (
    select f.station_no, f.bucket_start,
           jsonb_agg(g.gap order by g.gap ->> 'startAt') as gaps
    from facts f
    cross join lateral jsonb_array_elements(f.gaps) as g (gap)
    group by f.station_no, f.bucket_start
  ),
  keys as (
    select a.station_no, a.bucket_start from pagg a
    union
    select v.station_no, v.bucket_start from vagg v
    union
    select d.station_no, d.bucket_start from dayagg d
  )
  select
    k.bucket_start,
    k.station_no,
    coalesce(c.name, d.station, a.station, 'Station nr. ' || k.station_no),
    coalesce(c.kind, d.station_kind, a.station_kind),
    coalesce(c.sort_order, 1000000 + k.station_no),
    c.station_no is not null,
    true,
    coalesce(v.count_through, 0),
    coalesce(v.elements_through, 0),
    coalesce(a.rework_passes, 0),
    coalesce(d.missing_scan_out_count, 0),
    coalesce(d.open_count, 0),
    v.time_per_piece_seconds,
    v.time_per_piece_working_seconds,
    v.mean_piece_seconds,
    coalesce(v.pass_seconds_total, 0),
    d.available_seconds,
    d.observed_seconds,
    d.busy_seconds,
    d.busy_in_shift_seconds,
    d.idle_seconds,
    d.longest_gap_seconds,
    coalesce(g.gaps, '[]'::jsonb),
    a.longest_wait_before_seconds,
    a.longest_wait_before_working_seconds,
    a.avg_wait_before_seconds,
    a.avg_wait_before_working_seconds,
    d.first_scan_at,
    d.last_scan_at,
    coalesce(t.by_element_type, '[]'::jsonb),
    coalesce(d.days_active, 0),
    coalesce((
      select jsonb_agg(jsonb_build_object('elementTypeId', n.element_type_id, 'seconds', n.seconds)
                       order by n.element_type_id)
      from config.normal_times n
      where n.station_no = k.station_no
    ), '[]'::jsonb)
  from keys k
  left join pagg a on a.station_no = k.station_no and a.bucket_start = k.bucket_start
  left join vagg v on v.station_no = k.station_no and v.bucket_start = k.bucket_start
  left join dayagg d on d.station_no = k.station_no and d.bucket_start = k.bucket_start
  left join types t on t.station_no = k.station_no and t.bucket_start = k.bucket_start
  left join gapagg g on g.station_no = k.station_no and g.bucket_start = k.bucket_start
  left join config.stations c on c.station_no = k.station_no
  order by 1, 5, 2;
$$;

comment on function rpt.station_performance(date, date, integer, text) is
  'Station figures for a period per bucket. count_through and time per piece count visits (as core.station_day_facts), rework and waits passes.';

revoke all on function rpt.station_performance(date, date, integer, text) from public, anon;
grant execute on function rpt.station_performance(date, date, integer, text) to authenticated;
