# Plan: capacity against order load

Status: built. Scope set by Morten on 14 Dec 2026, changed to welds on 17 Dec 2026.

## Decided

Whole factory, per week, counted in welds on KMW Weld, the bottleneck (17 Dec 2026). Built in `supabase/migrations/20261217150000_capacity_welds.sql` (`rpt.capacity_welds`, changed in `20261217160000_capacity_welds_pre_kmw.sql`), `getCapacityWeeks` in `apps/web/lib/reports/lists.ts`, page `apps/web/app/(app)/kapacitet`. Everyone who can see `/ugeplan` order lists can see the page; no calculated times are used.

| Figure | What is counted |
|---|---|
| Weld | One welded frame: the karm (outer frame) or one ramme (sash). Not an element. |
| Welds per element | From the production list position's cutting list: 1 when it has `Karm` rows, plus 1 per field with `Ramme` rows. Checked against `raw.kmw_frames` (515 welded elements, none with more welded parts than this). |
| Estimated ("ca.") | A position without karm or ramme cutting rows (6 of 1291): 1 plus 1 per field whose opening is not "Fast karm". |
| Welded | A part (KMW scan id) with a frame where `welded` is true and the function is a karm's (100, 101, 801) or a ramme's (200, 201, 802). Matched to its position by the element barcode (order, position, sub-position, piece). An element is welded when all its parts are. |
| Finished elements | Packed order: all. Welded before KMW data (below): all. Else the greatest of welded on KMW and scanned through assembly (`core.orders.elements_assembled`). |
| Welded before KMW data | KMW sends frames from 1 Dec 2026. An order with delivery week before the week of the first frame (week 49) and not one frame in `raw.kmw_frames` is taken as welded before the data began: all elements finished, load 0, not overdue. Shown as "før KMW-data", not as welded. Orders due in week 49 itself are not covered. |
| Load of an order | Welds still to make: needed minus welded. 0 when packed or welded before KMW data. When the scans give more finished elements than KMW, scaled by unfinished elements over elements KMW has not welded, rounded up. |
| Load of a week | Σ load of the orders with delivery in the week. Started, unfinished orders due before the first week count in the first week (overdue). Cancelled orders are left out. Orders without a production list are not counted. |
| Max capacity | `config.settings` `weld_capacity_per_day` (120) × the week's working days. Load above it: "Over kapacitet". |
| Planned capacity | `config.settings` `weld_planned_per_day` (90) × the week's working days. Load above it: "Over planlagt" (warning). Not coupled to the Ugeplan batch rule. |
| Working day | Has shift time in `config.calendar_shifts` and is not in `config.calendar_closed_days`. |
| Produced per week | Frames with `welded` true by weld start (Europe/Copenhagen weeks), whatever the order, and their distinct elements, for the six weeks up to now. A week before the first KMW frame shows no data. The week the first frame is in is marked "data fra 1. dec." when it starts after Monday: not a whole week. |
| Chart axis | Fixed, from the settings only (`apps/web/lib/reports/weld-axis.ts`): 0 to the first round step at or above 1.5 × max capacity of a 5-day week (0 to 900 at 120; the planned rate if it is the greater). Same axis in both charts. A column above it is cut off with its value printed. |

Both settings are edited under Indstillinger; a save that leaves planned above max is refused. `rpt.capacity_weeks` (elements, `20261217120000_weld_capacity.sql`) is still what the station app's "Ugens produktion" and "Bagud" widgets read.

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
