-- Review fixes for the machine data in the read model and the reports
-- (docs/machine-data.md §3 to §6). The rules of 20261116130000_rpt.sql hold:
-- security invoker, stable, search_path '', no clock inside, execute for
-- authenticated only.

-- ---------------------------------------------------------------------------
-- Indexes for the time-window reads of lib/readmodel/machine-write.ts
-- (loadRawMachine and the window rebuild). Each matches its query exactly.
-- ---------------------------------------------------------------------------

-- where coalesce(weld_start, left_welder) >= $1 and coalesce(weld_start, left_welder) < $2
create index if not exists kmw_frames_start_idx on raw.kmw_frames ((coalesce(weld_start, left_welder)));
-- where entered_buffer >= $1 and entered_buffer < $2 (kmw_parts_time_idx is on first_seen)
create index if not exists kmw_parts_entered_idx on raw.kmw_parts (entered_buffer);
-- The machine API tables are keyed (machine_id, ...): a window over every machine needs the time first.
create index if not exists machine_states_start_idx on raw.machine_states (start_at);
create index if not exists machine_stops_start_idx on raw.machine_stops (start_at);
create index if not exists machine_counter_hours_hour_idx on raw.machine_counter_hours (hour_start);
create index if not exists machine_runs_start_idx on raw.machine_runs (start_at);
-- raw.schirmer_parts (label_time) and raw.kmw_buffer (slot_time, the key) have theirs.

-- core.machine_events by event_at over every machine: the window rebuild's
-- read and delete (machine_events_machine_time_idx has the machine first).
create index if not exists machine_events_time_idx on core.machine_events (event_at);

-- ---------------------------------------------------------------------------
-- rpt.today: an open running period stops counting once a later period started
-- ---------------------------------------------------------------------------

-- machines_running: active machine and buffer stations with a running period
-- around p_now. A period still open (no end yet) counts for a day after its
-- start, and only while no later running or stopped period of the station has
-- started by p_now (the gateway may never close it).
create or replace function rpt.today(p_today date, p_now timestamptz, p_active_days integer default 14)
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
        and (e.ended_at > p_now
             or (e.ended_at is null
                 and e.event_at > p_now - interval '1 day'
                 and not exists (
                   select 1 from core.machine_events n
                    where n.station_no = e.station_no
                      and n.event_type in ('running', 'stopped')
                      and n.event_at > e.event_at
                      and n.event_at <= p_now))))::integer,
    (select count(*) from config.stations c
      where c.active and c.kind in ('machine', 'buffer'))::integer;
$$;

-- ---------------------------------------------------------------------------
-- rpt.machine_timeline: an open period ends where the station's next starts
-- ---------------------------------------------------------------------------

-- Running and stopped periods and registered stops of one station that touch
-- [p_from, p_to), oldest first. An open running or stopped period (no end
-- yet) ends where the next running or stopped period of the station starts,
-- as deriveMachineStationDay has it; one with no later period stays open
-- (end_at null) and the wrapper ends it at "now". So a period the gateway
-- never closed is not drawn over every later day. Not clipped to the day.
-- seconds: the stop's own duration, else the period's length, null while open.
create or replace function rpt.machine_timeline(p_station_no integer, p_from timestamptz, p_to timestamptz)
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
  with e as (
    select
      e.event_type,
      e.event_at,
      case
        when e.ended_at is not null or e.event_type = 'stop' then e.ended_at
        else (
          select n.event_at from core.machine_events n
           where n.station_no = e.station_no
             and n.event_type in ('running', 'stopped')
             and n.event_at > e.event_at
           order by n.event_at
           limit 1)
      end as ended_at,
      e.duration_seconds,
      e.value,
      e.payload
    from core.machine_events e
    where e.station_no = p_station_no
      and e.event_type in ('running', 'stopped', 'stop')
      and e.event_at < p_to
      and (e.ended_at is null or e.ended_at > p_from)
  )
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
  from e
  where e.ended_at is null or e.ended_at > p_from
  order by e.event_at, e.event_type;
$$;

-- ---------------------------------------------------------------------------
-- Grants: authenticated only (create or replace keeps them; stated again)
-- ---------------------------------------------------------------------------

revoke all on function rpt.today(date, timestamptz, integer) from public, anon;
grant execute on function rpt.today(date, timestamptz, integer) to authenticated;
revoke all on function rpt.machine_timeline(integer, timestamptz, timestamptz) from public, anon;
grant execute on function rpt.machine_timeline(integer, timestamptz, timestamptz) to authenticated;
