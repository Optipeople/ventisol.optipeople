-- /kapacitet in welds (docs/plan-capacity-view.md, "Decided 17 Dec 2026").
--
-- The bottleneck is KMW Weld: at most 120 welds per working day, planned at
-- 90. A weld is one welded frame, not an element: an element is its outer
-- frame (karm) plus one sash (ramme) per opening field, each welded on its
-- own. rpt.capacity_weeks (20261217120000) set the 120 against list elements
-- and called an element finished only when it was scanned at assembly, which
-- many never are. rpt.capacity_welds counts load and capacity in welds and
-- reads what KMW has welded (raw.kmw_frames).
--
-- rpt.capacity_weeks stays as it is: the station app's widgets read it
-- (apps/web/lib/station/week-progress.ts, behind.ts).

-- Seed: the welds per working day the week is planned at. Kept apart from the
-- Ugeplan batch rule (config.batch_rule_versions), as weld_capacity_per_day is.
insert into config.settings (key, value) values
  ('weld_planned_per_day', '90')
on conflict (key) do nothing;

-- The welds one element of a production list position needs.
--
-- From the position's cutting list ("cutting", the profiles to cut): 1 for
-- the outer frame when it has "Karm" rows, plus 1 per field with "Ramme"
-- rows. Checked against raw.kmw_frames on 17 Dec 2026: of 515 welded
-- elements none had more welded parts than this gives, and all with fewer
-- were still being welded (KMW functions 100/101/801 are the karm, scan id
-- ending 02; 200/201/802 the ramme of field n, scan id ending n2).
--
-- estimated: the position has no karm or ramme rows (6 of 1291 positions, old
-- lists). Then 1 for the frame plus 1 per field whose opening is not "Fast
-- karm" (a fixed field has no sash).
create or replace function rpt.position_welds(p_position jsonb)
returns table (welds integer, estimated boolean)
language sql
immutable
set search_path = ''
as $$
  select case when cut.n > 0 then cut.n else 1 + fld.n end,
         cut.n = 0
    from (select (coalesce(bool_or(c.value ->> 'section' = 'Karm'), false))::integer
                 + (count(distinct coalesce(c.value ->> 'field', ''))
                      filter (where c.value ->> 'section' = 'Ramme'))::integer as n
            from jsonb_array_elements(
                   case when jsonb_typeof(p_position -> 'cutting') = 'array'
                        then p_position -> 'cutting' else '[]'::jsonb end
                 ) c
           where jsonb_typeof(c.value) = 'object') cut
   cross join (select count(*)::integer as n
                 from jsonb_array_elements(
                        case when jsonb_typeof(p_position -> 'fields') = 'array'
                             then p_position -> 'fields' else '[]'::jsonb end
                      ) f
                where jsonb_typeof(f.value) = 'object'
                  and f.value ->> 'opening' is not null
                  and f.value ->> 'opening' !~* '^\s*fast\s+karm') fld;
$$;

revoke all on function rpt.position_welds(jsonb) from public, anon, authenticated;

-- rpt.capacity_welds: the /kapacitet page. Per delivery week, the welds
-- still to make against what KMW Weld can make, and per production week what
-- it did make.
--
-- SECURITY DEFINER as rpt.capacity_weeks: the load comes from the 3E
-- production lists (raw.order_documents) and the welds from raw.kmw_frames,
-- both service only. It returns only counts, the customer and the delivery
-- week per order, to the four portal roles. search_path is pinned and it
-- takes no identifier from the caller. No clock and no time zone inside:
-- p_today and the instants of the production weeks come in.
--
-- Load, per week from the Monday of p_from, for p_weeks weeks:
--   * Orders, their delivery week and their elements: as rpt.capacity_weeks
--     (rpt.order_positions(), positions with a quantity and a field).
--     Cancelled orders (core.orders.status 'cancelled') are left out.
--   * welds of an order: Σ quantity × rpt.position_welds over its positions.
--     welds_estimated: a position had to be estimated.
--   * Welded: a part (karm or ramme, one KMW scan id) is welded when a frame
--     of it has welded = true. Frames go to their position by the element
--     barcode (0 + order 5 digits, position 2, sub-position 2, piece 2; no
--     sub-position is 01). welded_welds is capped per position at what it
--     needs. An element is welded when all its parts are (welded_elements).
--   * finished_elements: all of them on a packed order, else the greatest of
--     welded_elements and core.orders.elements_assembled (capped at the
--     elements), so an order from before KMW sent data (1 Dec 2026) never
--     shows fewer than its scans. finished_source says which: 'packed',
--     'weld', 'scan'; null when none.
--   * remaining_welds: 0 on a packed order; welds - welded_welds; when the
--     scans give more finished elements than KMW does, that is scaled by the
--     elements still unfinished over the elements KMW has not welded (rounded
--     up), as which elements the scans were is not known per position.
--   * Overdue: as rpt.capacity_weeks, on remaining_welds: an order due before
--     the first week that is started (in core.orders, by a scan or a machine
--     event), in progress and has welds remaining is carried into the first
--     week. One never started is left out.
--
-- Capacity: config.settings weld_capacity_per_day (max_welds) and
-- weld_planned_per_day (planned_welds), each × the week's working days (shift
-- time in config.calendar_shifts, not in config.calendar_closed_days). Null
-- when the setting is missing.
--
-- Produced: p_produced_bounds holds the instants the production weeks start
-- at, oldest first, and the end of the last: n + 1 instants for the n weeks
-- up to and including p_today's week (Monday 00:00 Europe/Copenhagen, from
-- the caller). Per week: welds = frames with welded = true whose weld start
-- (else weld end, else when it left the welder) lies in the week, whatever
-- the order; elements = their distinct element barcodes. Both null for a week
-- that ended before the first frame in raw.kmw_frames (data_from): no data,
-- not zero.
create or replace function rpt.capacity_welds(
  p_from date,
  p_weeks integer,
  p_today date,
  p_produced_bounds timestamptz[] default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_first_monday date;
  v_end_monday   date;
  v_this_monday  date;
  v_max_per_day  numeric;
  v_plan_per_day numeric;
  v_prod_weeks   integer;
  v_data_from    timestamptz;
  result         jsonb;
begin
  if not app.has_role('admin', 'ledelse', 'planner', 'viewer') then
    raise exception 'The capacity view needs a portal role'
      using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_today is null or p_weeks is null or p_weeks < 1 or p_weeks > 26 then
    raise exception 'Unknown period'
      using errcode = 'invalid_parameter_value';
  end if;
  v_prod_weeks := coalesce(array_length(p_produced_bounds, 1), 1) - 1;
  if v_prod_weeks > 26 or array_position(p_produced_bounds, null) is not null then
    raise exception 'Unknown production weeks'
      using errcode = 'invalid_parameter_value';
  end if;

  v_first_monday := p_from - (extract(isodow from p_from)::integer - 1);
  v_end_monday := v_first_monday + 7 * p_weeks;
  v_this_monday := p_today - (extract(isodow from p_today)::integer - 1);

  select (s.value #>> '{}')::numeric into v_max_per_day
    from config.settings s
   where s.key = 'weld_capacity_per_day';
  select (s.value #>> '{}')::numeric into v_plan_per_day
    from config.settings s
   where s.key = 'weld_planned_per_day';
  select min(coalesce(f.weld_start, f.weld_end, f.left_welder)) into v_data_from
    from raw.kmw_frames f;

  with src as materialized (
    select n.order_no, n.ref_date, n.header, n.positions
      from rpt.order_positions() n
  ),
  -- One row per position that is an element (a quantity and a field).
  pos as (
    select s.order_no,
           case when (p.value ->> 'number') ~ '^\d{1,4}$' then (p.value ->> 'number')::integer end as pos_no,
           case when (p.value ->> 'subNumber') ~ '^\d{1,4}$' then (p.value ->> 'subNumber')::integer else 1 end as sub_no,
           greatest(0, round(case when jsonb_typeof(p.value -> 'quantity') = 'number'
                                  then (p.value ->> 'quantity')::numeric else 0 end))::integer as qty,
           w.welds,
           w.estimated
      from src s
     cross join lateral jsonb_array_elements(
             case when jsonb_typeof(s.positions) = 'array' then s.positions else '[]'::jsonb end
           ) p
     cross join lateral rpt.position_welds(p.value) w
     where jsonb_typeof(p.value -> 'fields') = 'array'
       and jsonb_array_length(p.value -> 'fields') > 0
  ),
  positions as (
    select ps.order_no, ps.pos_no, ps.sub_no,
           sum(ps.qty)::integer as qty,
           max(ps.welds) as welds,
           bool_or(ps.estimated) as estimated
      from pos ps
     group by ps.order_no, ps.pos_no, ps.sub_no
  ),
  -- The welded parts per element, from KMW.
  welded as (
    select f.order_no,
           substr(f.element_barcode, 7, 2)::integer as pos_no,
           substr(f.element_barcode, 9, 2)::integer as sub_no,
           f.element_barcode,
           count(distinct f.scan_id)::integer as parts
      from raw.kmw_frames f
     where f.welded
       and f.order_no is not null
       and f.scan_id is not null
       and f.element_barcode ~ '^\d{12}$'
     group by f.order_no, f.element_barcode
  ),
  position_done as (
    select ps.order_no, ps.qty, ps.welds, ps.estimated,
           -- least() skips a null: an unmatched position must not count as welded.
           least(ps.qty * ps.welds,
                 coalesce(sum(least(wd.parts, ps.welds)) filter (where wd.parts is not null), 0))::integer as welded_welds,
           least(ps.qty, count(*) filter (where wd.parts >= ps.welds))::integer as welded_elements
      from positions ps
      left join welded wd
        on wd.order_no = ps.order_no and wd.pos_no = ps.pos_no and wd.sub_no = ps.sub_no
     group by ps.order_no, ps.pos_no, ps.sub_no, ps.qty, ps.welds, ps.estimated
  ),
  order_welds as (
    select d.order_no,
           sum(d.qty)::integer as elements,
           sum(d.qty * d.welds)::integer as welds,
           sum(d.welded_welds)::integer as welded_welds,
           sum(d.welded_elements)::integer as welded_elements,
           coalesce(bool_or(d.estimated and d.qty > 0), false) as welds_estimated
      from position_done d
     group by d.order_no
  ),
  listed as (
    select n.order_no,
           o.order_no is not null as started,
           o.status,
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
           coalesce(ow.elements, 0) as elements,
           coalesce(ow.welds, 0) as welds,
           coalesce(ow.welded_welds, 0) as welded_welds,
           coalesce(ow.welded_elements, 0) as welded_elements,
           coalesce(ow.welds_estimated, false) as welds_estimated,
           least(coalesce(ow.elements, 0), greatest(coalesce(o.elements_assembled, 0), 0)) as scanned_elements
      from src n
      left join order_welds ow on ow.order_no = n.order_no
      left join core.orders o on o.order_no = n.order_no
     where o.status is distinct from 'cancelled'
  ),
  finished as (
    select l.*,
           case when l.status = 'packed' then l.elements
                else greatest(l.welded_elements, l.scanned_elements) end as finished,
           case when l.elements = 0 then null
                when l.status = 'packed' then 'packed'
                when l.welded_elements > 0 and l.welded_elements >= l.scanned_elements then 'weld'
                when l.scanned_elements > 0 then 'scan'
           end as finished_source
      from listed l
     where l.due_monday is not null and l.due_monday < v_end_monday
  ),
  counted as (
    select f.*,
           case when f.status = 'packed' or f.finished >= f.elements then 0
                when f.finished > f.welded_elements
                  then ceil((f.welds - f.welded_welds)::numeric * (f.elements - f.finished)
                            / (f.elements - f.welded_elements))::integer
                else f.welds - f.welded_welds end as remaining_welds
      from finished f
  ),
  placed as (
    select greatest(c.due_monday, v_first_monday) as week_start,
           c.order_no, c.name, c.due_monday, c.elements, c.finished, c.finished_source,
           c.elements - c.finished as remaining,
           c.welds, c.welded_welds, c.welded_elements, c.remaining_welds, c.welds_estimated,
           c.started,
           c.due_monday < v_this_monday and c.remaining_welds > 0 as overdue
      from counted c
     where c.due_monday >= v_first_monday
        or (c.started and c.status = 'in_progress' and c.remaining_welds > 0)
  ),
  weeks as (
    select v_first_monday + 7 * w as week_start
      from generate_series(0, p_weeks - 1) as w
  ),
  produced_weeks as (
    select v_this_monday - 7 * (v_prod_weeks - i) as week_start,
           p_produced_bounds[i] as from_at,
           p_produced_bounds[i + 1] as to_at
      from generate_series(1, v_prod_weeks) as i
  ),
  week_days as (
    select wk.week_start,
           case when cd.day is not null then 0 else coalesce((
             select sum(extract(epoch from (s.end_time - s.start_time)))
               from config.calendar_shifts s
              where s.weekday = extract(isodow from wk.week_start + i)
           ), 0) end as seconds
      from (select week_start from weeks union select week_start from produced_weeks) wk
      cross join generate_series(0, 6) as i
      left join config.calendar_closed_days cd on cd.day = wk.week_start + i
  ),
  week_shift as (
    select d.week_start,
           sum(d.seconds)::integer as shift_seconds,
           count(*) filter (where d.seconds > 0)::integer as working_days
      from week_days d
     group by d.week_start
  ),
  produced as (
    select pw.week_start,
           v_data_from is not null and v_data_from < pw.to_at as has_data,
           count(f.frame_key)::integer as welds,
           count(distinct f.element_barcode)::integer as elements
      from produced_weeks pw
      left join raw.kmw_frames f
        on f.welded
       and coalesce(f.weld_start, f.weld_end, f.left_welder) >= pw.from_at
       and coalesce(f.weld_start, f.weld_end, f.left_welder) < pw.to_at
     group by pw.week_start, pw.to_at
  )
  select jsonb_build_object(
    'from', v_first_monday,
    'weeks', (
      select jsonb_agg(jsonb_build_object(
               'week_start', ws.week_start,
               'iso_week', extract(week from ws.week_start)::integer,
               'shift_seconds', ws.shift_seconds,
               'working_days', ws.working_days,
               'max_welds', v_max_per_day * ws.working_days,
               'planned_welds', v_plan_per_day * ws.working_days,
               'load_welds', coalesce((select sum(p.remaining_welds) from placed p where p.week_start = ws.week_start), 0)::integer,
               'load_elements', coalesce((select sum(p.remaining) from placed p where p.week_start = ws.week_start), 0)::integer,
               'orders', (select count(*) from placed p where p.week_start = ws.week_start)::integer
             ) order by ws.week_start)
        from week_shift ws
        join weeks w on w.week_start = ws.week_start
    ),
    'orders', coalesce((
      select jsonb_agg(jsonb_build_object(
               'week_start', p.week_start,
               'order_no', p.order_no::text,
               'name', p.name,
               'delivery_date', p.due_monday,
               'elements', p.elements,
               'finished_elements', p.finished,
               'finished_source', p.finished_source,
               'remaining_elements', p.remaining,
               'welds', p.welds,
               'welded_welds', p.welded_welds,
               'welded_elements', p.welded_elements,
               'remaining_welds', p.remaining_welds,
               'welds_estimated', p.welds_estimated,
               'started', p.started,
               'overdue', p.overdue
             ) order by p.week_start, p.overdue desc, p.due_monday, p.order_no)
        from placed p
    ), '[]'::jsonb),
    'produced', coalesce((
      select jsonb_agg(jsonb_build_object(
               'week_start', ws.week_start,
               'iso_week', extract(week from ws.week_start)::integer,
               'working_days', ws.working_days,
               'max_welds', v_max_per_day * ws.working_days,
               'planned_welds', v_plan_per_day * ws.working_days,
               'welds', case when pr.has_data then pr.welds end,
               'elements', case when pr.has_data then pr.elements end
             ) order by ws.week_start)
        from produced pr
        join week_shift ws on ws.week_start = pr.week_start
    ), '[]'::jsonb),
    'max_welds_per_day', v_max_per_day,
    'planned_welds_per_day', v_plan_per_day,
    'data_from', v_data_from
  )
  into result;

  return result;
end
$$;

revoke all on function rpt.capacity_welds(date, integer, date, timestamptz[]) from public, anon;
grant execute on function rpt.capacity_welds(date, integer, date, timestamptz[]) to authenticated;
