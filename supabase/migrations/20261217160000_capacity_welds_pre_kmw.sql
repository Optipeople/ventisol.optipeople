-- /kapacitet, follow-up to 20261217150000_capacity_welds.sql (review 17 Dec
-- 2026). rpt.capacity_welds is replaced; everything not named here is as its
-- header there says. rpt.position_welds and rpt.capacity_weeks are untouched.
--
--   * Welded before KMW data: KMW sends frames from 1 Dec 2026 (data_from,
--     the first frame). An order with a delivery week before the week of
--     data_from and not one frame in raw.kmw_frames was welded before the
--     data began: all its elements are finished (finished_source 'pre_kmw'),
--     remaining_welds is 0, and so it is no load and is not carried into the
--     first week as overdue. Before, its unscanned elements counted as welds
--     to make (week 51 of 2026: 454 of 538 welds, 33 orders due 19 Oct to
--     30 Nov). A packed order stays 'packed'. Without any KMW data the rule
--     does not apply. The week of data_from is the Europe/Copenhagen week:
--     the one time zone inside the function.
--   * Parts: only frames with function 100/101/801 (karm) or 200/201/802
--     (ramme) count as welded parts of an element, so a new function code
--     cannot make an element fully welded. All frames with an order on
--     17 Dec 2026 have one of the six. The welds made per production week
--     still count every welded frame.
--   * produced[].partial: true for the production week KMW data starts in,
--     when it starts after the week's Monday (week 49 of 2026: from Tuesday).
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
  v_data_day     date;
  v_data_monday  date;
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
  -- The one time zone in here: the factory's day KMW data starts on.
  v_data_day := (v_data_from at time zone 'Europe/Copenhagen')::date;
  v_data_monday := v_data_day - (extract(isodow from v_data_day)::integer - 1);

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
       -- Only the karm and the ramme are parts; another function code is not a weld of the element.
       and f.function in ('100', '101', '801', '200', '201', '802')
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
           least(coalesce(ow.elements, 0), greatest(coalesce(o.elements_assembled, 0), 0)) as scanned_elements,
           exists (select 1 from raw.kmw_frames kf where kf.order_no = n.order_no) as has_frames
      from src n
      left join order_welds ow on ow.order_no = n.order_no
      left join core.orders o on o.order_no = n.order_no
     where o.status is distinct from 'cancelled'
  ),
  finished as (
    select l.*,
           case when l.status = 'packed' then l.elements
                -- Due before the week KMW data starts in and not one frame: welded before the data.
                when not l.has_frames and l.due_monday < v_data_monday then l.elements
                else greatest(l.welded_elements, l.scanned_elements) end as finished,
           case when l.elements = 0 then null
                when l.status = 'packed' then 'packed'
                when not l.has_frames and l.due_monday < v_data_monday then 'pre_kmw'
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
           -- The data starts after the week's Monday: the week is not whole.
           v_data_from is not null and v_data_from < pw.to_at and v_data_day > pw.week_start as partial,
           count(f.frame_key)::integer as welds,
           count(distinct f.element_barcode)::integer as elements
      from produced_weeks pw
      left join raw.kmw_frames f
        on f.welded
       and coalesce(f.weld_start, f.weld_end, f.left_welder) >= pw.from_at
       and coalesce(f.weld_start, f.weld_end, f.left_welder) < pw.to_at
     group by pw.week_start, pw.from_at, pw.to_at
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
               'elements', case when pr.has_data then pr.elements end,
               'partial', pr.partial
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
