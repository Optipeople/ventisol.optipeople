# Plan: capacity against order load

Status: scope set by Morten on 14 Dec 2026. Nothing built yet.

## Decided

- Whole factory, per week. No split per station or machine.
- Count in elements, not hours. Load is the number of elements on orders due that week, minus elements already finished on started orders.
- Capacity in elements, fixed (production manager, 17 Dec 2026): the bottleneck is KMW Weld, at most 120 elements (welds) per working day. Weekly capacity = `config.settings` `weld_capacity_per_day` (default 120, under Indstillinger) × the week's working days (shift time in `config.calendar_shifts`, not in `config.calendar_closed_days`). Replaces the measured rate (migration `20261217120000_weld_capacity.sql`). Shown as a line.
- Because elements are not a cost figure, everyone who can see `/ugeplan` order lists can see the page. No calculated times are used.

The sections below are the original draft. Where they say hours or calculated times, the decisions above win.

## The ask

Ventisol asked for a visual view that compares capacity with order load. Source: the Read AI summary of the meeting on 11 Dec 2026. OptiCore has no usable record of it (the Teams transcript was garbled), so who asked and what exactly they want is unconfirmed.

## What exists

- `rpt.capacity_plan(week_start)` (`supabase/migrations/20261116130000_rpt.sql`) returns shift seconds per day and open orders due. `planned_load_seconds` is hard-coded to null. It is wired to `getCapacityPlan` in `apps/web/lib/reports/lists.ts` (always `available: false`), the chat tool `capacity_plan` and an xlsx column. There is no page.
- Capacity side: one factory calendar (`config.calendar_shifts`, `config.calendar_closed_days`), stations in `config.stations`, measured `available_seconds` and busy time per station per day in `core.station_day_facts`.
- Load side: `/ugeplan` already computes hours per order as quantity × `config.calculated_times` per element type (`apps/web/lib/weekplan/portal.ts`), from the parsed 3E production list PDFs. That includes orders with a list but no scans yet (`rpt.week_plan_documents`).
- Charts: `@optipeople/ui/reports` (`SeriesChart`, `TelemetryChart`). The Buffer page draws capacity as a flat line on a `TelemetryChart`; the same idea fits here.

## Proposed v1

A page `/kapacitet` with a week picker, showing for the next 4 to 6 weeks:

- Bars: order load in hours per week (orders by delivery week, Σ quantity × calculated time, minus work already done on started orders).
- Line: capacity in hours per week (shift hours from the calendar, minus closed days, × number of assembly stations).
- A table below: the orders behind each week's bar, with hours and at-risk flag.

Built as: fill `planned_load_seconds` in `rpt.capacity_plan` (or a new `rpt.capacity_weeks`), flip `getCapacityPlan` to available, add the page. Reuses the production lists we already parse, so no new 3E integration.

Rough parts, which can be built side by side once scope is set:

- Data: the SQL report function and its migration, `lib/reports` wrapper and types.
- Page: `/kapacitet` route, chart and table, nav entry.

## Known limits of v1

- Load is placed in the delivery week, since there are no planned production dates. Work for week 12 may really be done in week 11.
- Only orders whose production list PDF has reached the portal count. Orders that exist only in 3E are missing.
- Capacity is factory-wide. There are no per-station shifts, no staffing counts and no efficiency factor.
- `calculated_times` may have gaps per station and element type, and are a cost figure that viewers cannot see. Hours on the page would need the same capability as `/ugeplan`.
- Machines (Schirmer, KMW) have no time per element type, so v1 is assembly load only.

## Questions for Morten

1. Who at Ventisol asked, and is the 3E production list the right source of order load?
2. Per week for the whole factory (v1 above), or per station / per machine?
3. Hours, or elements (pieces)? Elements avoid the calculated-time gaps.
4. Capacity: shift hours × stations, or should staffing (people per day) come in?
5. Who may see it: everyone, or only those who see `/ugeplan` hours?
6. Is a deadline or a demo date attached?
