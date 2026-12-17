# Plan: Schirmer counts finished frames

Status: decided by Morten on 17 Dec 2026. Sender change approved, to be done later. Nothing built yet.

## Decided

- Schirmer (station 901) counts whole **frames finished** instead of sticks (`snit`), the same unit as KMW Svejser (902, `welded`, "Rammer svejst"). The two widgets compare 1:1.
- One KMW frame = one karm or one sash, welded separately (`raw.kmw_frames`, one row per `scan_id`; 13th digit of `scan_id` 0x = frame, 1x = sash, `context/KMW/KMW-OPC-UA-Findings.txt` §7).
- A frame counts on the day/hour its last planned stick is cut.
- Label: "Rammer skåret". "Dele skåret" stays as the secondary figure.

## 1. Rule

| Item | Rule |
|---|---|
| Barcode | 14 digits: `0` + order(5) + position(2) + subposition(2) + piece(2) + stick(2). `ElementBarcode` = first 12. |
| Frame key | First 13 digits = element barcode + tens digit of the stick: `0x` karm, `1x` sash 1, `2x` sash 2. Verify first: join `raw.kmw_frames.scan_id` to `raw.schirmer_parts.barcode` on 13 digits; every welded frame should match one group. |
| Planned sticks | From the Schirmer job XML (`Teiledaten`) only, union over all lots. Default: stick units digit 1-4 (frame sides). Units 5-9 (e.g. `05`, `09`) left out until answered (question 2). |
| Done | Distinct cut stick numbers of the frame ⊇ planned. Re-cuts (duplicate barcodes) ignored. |
| Time | First label time per barcode; done at the latest of those over the planned sticks. Bucket day/hour in Europe/Copenhagen. |
| Multi-day / multi-lot | Grouped by frame key, not lot or day. Counts once, on the completion day only. 90/888 elements span days, 17 span lots. |
| Re-cut after done | No effect (first cut per barcode is used). |
| Planned set grows later | A later lot adds sticks → union grows → done time is recomputed (moves later). Derive reads all rows of the frame, not just the day. |
| No job data | Rows without `Barcode` or `FrameSticks` → not counted as frames; counted in a `uden plan` figure. Still in "Dele skåret". |
| No frame data in lookback | Widget falls back to `snit` as today, so web can ship before the sender. |

## 2. Steps

| # | Step | Files |
|---|---|---|
| 1 | Sender: per part row add `FrameSticks` (text) = sorted planned stick numbers of the row's frame key over all loaded lots, e.g. `01,02,03,04`. Build an index frame key → sticks when lots load. Why a list, not a count: the server can apply the answers to the open questions (units 5-9, door threshold) without another sender deploy; still ≤ ~12 chars per row. Cut sticks ⊆ planned, since row barcodes come from the same catalog. | `apps/schirmer-gateway/sender/src/Catalog.cs` (~149-195 `ParseFile`, index next to `_lots`), `Generator.cs` (`EmitRow` ~216-250) |
| 2 | OptiCloud list `VentisolSchirmerParts`: add column `FrameSticks` (text). Morten does it with the Ventisol service account; not from a dev session. | sender README + HANDOVER column lists |
| 3 | Migration: `raw.schirmer_parts.frame_sticks text`; `rpt.schirmer_frames_cut(p_station_no, p_from, p_to)` returning `hour_start, counter = 'frames_cut', produced` (same shape as `rpt.machine_counters`) with the rule above; grant as `machine_counters`. | `supabase/migrations/<ts>_schirmer_frames_cut.sql` (pattern: `20261201120000_machine_reports.sql` ~118) |
| 4 | Sync the new column. | `apps/web/lib/sync/machines.ts` `SCHIRMER_PARTS` (~194-215), `apps/web/fixtures/machine-lists.json` |
| 5 | Labels: `frames_cut: "Rammer skåret"`; `mainCounterOf` picks `frames_cut` before `snit` when present. | `apps/web/lib/reports/machines.ts` (`COUNTER_LABELS` ~47), `apps/web/lib/derive/machine.ts` (`MAIN_COUNTERS` ~567) |
| 6 | Widget route: for Schirmer merge `rpt.schirmer_frames_cut` rows into the counter rows, so `hours`, `days` (5 workdays) and `producingDays` use frames. `snit` total returned as secondary. | `apps/web/lib/station/machine-efficiency.ts`, `apps/web/app/api/station/machine-efficiency` |
| 7 | Portal machine page: counter chart and day totals show "Rammer skåret" with "Dele skåret" beside it; `uden plan` count. | `apps/web/lib/reports/machines.ts` (`getMachineDay`), `apps/web/components/stations/machine-day.tsx` |
| 8 | Station app: no change expected (`counterLabel` comes from the portal, `MachineEfficiency.cs` ~108). Check the label fits the tile. | `apps/station/src/Ventisol.Station.Core/Cloud/MachineEfficiency.cs` |
| 9 | Tests: frame done across days/lots, re-cut, door 3-stick karm, units 5-9 excluded, missing `FrameSticks`, fallback to `snit`, hour/day buckets at DST. | `apps/web/lib/station/machine-efficiency.test.ts`, `lib/reports/machines.test.ts`, `lib/sync/machines.test.ts`, SQL test of the rpt function |
| 10 | History: old rows have no `FrameSticks`. Frames are valid from the sender deploy date; before that the widget shows `snit`. Resend not planned (sender has no rows-only resend mode; old job XML only reachable as logged-in user; collector `lots.json` has no barcodes). | docs: `docs/machine-data.md`, `docs/reports.md` |

`core.station_day_facts.elements_through` (`derive/machine.ts` ~704, distinct elements with any stick) is unchanged.

## 3. Deploy and rollback on the Schirmer PC

Rule: change only our sender (`OptipeopleSender`). Nothing else on the machine PC: no clocks, no machine software, no collector. Claude may not stop/start services; Morten does that in an administrator PowerShell.

| # | Deploy | Who |
|---|---|---|
| 1 | Web + migration live first (falls back to `snit`). | Claude |
| 2 | List column `FrameSticks` added in OptiCloud. | Morten |
| 3 | Copy sender source; build to `sender\bin\OptipeopleSender.new.exe` with the `csc.exe` line in `apps/schirmer-gateway/sender/README.md`. | Claude |
| 4 | Test: `--dry-run` only with the service stopped (mutex); check `sender\data\dryrun\preview-*.jsonl` rows carry `FrameSticks`. | Morten stops, Claude runs |
| 5 | Rename `OptipeopleSender.exe` → `OptipeopleSender.prev.exe`, `.new.exe` → `OptipeopleSender.exe`. | Claude |
| 6 | Start service; check log (no "List row not accepted"), `dead.jsonl` empty, new rows in `raw.schirmer_parts` with `frame_sticks`. | Morten starts, Claude checks |

| Rollback | |
|---|---|
| Sender | Morten stops service; rename `OptipeopleSender.prev.exe` back to `OptipeopleSender.exe`; start. Outbox/state untouched, nothing lost. |
| List column | Leave it (empty column is harmless). |
| Web | New rows stop carrying `frame_sticks` → widget falls back to `snit` by itself. Revert commit if needed. |

## 4. Open questions for the production manager

1. Door karm has 3 sticks on Schirmer (threshold cut elsewhere): still one frame when those 3 are cut? (Plan: yes.)
2. Sticks with units 5-9 (e.g. `05`, `09`, and single-stick elements of only `09`/`05`): KMW does not weld them as a frame. Exclude? (Plan: exclude.)
3. Frames only partly cut on Schirmer (other profiles cut elsewhere): count when the Schirmer part is done? (Plan: yes, plan = job XML only.)
4. Confirm "count on the day the last stick is cut", also when a frame spans days or lots.
