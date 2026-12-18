-- Ugeplan: which positions are arched or sloped (bue/skrå). An order with such
-- elements has them on its BS list (lib/orderdoc/order-lists.ts), so a position
-- on the newest BS list is a bue/skrå position. rpt.merged_positions marks it
-- with "bs": true (a position in both files keeps the list's data and gets the
-- mark; a list position without a number is never marked), and
-- rpt.week_plan_documents passes the mark on. Bente Sørensen,
-- 18-12-2026: BKS counts them in Bue/Skrå/TAG and Kim in Spec., not in the
-- type columns. Everything else as 20261127100000_bs_positions.sql.

create or replace function rpt.merged_positions(p_list jsonb, p_bs jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  with l as (
    select e.value, e.ordinality
      from jsonb_array_elements(case when jsonb_typeof(p_list) = 'array' then p_list else '[]'::jsonb end)
           with ordinality as e
  ),
  b_all as (
    select e.value, e.ordinality
      from jsonb_array_elements(case when jsonb_typeof(p_bs) = 'array' then p_bs else '[]'::jsonb end)
           with ordinality as e
     where jsonb_typeof(e.value) = 'object'
  ),
  b as (
    select b_all.value, b_all.ordinality
      from b_all
     where not exists (
             select 1 from l
              where jsonb_typeof(l.value) = 'object'
                and coalesce(l.value ->> 'number', '') = coalesce(b_all.value ->> 'number', '')
                and coalesce(l.value ->> 'subNumber', '') = coalesce(b_all.value ->> 'subNumber', ''))
  )
  select coalesce(jsonb_agg(x.value order by x.source, x.ordinality), '[]'::jsonb)
    from (select 0 as source,
                 case when jsonb_typeof(l.value) = 'object'
                       and l.value ? 'number'
                       and exists (
                             select 1 from b_all
                              where coalesce(l.value ->> 'number', '') = coalesce(b_all.value ->> 'number', '')
                                and coalesce(l.value ->> 'subNumber', '') = coalesce(b_all.value ->> 'subNumber', ''))
                      then l.value || '{"bs": true}'::jsonb
                      else l.value end as value,
                 l.ordinality
            from l
          union all
          select 1, b.value || '{"bs": true}'::jsonb, b.ordinality from b) x;
$$;
revoke all on function rpt.merged_positions(jsonb, jsonb) from public, anon, authenticated;

create or replace function rpt.week_plan_documents(p_year integer, p_week integer)
returns table (
  order_no   integer,
  print_date date,
  header     jsonb,
  positions  jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  monday date;
begin
  if not app.has_role('admin', 'ledelse', 'planner', 'viewer') then
    raise exception 'The week plan needs a portal role'
      using errcode = 'insufficient_privilege';
  end if;
  if p_year is null or p_week is null or p_week < 1 or p_week > 53 or p_year < 2000 or p_year > 2100 then
    raise exception 'Unknown week'
      using errcode = 'invalid_parameter_value';
  end if;
  monday := to_date(p_year::text || '-' || lpad(p_week::text, 2, '0'), 'IYYY-IW');

  return query
    select n.order_no,
           n.print_date,
           n.header,
           coalesce((
             select jsonb_agg(jsonb_build_object(
                      'number', p.value -> 'number',
                      'subNumber', p.value -> 'subNumber',
                      'quantity', p.value -> 'quantity',
                      'system', p.value -> 'system',
                      'frameColour', p.value -> 'frameColour',
                      'sashColour', p.value -> 'sashColour',
                      'notes', p.value -> 'notes',
                      'bs', p.value -> 'bs',
                      'fields', (select coalesce(jsonb_agg(jsonb_build_object(
                                          'opening', f.value -> 'opening',
                                          'frameSize', f.value -> 'frameSize'
                                        ) order by f.ordinality), '[]'::jsonb)
                                   from jsonb_array_elements(
                                          case when jsonb_typeof(p.value -> 'fields') = 'array'
                                               then p.value -> 'fields' else '[]'::jsonb end
                                        ) with ordinality as f)
                    ) order by p.ordinality)
               from jsonb_array_elements(n.positions) with ordinality as p
           ), '[]'::jsonb)
      from rpt.order_positions() n
      left join core.orders o on o.order_no = n.order_no and o.delivery_week is not null
     where case
             when o.order_no is not null then o.delivery_year = p_year and o.delivery_week = p_week
             else (n.header ->> 'deliveryWeek') = p_week::text
                  and n.ref_date between monday - 210 and monday + 14
           end
     order by n.order_no;
end
$$;
revoke all on function rpt.week_plan_documents(integer, integer) from public, anon;
grant execute on function rpt.week_plan_documents(integer, integer) to authenticated;
