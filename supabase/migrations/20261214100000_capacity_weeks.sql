-- rpt.capacity_weeks: the /kapacitet page (docs/plan-capacity-view.md,
-- "Decided"). For the whole factory, per week: the elements due against the
-- elements the factory measurably makes in the week's shift time. Counted in
-- elements, no calculated times, so every portal role may call it.
--
-- SECURITY DEFINER for the reason rpt.week_plan_documents gives: the load
-- comes from the 3E production lists (raw.order_documents, service only). It
-- returns only element counts, the customer and the delivery week per order,
-- to the four portal roles. search_path is pinned and it takes no identifier
-- from the caller. No clock and no time zone inside: p_today comes in.
--
-- Load, per week from the Monday of p_from, for p_weeks weeks:
--   * Orders: each order's positions from rpt.order_positions() (the newest
--     production list with its BS lists merged in, as /ugeplan reads them),
--     placed in its delivery week as rpt.week_plan_documents does
--     (core.orders' week when the order has one, else the list's "Lev. uge"
--     with its year from the list's date, as rpt.all_orders_base picks it:
--     a week 53 the year does not have is no week). Orders with no list are
--     not counted.
--   * Elements of an order: Σ quantity of the positions that have a
--     quantity and at least one field, as /ugeplan counts them
--     (orderFromDocument in apps/web/lib/weekplan/portal.ts).
--   * Finished: core.orders.elements_assembled on a started order (one with
--     scans), all of them on a packed one. Remaining = elements - finished.
--   * Overdue: an order due before the first week that is started and not
--     packed, with elements remaining, is carried into the first week and
--     flagged overdue; that is work still to do now. An order due before the
--     first week that was never scanned is left out: most of those were made
--     before scanning began, or outside it, and would swamp the first week.
--     overdue is also true for an unfinished order in the window whose
--     delivery week is before p_today's week (when p_from lies in the past).
--
-- Capacity: elements finished per shift hour over the 8 full weeks before
-- p_today's week, × the week's shift time. "Finished" is the final assembly
-- step as the read model defines it (docs/read-model.md, core.elements): the
-- element's last assembly Out, or its packing Out when it reached packing
-- without an assembly scan. It is counted per element from core.elements and
-- core.station_intervals, not by summing core.station_day_facts over the
-- assembly stations: an element passes several of them (Station 20, then 40),
-- so that sum counts it two or three times. The element's day is the
-- local_day of that pass. The window starts no earlier than the first day
-- core.station_day_facts has an assembly station (scanning go-live), so weeks
-- before scanning do not dilute the rate. Shift time is config.calendar_shifts
-- per ISO weekday, 0 on a day in config.calendar_closed_days.
-- elements_per_shift_hour and capacity_elements are null when nothing could
-- be measured (no shift time or no scan data in the window).
create function rpt.capacity_weeks(p_from date, p_weeks integer, p_today date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  first_monday date;
  end_monday   date;
  this_monday  date;
  go_live      date;
  rate_from    date;
  rate_to      date;
  rate_elements integer;
  rate_seconds  bigint;
  rate         numeric;
  result       jsonb;
begin
  if not app.has_role('admin', 'ledelse', 'planner', 'viewer') then
    raise exception 'The capacity view needs a portal role'
      using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_today is null or p_weeks is null or p_weeks < 1 or p_weeks > 26 then
    raise exception 'Unknown period'
      using errcode = 'invalid_parameter_value';
  end if;

  first_monday := p_from - (extract(isodow from p_from)::integer - 1);
  end_monday := first_monday + 7 * p_weeks;
  this_monday := p_today - (extract(isodow from p_today)::integer - 1);

  -- The rate window: the 8 full weeks before this week, from go-live on.
  select min(f.local_day) into go_live
    from core.station_day_facts f
   where f.station_kind = 'assembly';
  rate_to := this_monday - 1;
  rate_from := greatest(this_monday - 56, coalesce(go_live, this_monday - 56));

  if go_live is not null and rate_from <= rate_to then
    select coalesce(sum(case when cd.day is not null then 0 else (
             select sum(extract(epoch from (s.end_time - s.start_time)))
               from config.calendar_shifts s
              where s.weekday = extract(isodow from d.day)
           ) end), 0)::bigint
      into rate_seconds
      from (select rate_from + i as day from generate_series(0, rate_to - rate_from) as i) d
      left join config.calendar_closed_days cd on cd.day = d.day;

    -- The pre-filter on the instant has a day of slack either side, so it
    -- holds in any session time zone; the day itself is the pass's local_day.
    select count(*)::integer into rate_elements
      from core.elements e
      cross join lateral (
        select i.local_day
          from core.station_intervals i
         where i.barcode = e.barcode
           and i.status = 'done'
           and i.end_at = coalesce(e.assembled_at, e.packed_at)
         limit 1
      ) fin
     where coalesce(e.assembled_at, e.packed_at) >= rate_from - 1
       and coalesce(e.assembled_at, e.packed_at) < rate_to + 2
       and fin.local_day between rate_from and rate_to;

    if rate_seconds > 0 then
      rate := rate_elements::numeric / (rate_seconds / 3600.0);
    end if;
  end if;

  with listed as (
    select n.order_no,
           o.order_no is not null as started,
           o.status,
           o.elements_assembled,
           coalesce(nullif(btrim(o.customer), ''),
                    case
                      when jsonb_typeof(n.header -> 'customer') = 'array' then (
                        select btrim(l.value #>> '{}')
                          from jsonb_array_elements(n.header -> 'customer') with ordinality as l
                         where jsonb_typeof(l.value) = 'string' and btrim(l.value #>> '{}') <> ''
                         order by l.ordinality
                         limit 1)
                      when jsonb_typeof(n.header -> 'customer') = 'string'
                        then nullif(btrim(n.header ->> 'customer'), '')
                    end) as name,
           case
             when o.delivery_week is not null and o.delivery_year between 2000 and 2100
               then to_date(o.delivery_year::text || '-' || lpad(o.delivery_week::text, 2, '0'), 'IYYY-IW')
             when (n.header ->> 'deliveryWeek') ~ '^\s*\d{1,2}\s*$'
                  and btrim(n.header ->> 'deliveryWeek')::integer between 1 and 53
               then (
                 -- "Lev. uge" has no year: the list is of the year whose week
                 -- starts in the 2 weeks before to 30 weeks after its date.
                 select c.m
                   from (select y, to_date(y::text || '-' || lpad(btrim(n.header ->> 'deliveryWeek'), 2, '0'), 'IYYY-IW') as m
                           from generate_series(
                                  extract(isoyear from n.ref_date)::integer - 1,
                                  extract(isoyear from n.ref_date)::integer + 1
                                ) as y) c
                  where extract(isoyear from c.m)::integer = c.y
                    and n.ref_date between c.m - 210 and c.m + 14
                  order by c.m
                  limit 1
               )
           end as due_monday,
           coalesce((
             select sum(greatest(0, round(case when jsonb_typeof(p.value -> 'quantity') = 'number'
                                               then (p.value ->> 'quantity')::numeric else 0 end)))::integer
               from jsonb_array_elements(
                      case when jsonb_typeof(n.positions) = 'array' then n.positions else '[]'::jsonb end
                    ) p
              where jsonb_typeof(p.value -> 'fields') = 'array'
                and jsonb_array_length(p.value -> 'fields') > 0
           ), 0) as elements
      from rpt.order_positions() n
      left join core.orders o on o.order_no = n.order_no
  ),
  counted as (
    select l.*,
           case when l.status = 'packed' then l.elements
                when l.started then least(l.elements, greatest(l.elements_assembled, 0))
                else 0 end as finished
      from listed l
     where l.due_monday is not null and l.due_monday < end_monday
  ),
  placed as (
    select greatest(c.due_monday, first_monday) as week_start,
           c.order_no, c.name, c.due_monday, c.elements, c.finished,
           c.elements - c.finished as remaining,
           c.started,
           c.due_monday < this_monday and c.elements > c.finished as overdue
      from counted c
     where c.due_monday >= first_monday
        or (c.started and c.status = 'in_progress' and c.elements > c.finished)
  ),
  weeks as (
    select first_monday + 7 * w as week_start
      from generate_series(0, p_weeks - 1) as w
  ),
  week_shift as (
    select wk.week_start,
           coalesce(sum(case when cd.day is not null then 0 else (
             select sum(extract(epoch from (s.end_time - s.start_time)))
               from config.calendar_shifts s
              where s.weekday = extract(isodow from wk.week_start + i)
           ) end), 0)::integer as shift_seconds
      from weeks wk
      cross join generate_series(0, 6) as i
      left join config.calendar_closed_days cd on cd.day = wk.week_start + i
     group by wk.week_start
  )
  select jsonb_build_object(
    'from', first_monday,
    'weeks', (
      select jsonb_agg(jsonb_build_object(
               'week_start', ws.week_start,
               'iso_week', extract(week from ws.week_start)::integer,
               'shift_seconds', ws.shift_seconds,
               'capacity_elements', case when rate is null then null
                                         else round(rate * ws.shift_seconds / 3600.0, 1) end,
               'load_elements', coalesce((select sum(p.remaining) from placed p where p.week_start = ws.week_start), 0)::integer,
               'orders', (select count(*) from placed p where p.week_start = ws.week_start)::integer
             ) order by ws.week_start)
        from week_shift ws
    ),
    'orders', coalesce((
      select jsonb_agg(jsonb_build_object(
               'week_start', p.week_start,
               'order_no', p.order_no::text,
               'name', p.name,
               'delivery_date', p.due_monday,
               'elements', p.elements,
               'finished_elements', p.finished,
               'remaining_elements', p.remaining,
               'started', p.started,
               'overdue', p.overdue
             ) order by p.week_start, p.overdue desc, p.due_monday, p.order_no)
        from placed p
    ), '[]'::jsonb),
    'elements_per_shift_hour', round(rate, 3),
    'rate_from', rate_from,
    'rate_to', rate_to,
    'rate_elements', rate_elements,
    'rate_shift_seconds', rate_seconds
  )
  into result;

  return result;
end
$$;

revoke all on function rpt.capacity_weeks(date, integer, date) from public, anon;
grant execute on function rpt.capacity_weeks(date, integer, date) to authenticated;
