-- Machine data in the reports: Schirmer, KMW Svejser and KMW Buffer
-- (docs/machine-data.md §6, docs/reports.md §9).
--
-- Everything here reads core.machine_events (filled by lib/derive from raw.*,
-- shapes in docs/machine-data.md §3), core.station_day_facts and
-- core.order_steps. The rules of 20261116130000_rpt.sql hold: security
-- invoker, stable, search_path '', no clock and no time zone inside (days come
-- in as timestamptz bounds the wrapper computes, "now" as p_now), unknown is
-- null, execute for authenticated only.

-- The machine pages read one station's events of one kind over a day.
create index if not exists machine_events_station_type_time_idx
  on core.machine_events (station_no, event_type, event_at);

-- ---------------------------------------------------------------------------
-- rpt.today: the machines too
-- ---------------------------------------------------------------------------

-- The return type grows by two columns, so the function is dropped first.
drop function rpt.today(date, timestamptz, integer);

-- The today strip. p_today is the Copenhagen day of p_now.
-- machines_running: active machine and buffer stations with a running period
-- around p_now. A period still open (no end yet) counts for a day after its
-- start, so a machine whose data stopped coming does not run for ever.
create function rpt.today(p_today date, p_now timestamptz, p_active_days integer default 14)
returns table (
  orders_in_progress  integer,  -- every order not packed
  orders_active       integer,  -- of them, scanned within p_active_days
  orders_at_risk      integer,  -- in progress and late or at risk
  orders_packed_today integer,
  passes_today        integer,  -- finished passes that ended today, all stations
  elements_through    integer,  -- distinct elements among them
  elements_packed     integer,  -- distinct elements through packing today
  stations_running    integer,  -- stations with an element on them now
  stations_total      integer,  -- active assembly and packing stations
  machines_running    integer,  -- machine and buffer stations running now
  machines_total      integer   -- active machine and buffer stations
)
language sql
stable
set search_path = ''
as $$
  select
    (select count(*) from core.orders o where o.status = 'in_progress')::integer,
    (select count(*) from core.orders o
      where o.status = 'in_progress'
        and o.last_scan_at >= p_now - make_interval(days => p_active_days))::integer,
    (select count(*) from core.orders o
      where o.status = 'in_progress' and (o.at_risk or o.due_at <= p_now))::integer,
    (select count(*) from core.orders o
      where o.status = 'packed' and o.packed_local_day = p_today)::integer,
    (select count(*) from core.station_intervals i
      where i.status = 'done' and i.local_day = p_today)::integer,
    (select count(distinct i.barcode) from core.station_intervals i
      where i.status = 'done' and i.local_day = p_today)::integer,
    (select count(distinct i.barcode) from core.station_intervals i
      where i.status = 'done' and i.local_day = p_today and i.station_kind = 'packing')::integer,
    (select count(distinct i.station_no) from core.station_intervals i where i.status = 'open')::integer,
    (select count(*) from config.stations c
      where c.active and c.kind in ('assembly', 'packing'))::integer,
    (select count(distinct e.station_no)
       from core.machine_events e
       join config.stations c on c.station_no = e.station_no
      where c.active and c.kind in ('machine', 'buffer')
        and e.event_type = 'running'
        and e.event_at <= p_now
        and (e.ended_at > p_now or (e.ended_at is null and e.event_at > p_now - interval '1 day')))::integer,
    (select count(*) from config.stations c
      where c.active and c.kind in ('machine', 'buffer'))::integer;
$$;

-- ---------------------------------------------------------------------------
-- One machine's day
-- ---------------------------------------------------------------------------

-- Running and stopped periods and registered stops of one station that touch
-- [p_from, p_to), oldest first. Not clipped: the wrapper clips to the day and
-- ends an open period at "now". seconds: the stop's own duration, else the
-- period's length, null while open.
create function rpt.machine_timeline(p_station_no integer, p_from timestamptz, p_to timestamptz)
returns table (
  event_type text,         -- running, stopped or stop
  start_at   timestamptz,
  end_at     timestamptz,  -- null: still open
  seconds    integer,
  reason     text,         -- stop only; 'Ikke registreret' when none was given
  category   text,
  planned    boolean
)
language sql
stable
set search_path = ''
as $$
  select
    e.event_type,
    e.event_at,
    e.ended_at,
    coalesce(
      e.duration_seconds,
      case when e.event_type = 'stop' then round(e.value)::integer end,
      round(extract(epoch from (e.ended_at - e.event_at)))::integer
    ),
    case when e.event_type = 'stop'
      then coalesce(nullif(pg_catalog.btrim(e.payload ->> 'reason'), ''), 'Ikke registreret')
    end,
    nullif(e.payload ->> 'category', ''),
    case when e.event_type = 'stop' then coalesce((e.payload ->> 'planned')::boolean, false) end
  from core.machine_events e
  where e.station_no = p_station_no
    and e.event_type in ('running', 'stopped', 'stop')
    and e.event_at < p_to
    and (e.ended_at is null or e.ended_at > p_from)
  order by e.event_at, e.event_type;
$$;

-- The hourly counters of one station with hour_start in [p_from, p_to).
create function rpt.machine_counters(p_station_no integer, p_from timestamptz, p_to timestamptz)
returns table (
  counter    text,         -- internal name: snit, lot, welds, welded, ind, ud, ...
  hour_start timestamptz,
  produced   integer,
  rejected   integer
)
language sql
stable
set search_path = ''
as $$
  select
    coalesce(e.payload ->> 'counter', 'ukendt'),
    e.event_at,
    coalesce(round(e.value)::integer, 0),
    coalesce(round((e.payload ->> 'rejected')::numeric)::integer, 0)
  from core.machine_events e
  where e.station_no = p_station_no
    and e.event_type = 'counter_hour'
    and e.event_at >= p_from
    and e.event_at < p_to
  order by 1, 2;
$$;

-- Registered stops that started in [p_from, p_to), summed per station and
-- reason, the longest first within a station. All machines, or one.
create function rpt.machine_stops(p_from timestamptz, p_to timestamptz, p_station_no integer default null)
returns table (
  station_no integer,
  name       text,
  kind       text,
  sort_order integer,
  reason     text,
  category   text,
  planned    boolean,
  stops      integer,
  seconds    bigint,
  longest_seconds integer
)
language sql
stable
set search_path = ''
as $$
  with s as (
    select
      e.station_no,
      coalesce(c.name, e.machine) as name,
      coalesce(c.kind, 'machine') as kind,
      c.sort_order,
      coalesce(nullif(pg_catalog.btrim(e.payload ->> 'reason'), ''), 'Ikke registreret') as reason,
      nullif(e.payload ->> 'category', '') as category,
      coalesce((e.payload ->> 'planned')::boolean, false) as planned,
      coalesce(
        e.duration_seconds,
        round(e.value)::integer,
        round(extract(epoch from (e.ended_at - e.event_at)))::integer
      ) as seconds
    from core.machine_events e
    left join config.stations c on c.station_no = e.station_no
    where e.event_type = 'stop'
      and e.event_at >= p_from
      and e.event_at < p_to
      and (p_station_no is null or e.station_no = p_station_no)
  )
  select s.station_no, s.name, s.kind, s.sort_order, s.reason, min(s.category), s.planned,
         count(*)::integer, coalesce(sum(s.seconds), 0)::bigint, max(s.seconds)::integer
  from s
  group by s.station_no, s.name, s.kind, s.sort_order, s.reason, s.planned
  order by s.sort_order nulls last, s.station_no, 9 desc, s.reason;
$$;

-- ---------------------------------------------------------------------------
-- The buffer
-- ---------------------------------------------------------------------------

-- The buffer now: the newest fill level at or before p_now (one row, nulls
-- without one), the buffer station and the capacity setting (elements).
create function rpt.buffer_now(p_now timestamptz)
returns table (
  station_no          integer,
  station_name        text,
  capacity            numeric,      -- config.settings buffer_capacity, elements
  at                  timestamptz,  -- the fill level's 5-minute slot
  percent_occupied    numeric,
  free_compartments   integer,
  parts               integer,
  elements            integer,
  orders              integer,
  oldest_part_minutes numeric,
  oldest_order_no     integer,
  parts_over_4h       integer,
  parts_over_24h      integer
)
language sql
stable
set search_path = ''
as $$
  with f as (
    select e.event_at, e.value, e.payload
    from core.machine_events e
    where e.machine = 'buffer' and e.event_type = 'fill_level' and e.event_at <= p_now
    order by e.event_at desc
    limit 1
  ),
  b as (
    select c.station_no, c.name
    from config.stations c
    where c.kind = 'buffer'
    order by c.active desc, c.sort_order, c.station_no
    limit 1
  )
  select
    b.station_no,
    b.name,
    (select (s.value #>> '{}')::numeric from config.settings s where s.key = 'buffer_capacity'),
    f.event_at,
    f.value,
    round((f.payload ->> 'freeCompartments')::numeric)::integer,
    round((f.payload ->> 'parts')::numeric)::integer,
    round((f.payload ->> 'elements')::numeric)::integer,
    round((f.payload ->> 'orders')::numeric)::integer,
    (f.payload ->> 'oldestPartMinutes')::numeric,
    round((f.payload ->> 'oldestOrderNo')::numeric)::integer,
    round((f.payload ->> 'partsOver4h')::numeric)::integer,
    round((f.payload ->> 'partsOver24h')::numeric)::integer
  from (select 1) one
  left join f on true
  left join b on true;
$$;

-- The fill level over [p_from, p_to), one row per 5-minute slot, oldest first.
create function rpt.buffer_fill(p_from timestamptz, p_to timestamptz)
returns table (
  at                  timestamptz,
  percent_occupied    numeric,
  parts               integer,
  elements            integer,
  orders              integer,
  oldest_part_minutes numeric,
  parts_over_4h       integer,
  parts_over_24h      integer
)
language sql
stable
set search_path = ''
as $$
  select
    e.event_at,
    e.value,
    round((e.payload ->> 'parts')::numeric)::integer,
    round((e.payload ->> 'elements')::numeric)::integer,
    round((e.payload ->> 'orders')::numeric)::integer,
    (e.payload ->> 'oldestPartMinutes')::numeric,
    round((e.payload ->> 'partsOver4h')::numeric)::integer,
    round((e.payload ->> 'partsOver24h')::numeric)::integer
  from core.machine_events e
  where e.machine = 'buffer'
    and e.event_type = 'fill_level'
    and e.event_at >= p_from
    and e.event_at < p_to
  order by e.event_at;
$$;

-- The orders with parts in the buffer at p_now, the one waiting longest first:
-- a buffer run that started at or before p_now and had not ended. Parts that
-- entered more than 30 days before p_now are left out (a part whose exit was
-- never seen would wait for ever). Order numbers below 1000 are the machine
-- builder's test parts (docs/machine-data.md §3) and are left out too.
create function rpt.buffer_waiting(p_now timestamptz, p_limit integer default 20)
returns table (
  order_no        integer,
  customer        text,
  case_name       text,
  delivery_year   integer,
  delivery_week   integer,
  due_at          timestamptz,
  parts           integer,
  elements        integer,
  first_in_at     timestamptz,
  waiting_seconds integer,      -- p_now minus the first part's entry
  parts_over_4h   integer,
  parts_over_24h  integer,
  total_orders    integer       -- orders in the buffer, before the limit
)
language sql
stable
set search_path = ''
as $$
  with r as (
    select e.order_no, e.barcode, e.event_at
    from core.machine_events e
    where e.machine = 'buffer'
      and e.event_type = 'run'
      and e.order_no >= 1000
      and e.event_at <= p_now
      and e.event_at > p_now - interval '30 days'
      and (e.ended_at is null or e.ended_at > p_now)
  ),
  g as (
    select
      r.order_no,
      count(*)::integer as parts,
      count(distinct r.barcode)::integer as elements,
      min(r.event_at) as first_in_at,
      (count(*) filter (where r.event_at <= p_now - interval '4 hours'))::integer as over_4h,
      (count(*) filter (where r.event_at <= p_now - interval '24 hours'))::integer as over_24h
    from r
    group by r.order_no
  )
  select
    g.order_no, o.customer, o.case_name, o.delivery_year, o.delivery_week, o.due_at,
    g.parts, g.elements, g.first_in_at,
    round(extract(epoch from (p_now - g.first_in_at)))::integer,
    g.over_4h, g.over_24h,
    (count(*) over ())::integer
  from g
  left join core.orders o on o.order_no = g.order_no
  order by g.first_in_at, g.order_no
  limit greatest(p_limit, 1);
$$;

-- ---------------------------------------------------------------------------
-- The part path of an order: Schirmer label, weld, corner cleaning, buffer,
-- the first station scan. One row per element with machine events.
-- ---------------------------------------------------------------------------

create function rpt.order_part_paths(p_order_no integer)
returns table (
  barcode            text,
  "position"         integer,
  sub_position       integer,
  piece              integer,
  element_type_name  text,
  schirmer_parts     integer,       -- parts labelled on the Schirmer
  labelled_first_at  timestamptz,
  labelled_last_at   timestamptz,
  weld_start_at      timestamptz,
  weld_end_at        timestamptz,
  weld_seconds       integer,       -- sum of total_sec of the frames
  cleaned_at         timestamptz,   -- corner cleaning done
  buffer_in_at       timestamptz,
  buffer_out_at      timestamptz,   -- null while any part is still in the buffer
  buffer_parts       integer,
  buffer_open        integer,       -- parts still in the buffer
  station_at         timestamptz,   -- the first scan at a station
  station_no         integer,
  station_name       text
)
language sql
stable
set search_path = ''
as $$
  with m as (
    select e.machine, e.event_type, e.barcode, e.event_at, e.ended_at, e.value
    from core.machine_events e
    where e.order_no = p_order_no
      and e.barcode is not null
      and e.event_type in ('part', 'run')
  ),
  k as (
    select
      m.barcode,
      (count(*) filter (where m.machine = 'schirmer' and m.event_type = 'part'))::integer as schirmer_parts,
      min(m.event_at) filter (where m.machine = 'schirmer' and m.event_type = 'part') as labelled_first_at,
      max(m.event_at) filter (where m.machine = 'schirmer' and m.event_type = 'part') as labelled_last_at,
      min(m.event_at) filter (where m.machine = 'kmw_welding') as weld_start_at,
      max(m.ended_at) filter (where m.machine = 'kmw_welding') as weld_end_at,
      round(sum(m.value) filter (where m.machine = 'kmw_welding'))::integer as weld_seconds,
      max(m.ended_at) filter (where m.machine = 'kmw_corner_cleaning') as cleaned_at,
      min(m.event_at) filter (where m.machine = 'buffer' and m.event_type = 'run') as buffer_in_at,
      case
        when bool_or(m.ended_at is null) filter (where m.machine = 'buffer' and m.event_type = 'run') then null
        else max(m.ended_at) filter (where m.machine = 'buffer' and m.event_type = 'run')
      end as buffer_out_at,
      (count(*) filter (where m.machine = 'buffer' and m.event_type = 'run'))::integer as buffer_parts,
      (count(*) filter (where m.machine = 'buffer' and m.event_type = 'run' and m.ended_at is null))::integer as buffer_open
    from m
    group by m.barcode
  )
  select
    k.barcode, el.position, el.sub_position, el.piece, t.name,
    k.schirmer_parts, k.labelled_first_at, k.labelled_last_at,
    k.weld_start_at, k.weld_end_at, k.weld_seconds, k.cleaned_at,
    k.buffer_in_at, k.buffer_out_at, k.buffer_parts, k.buffer_open,
    s.start_at, s.station_no, s.station_name
  from k
  left join core.elements el on el.barcode = k.barcode
  left join config.element_types t on t.id = el.element_type_id
  left join lateral (
    select i.start_at, i.station_no, coalesce(c.name, i.station) as station_name
    from core.station_intervals i
    left join config.stations c on c.station_no = i.station_no
    where i.barcode = k.barcode
    order by i.start_at, i.interval_id
    limit 1
  ) s on true
  order by el.position nulls last, el.sub_position nulls last, el.piece nulls last,
           coalesce(k.labelled_first_at, k.weld_start_at, k.buffer_in_at), k.barcode;
$$;

-- ---------------------------------------------------------------------------
-- Grants: authenticated only
-- ---------------------------------------------------------------------------

revoke all on function rpt.today(date, timestamptz, integer) from public, anon;
grant execute on function rpt.today(date, timestamptz, integer) to authenticated;
revoke all on function rpt.machine_timeline(integer, timestamptz, timestamptz) from public, anon;
grant execute on function rpt.machine_timeline(integer, timestamptz, timestamptz) to authenticated;
revoke all on function rpt.machine_counters(integer, timestamptz, timestamptz) from public, anon;
grant execute on function rpt.machine_counters(integer, timestamptz, timestamptz) to authenticated;
revoke all on function rpt.machine_stops(timestamptz, timestamptz, integer) from public, anon;
grant execute on function rpt.machine_stops(timestamptz, timestamptz, integer) to authenticated;
revoke all on function rpt.buffer_now(timestamptz) from public, anon;
grant execute on function rpt.buffer_now(timestamptz) to authenticated;
revoke all on function rpt.buffer_fill(timestamptz, timestamptz) from public, anon;
grant execute on function rpt.buffer_fill(timestamptz, timestamptz) to authenticated;
revoke all on function rpt.buffer_waiting(timestamptz, integer) from public, anon;
grant execute on function rpt.buffer_waiting(timestamptz, integer) to authenticated;
revoke all on function rpt.order_part_paths(integer) from public, anon;
grant execute on function rpt.order_part_paths(integer) to authenticated;
