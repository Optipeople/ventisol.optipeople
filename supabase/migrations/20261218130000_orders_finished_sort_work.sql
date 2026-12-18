-- Afsluttede: the list can be sorted on work (Arbejde, the production time of
-- the order: lead time minus waiting), as it can on lead and wait.
-- Same parameters and columns as before, so the function is replaced in place
-- and its grants stand.
--   p_sort    order, customer, elements, start, packed, lead, wait, work, status.
--             Anything else sorts by packed. The column is chosen from this
--             fixed list, never taken from the input.
--   p_working sort lead, wait and work on the working-time column.
create or replace function rpt.orders_finished(
  p_search  text default null,
  p_from    date default null,
  p_to      date default null,
  p_status  text default null,
  p_sort    text default 'packed',
  p_dir     text default 'desc',
  p_limit   integer default 50,
  p_offset  integer default 0,
  p_working boolean default true,
  p_delivery_year integer default null,
  p_delivery_week integer default null
)
returns table (
  order_no               integer,
  customer               text,
  case_name              text,
  delivery_year          integer,
  delivery_week          integer,
  due_at                 timestamptz,
  elements_expected      integer,
  elements_seen          integer,
  elements_packed        integer,
  start_at               timestamptz,
  packed_at              timestamptz,
  packed_local_day       date,
  lead_seconds           integer,
  lead_working_seconds   integer,
  work_seconds           integer,
  work_working_seconds   integer,
  wait_seconds           integer,
  wait_working_seconds   integer,
  touch_seconds          integer,
  rework_count           integer,
  missing_scan_out_count integer,
  on_time                boolean,
  packed_source          text,
  expected_source        text,
  total_count            bigint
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
    when 'start' then 'o.start_at'
    when 'lead' then case when p_working then 'o.lead_working_seconds' else 'o.lead_seconds' end
    when 'wait' then case when p_working then 'o.wait_working_seconds' else 'o.wait_seconds' end
    when 'work' then case when p_working then 'o.work_working_seconds' else 'o.work_seconds' end
    when 'status' then 'o.on_time'
    else 'o.packed_at'
  end;

  return query execute format($q$
    select o.order_no, o.customer, o.case_name, o.delivery_year, o.delivery_week, o.due_at,
           o.elements_expected, o.elements_seen, o.elements_packed, o.start_at, o.packed_at,
           o.packed_local_day, o.lead_seconds, o.lead_working_seconds, o.work_seconds,
           o.work_working_seconds, o.wait_seconds, o.wait_working_seconds, o.touch_seconds,
           o.rework_count, o.missing_scan_out_count, o.on_time, o.packed_source, o.expected_source,
           count(*) over ()
    from core.orders o
    where o.status = 'packed'
      and ($1::date is null or o.packed_local_day >= $1)
      and ($2::date is null or o.packed_local_day <= $2)
      and ($3::text is null
           or ($3 = 'on_time' and o.on_time)
           or ($3 = 'late' and not o.on_time)
           or ($3 = 'unknown' and o.on_time is null))
      and ($4::text is null
           or o.customer ilike '%%' || $4 || '%%'
           or o.case_name ilike '%%' || $4 || '%%'
           or ($5::text is not null and (o.order_no::text) like $5 || '%%'))
      and ($8::integer is null or o.delivery_year = $8)
      and ($9::integer is null or o.delivery_week = $9)
    order by %s %s nulls last, o.order_no desc
    limit $6 offset $7
  $q$, v_order, v_dir)
  using p_from, p_to, p_status, v_pattern, v_digits,
        greatest(1, least(coalesce(p_limit, 50), 1000)), greatest(0, coalesce(p_offset, 0)),
        p_delivery_year, p_delivery_week;
end
$$;

