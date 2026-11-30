-- Packing checklist, Arbejdsform Pakning (docs/plan-packing-checklist.md §7,
-- build step 13). A check-out is an Out with Event CheckedOut at a Pakning
-- station: a moment, not a measured time.
--
-- core.station_intervals.is_checkout: the pass ended with a check-out
-- (end_event checked_out). It counts as a pass ("Gennem i dag") and for
-- packed, never in a time per piece: rpt.station_performance,
-- rpt.station_type_distribution, rpt.calc_vs_measured and
-- rpt.baseline_suggestion leave it out of their medians and means (the
-- station day facts and the typical times do the same in lib/derive and
-- lib/readmodel).
--
-- core.elements.checked_out_at: the element's standing check-out (the latest,
-- not undone, not scanned in at assembly since). Null if none.
--
-- core.orders.elements_checked_out: elements checked out (with a document the
-- expected ones, at most Antal per position). packed_source gets checklist:
-- packed, and every expected element checked out. missing_elements entries
-- gain checkedOut.
--
-- rpt.incomplete_packed_orders also gives elements_checked_out. A new output
-- column means a new function: dropped, made again, granted again.
--
-- The new figures are filled by the next rebuild of the read model
-- (DERIVE_VERSION in apps/web/lib/readmodel/index.ts). Until then they read
-- null and 0; is_checkout is set below from end_event.
-- Safe to run again: every step checks first.

alter table core.station_intervals add column if not exists is_checkout boolean not null default false;
comment on column core.station_intervals.is_checkout is
  'Ended by a check-out at a Pakning station (end_event checked_out): counts as a pass, never in a time per piece.';
update core.station_intervals set is_checkout = true where end_event = 'checked_out' and not is_checkout;

alter table core.elements add column if not exists checked_out_at timestamptz;
comment on column core.elements.checked_out_at is
  'Its standing check-out at a Pakning station: the latest not undone; null if none or scanned in at assembly since.';

alter table core.orders add column if not exists elements_checked_out integer not null default 0;
comment on column core.orders.elements_checked_out is
  'Elements with a standing check-out. With a document only expected ones, at most Antal per position.';

alter table core.orders drop constraint if exists orders_packed_source_check;
alter table core.orders add constraint orders_packed_source_check
  check (packed_source in ('document', 'scans', 'checklist'));
comment on column core.orders.packed_source is
  'How packed was decided: document (the 3E list), scans (no list), checklist (the list, and every expected element checked out).';

-- ---------------------------------------------------------------------------
-- Time per piece leaves check-outs out (same signatures and columns as before)
-- ---------------------------------------------------------------------------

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
set search_path = ''
as $$
  with iv as (
    select i.station_no, i.station, i.station_kind, i.barcode, i.is_rework, i.start_at, i.is_checkout,
           coalesce(i.allocated_seconds, i.duration_seconds) as duration_seconds,
           coalesce(i.allocated_working_seconds, i.duration_working_seconds) as duration_working_seconds,
           i.wait_before_seconds, i.wait_before_working_seconds, i.element_type_id,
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
  agg as (
    select iv.station_no, iv.bucket_start,
           count(*)::integer as count_through,
           count(distinct iv.barcode)::integer as elements_through,
           (count(*) filter (where iv.is_rework))::integer as rework_passes,
           round((percentile_cont(0.5) within group (order by iv.duration_seconds)
             filter (where not iv.is_checkout))::numeric)::integer as time_per_piece_seconds,
           round((percentile_cont(0.5) within group (order by iv.duration_working_seconds)
             filter (where not iv.is_checkout))::numeric)::integer as time_per_piece_working_seconds,
           round(avg(iv.duration_seconds) filter (where not iv.is_checkout))::integer as mean_piece_seconds,
           coalesce(sum(iv.duration_seconds) filter (where not iv.is_checkout), 0)::integer as pass_seconds_total,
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
      select iv.station_no, iv.bucket_start, iv.element_type_id,
             count(*)::integer as n,
             round(percentile_cont(0.5) within group (order by iv.duration_seconds)::numeric)::integer as median_seconds,
             round(percentile_cont(0.5) within group (order by iv.duration_working_seconds)::numeric)::integer as median_working_seconds,
             round(avg(iv.duration_seconds))::integer as mean_seconds
      from iv
      where not iv.is_checkout
      group by iv.station_no, iv.bucket_start, iv.element_type_id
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
    select a.station_no, a.bucket_start from agg a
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
    coalesce(a.count_through, 0),
    coalesce(a.elements_through, 0),
    coalesce(a.rework_passes, 0),
    coalesce(d.missing_scan_out_count, 0),
    coalesce(d.open_count, 0),
    a.time_per_piece_seconds,
    a.time_per_piece_working_seconds,
    a.mean_piece_seconds,
    coalesce(a.pass_seconds_total, 0),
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
  left join agg a on a.station_no = k.station_no and a.bucket_start = k.bucket_start
  left join dayagg d on d.station_no = k.station_no and d.bucket_start = k.bucket_start
  left join types t on t.station_no = k.station_no and t.bucket_start = k.bucket_start
  left join gapagg g on g.station_no = k.station_no and g.bucket_start = k.bucket_start
  left join config.stations c on c.station_no = k.station_no
  order by 1, 5, 2;
$$;

create or replace function rpt.station_type_distribution(p_station_no integer, p_from date, p_to date)
returns table (
  element_type_id        text,
  element_type_name      text,
  passes                 integer,
  min_seconds            integer,
  p25_seconds            integer,
  median_seconds         integer,
  p75_seconds            integer,
  max_seconds            integer,
  mean_seconds           integer,
  median_working_seconds integer,
  normal_seconds         integer
)
language sql
stable
set search_path = ''
as $$
  select
    m.element_type_id,
    t.name,
    m.passes, m.min_seconds, m.p25_seconds, m.median_seconds, m.p75_seconds, m.max_seconds,
    m.mean_seconds, m.median_working_seconds,
    n.seconds
  from (
    select i.element_type_id,
           count(*)::integer as passes,
           min(i.split_seconds) as min_seconds,
           round(percentile_cont(0.25) within group (order by i.split_seconds)::numeric)::integer as p25_seconds,
           round(percentile_cont(0.5) within group (order by i.split_seconds)::numeric)::integer as median_seconds,
           round(percentile_cont(0.75) within group (order by i.split_seconds)::numeric)::integer as p75_seconds,
           max(i.split_seconds) as max_seconds,
           round(avg(i.split_seconds))::integer as mean_seconds,
           round(percentile_cont(0.5) within group (order by i.split_working_seconds)::numeric)::integer as median_working_seconds
    from (
      select s.element_type_id,
             coalesce(s.allocated_seconds, s.duration_seconds) as split_seconds,
             coalesce(s.allocated_working_seconds, s.duration_working_seconds) as split_working_seconds
      from core.station_intervals s
      where s.station_no = p_station_no
        and s.status = 'done'
        and not s.is_checkout
        and s.local_day between p_from and p_to
    ) i
    group by i.element_type_id
  ) m
  left join config.element_types t on t.id = m.element_type_id
  left join config.normal_times n on n.station_no = p_station_no and n.element_type_id = m.element_type_id
  order by t.sort_order nulls last, m.element_type_id nulls last;
$$;

create or replace function rpt.calc_vs_measured(
  p_from date,
  p_to date,
  p_element_type_id text default null,
  p_station_no integer default null
)
returns table (
  station_no             integer,
  station_name           text,
  station_kind           text,
  element_type_id        text,
  element_type_name      text,
  calculated_seconds     integer,
  normal_seconds         integer,
  passes                 integer,
  rework_passes          integer,
  median_seconds         integer,
  median_working_seconds integer,
  mean_seconds           integer
)
language plpgsql
stable
set search_path = ''
as $$
begin
  perform rpt.require_role('admin', 'ledelse', 'planner');

  return query
    with m as (
      select i.station_no as m_station_no,
             i.element_type_id as m_type,
             count(*)::integer as m_passes,
             (count(*) filter (where i.is_rework))::integer as m_rework,
             round(percentile_cont(0.5) within group (
               order by coalesce(i.allocated_seconds, i.duration_seconds))::numeric)::integer as m_median,
             round(percentile_cont(0.5) within group (
               order by coalesce(i.allocated_working_seconds, i.duration_working_seconds))::numeric)::integer as m_median_working,
             round(avg(coalesce(i.allocated_seconds, i.duration_seconds)))::integer as m_mean,
             (array_agg(i.station order by i.start_at desc))[1] as m_station,
             (array_agg(i.station_kind order by i.start_at desc))[1] as m_kind
      from core.station_intervals i
      where i.status = 'done'
        and not i.is_checkout
        and i.local_day between p_from and p_to
        and i.element_type_id is not null
      group by i.station_no, i.element_type_id
    ),
    keys as (
      select ct.station_no as k_station_no, ct.element_type_id as k_type from config.calculated_times ct
      union
      select m.m_station_no, m.m_type from m
    )
    select k.k_station_no,
           coalesce(c.name, m.m_station, 'Station nr. ' || k.k_station_no),
           coalesce(c.kind, m.m_kind),
           k.k_type,
           coalesce(t.name, k.k_type),
           ct.seconds,
           n.seconds,
           coalesce(m.m_passes, 0),
           coalesce(m.m_rework, 0),
           m.m_median,
           m.m_median_working,
           m.m_mean
    from keys k
    left join m on m.m_station_no = k.k_station_no and m.m_type = k.k_type
    left join config.calculated_times ct on ct.station_no = k.k_station_no and ct.element_type_id = k.k_type
    left join config.normal_times n on n.station_no = k.k_station_no and n.element_type_id = k.k_type
    left join config.stations c on c.station_no = k.k_station_no
    left join config.element_types t on t.id = k.k_type
    where (p_element_type_id is null or k.k_type = p_element_type_id)
      and (p_station_no is null or k.k_station_no = p_station_no)
    order by t.sort_order nulls last, k.k_type, c.sort_order nulls last, k.k_station_no;
end
$$;

create or replace function rpt.baseline_suggestion(p_from date, p_to date, p_min_samples integer default 1)
returns table (
  station_no             integer,
  station_name           text,
  station_kind           text,
  element_type_id        text,
  element_type_name      text,
  samples                integer,
  median_seconds         integer,
  median_working_seconds integer,
  mean_seconds           integer,
  p25_seconds            integer,
  p75_seconds            integer,
  current_seconds        integer,
  current_source         text
)
language sql
stable
set search_path = ''
as $$
  select m.station_no,
         coalesce(c.name, m.station, 'Station nr. ' || m.station_no),
         coalesce(c.kind, m.station_kind),
         m.element_type_id,
         t.name,
         m.samples, m.median_seconds, m.median_working_seconds, m.mean_seconds,
         m.p25_seconds, m.p75_seconds,
         n.seconds, n.source
  from (
    select i.station_no, i.element_type_id,
           count(*)::integer as samples,
           round(percentile_cont(0.5) within group (order by i.split_seconds)::numeric)::integer as median_seconds,
           round(percentile_cont(0.5) within group (order by i.split_working_seconds)::numeric)::integer as median_working_seconds,
           round(avg(i.split_seconds))::integer as mean_seconds,
           round(percentile_cont(0.25) within group (order by i.split_seconds)::numeric)::integer as p25_seconds,
           round(percentile_cont(0.75) within group (order by i.split_seconds)::numeric)::integer as p75_seconds,
           (array_agg(i.station order by i.start_at desc))[1] as station,
           (array_agg(i.station_kind order by i.start_at desc))[1] as station_kind
    from (
      select s.station_no, s.element_type_id, s.station, s.station_kind, s.start_at,
             coalesce(s.allocated_seconds, s.duration_seconds) as split_seconds,
             coalesce(s.allocated_working_seconds, s.duration_working_seconds) as split_working_seconds
      from core.station_intervals s
      where s.status = 'done'
        and not s.is_checkout
        and s.local_day between p_from and p_to
    ) i
    group by i.station_no, i.element_type_id
    having count(*) >= greatest(1, coalesce(p_min_samples, 1))
  ) m
  left join config.stations c on c.station_no = m.station_no
  left join config.element_types t on t.id = m.element_type_id
  left join config.normal_times n on n.station_no = m.station_no and n.element_type_id = m.element_type_id
  order by c.sort_order nulls last, m.station_no, t.sort_order nulls last, m.element_type_id nulls last;
$$;

-- ---------------------------------------------------------------------------
-- rpt.incomplete_packed_orders: as before, plus elements_checked_out
-- ---------------------------------------------------------------------------

-- "Pakket ordre med manglende element": orders where packing has begun, the
-- 3E list still has positions not fully packed (or, once anything is checked
-- out, not fully checked out), and nothing has been scanned on the order for
-- p_quiet_hours. An order can't leave Pakning short, so this is the office's
-- list of orders still waiting for pieces.
drop function if exists rpt.incomplete_packed_orders(timestamptz, integer, integer, integer);

create function rpt.incomplete_packed_orders(
  p_now         timestamptz,
  p_quiet_hours integer default 12,
  p_limit       integer default 100,
  p_offset      integer default 0
)
returns table (
  order_no          integer,
  customer          text,
  case_name         text,
  status            text,
  delivery_year     integer,
  delivery_week     integer,
  elements_expected integer,
  elements_seen     integer,
  elements_packed   integer,
  elements_checked_out integer,
  missing_elements  jsonb,
  last_scan_at      timestamptz,
  total_count       bigint
)
language sql
stable
set search_path = ''
as $$
  select o.order_no, o.customer, o.case_name, o.status, o.delivery_year, o.delivery_week,
         o.elements_expected, o.elements_seen, o.elements_packed, o.elements_checked_out, o.missing_elements,
         o.last_scan_at, count(*) over ()
  from core.orders o
  where (o.elements_packed > 0 or o.elements_checked_out > 0)
    and case when jsonb_typeof(o.missing_elements) = 'array'
          then jsonb_array_length(o.missing_elements) else 0 end > 0
    and o.last_scan_at <= p_now - make_interval(hours => p_quiet_hours)
  order by o.last_scan_at desc, o.order_no desc
  limit greatest(1, least(coalesce(p_limit, 100), 1000))
  offset greatest(0, coalesce(p_offset, 0));
$$;

revoke all on function rpt.incomplete_packed_orders(timestamptz, integer, integer, integer) from public, anon;
grant execute on function rpt.incomplete_packed_orders(timestamptz, integer, integer, integer) to authenticated;
