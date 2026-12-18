# Machine data: Schirmer, KMW Svejser, KMW Buffer

The three machines before assembly now send data to OptiCloud. This file is the contract for bringing that data into the portal, so it counts in every report: the order route (steps 1 to 4), lead time, Stationer, Oversigt, Ledelse, exports and chat.

Migration: `supabase/migrations/20261201100000_machine_data.sql`. Read model rules: `docs/read-model.md`. Gateways: `apps/schirmer-gateway/HANDOVER.md`, `apps/kmw-gateway/README.md`.

## 1. The machines in OptiCloud

Account `4ce03c38-8273-478a-9bcc-08d85eca379b`, factory "Ventisol - Vrå".

| Station | OptiCloud machine | Id | Counters (internal name) | Lists |
|---|---|---|---|---|
| 901 Schirmer (`machine`) | Schirmer | `ef5f0f3c-baa6-45ec-aa00-08d85ecb2d4c` | `snit` (cut parts), `lot` (bars) | `VentisolSchirmerParts` |
| 902 KMW Svejser (`machine`) | KMW Svejser | `29ae359e-43bc-4ede-357d-08df4f7b5cd8` | `welds`, `welded`, `released`, `notarrived` | `VentisolKmwFrames` |
| 904 KMW Buffer (`buffer`) | KMW Buffer | `14fb9a26-5ef7-4c73-12ad-08df4f8d3d27` | `ind`, `ud`, `element`, `einzel` | `VentisolKmwParts`, `VentisolKmwBuffer` |

The old OptiCloud machine "KMW" (`bdd5de36-15c9-4495-1e9e-08d85ecb8d6a`, device OM01456, counter `Emne`, operator stop reasons) still sends. It is not set up as a station. An admin can add it in Indstillinger > Stationer as kind `machine`, and the sync then pulls its state, stops and counters like the others.

**Which machines the sync pulls** is read from `config.stations` rows of kind `machine` or `buffer` with an `opticloud_machine_id`. Nothing is hard-coded except the list names.

## 2. raw.*: what the sync stores (`lib/sync/machines.ts`)

Lists, every sync run (by name via `findTableId`, `GetRowsPaged` newest first with `Orderby=<time column>&IsAscending=false`, upsert on the key, stop at the first page that brought nothing new and holds only rows older than the newest stored row minus 10 minutes, like `scans.ts`; every 5 minutes a deep run reads at least 6 hours back). A list that does not exist yet is `no_table`, not an error. A first read goes down to 2026-11-25 and, when cut short by the page limit (20 pages a run), keeps a cursor the next runs continue:

| List | Table | Key | Order by | Notes |
|---|---|---|---|---|
| `VentisolSchirmerParts` | `raw.schirmer_parts` | `PartId` | `LabelTime` | |
| `VentisolKmwFrames` | `raw.kmw_frames` | `FrameKey` | `WeldStart` | `FrameKey` holds a time: treat it as an id only. A frame that never welded has no `WeldStart` and sorts last (SQL Server puts empty values last newest first): a deep run also reads the last pages, backwards, while they hold frames without `WeldStart` |
| `VentisolKmwParts` | `raw.kmw_parts` | `PartKey` | `FirstSeen` | rows are updated while a part moves: a deep run reads back to the oldest stored part that is not `Gone` (at most 7 days) |
| `VentisolKmwBuffer` | `raw.kmw_buffer` | `Time` | none: stored order | `Time` is a String like `12/1/2026 1:00:00 PM`, UTC. OptiCloud sorts a String column as text, so the list is read in stored order (newest last) from the last page backwards, until two pages bring nothing new |

List keys come back camelCase. DateTime columns come back without offset and are **UTC** (the gateways write UTC).

Machine API (`lib/sync/machine-api.ts`, per active config.stations row of kind machine/buffer with an id, bearer token through `getApi` of `opticloud-service.ts`; today every minute, today and yesterday every 5 minutes, see Window below). **These times are factory local without offset (Europe/Copenhagen), and the windows sent are read as local clock time.** Ask for whole local days and trim on our side (a row is kept when it starts inside the days asked). A time that comes with `Z`/`+00:00` is the same local time mislabelled; another offset is honoured. In the spring hour that does not exist a time moves an hour on; the autumn hour that happens twice is read as the second (winter time), except in the counters per hour: when 02:00 comes twice there, the first is the summer hour and the second the winter hour. Counter names come from `GET /api/Machine/GetPartCounters/{machineId}` (`internalName`, refreshed hourly), else the table in §1.

| Data | Call | Table |
|---|---|---|
| Running/stopped periods | `GET /api/DataExport/GetEventExport?machineId=&from=<first day>T00:00:00&to=<day after the last>` (`to` acts as a whole date) → `[{machineId, events:[{eventStart, eventEnd, eventCategory: RunTime/DownTime, eventId, shiftName, durationInSeconds}]}]`. Decided per local day: when it has nothing for today (seen for KMW Svejser/Buffer; and just after midnight it has yesterday but not yet today), use `GET /api/RealtimeDashboard/GetShiftTimeline?machineId=` for today (`items:[{timeLineType, start, end}]`, unix seconds that treat local time as UTC) with `source='timeline'`. On each day the export has rows for, the timeline rows of that day are deleted; a day it has nothing for is left alone. | `raw.machine_states` |
| Stops with reasons | `GET /api/Report/GetRegisterStops?MachineId=&DateStart=<first>T00:00:00&DateEnd=<last>T23:59:59&page=&pageSize=200` (start from `wasteStartDate`, else `wasteStart`) → `{eventIndividualLogs:[{wasteTimeEventId, wasteStart, wasteEnd, wasteConfigurationName, reason, categoryName, isPlanned, shiftName, durationInSecond, tags}], totalPage}` | `raw.machine_stops` |
| Counters per hour | `GET /api/Report/ExternalExportUnitCounterPerHour?machineId=&unitCounterName=&from=&to=` → `[{startTime, value, added, rejected}]`. Per whole local day; `to` = 23:00 of the same day (a `to` at next midnight returned zeros). `produced` = `value`. Hours not begun yet are not stored. | `raw.machine_counter_hours` |
| Order runs | `GET /api/Report/ExternalExportUnitInformation?machineId=&from=&to=` → `[{partInformationId, shiftId, timeStart, timeEnd, isDefaultPartInfo, identifierNumber, partCounter:[{friendlyName, produced, rejected}]}]`. Skip `isDefaultPartInfo`. | `raw.machine_runs` |

Window: two reads per machine (`machineReadDue` in `machines.ts`). The full read covers today and yesterday (local) with all four calls, at most every 5 minutes (`MACHINE_INTERVAL_MS`, `detail.machines[id].fetchedAt`). Between full reads the today read covers today only, with states, stops and counters but no order runs, at most every 50 seconds (`MACHINE_TODAY_INTERVAL_MS`, `todayAt`), so every minute cron run reads it and the station efficiency widget lags OptiCloud by about a minute, not five. A read only starts with enough of the machine budget left: 8 seconds for a full read, 3 for a today read. A full read that does not fit becomes a today read; a machine that gets neither is skipped and read next run. The machines are read most overdue first (`machineReadOrder`): those whose full read is due, oldest full read first, then the rest, oldest today read first. So a short budget does not always leave the same machines last, and a machine whose full read was cut to a today read is first next run. In the full read, states and stops are read from the first day of the oldest row of that machine still open (`end_at` null; states from the export only), at most 7 days back, so an open period or stop is read again until it closes. The today read goes back for an open row only as far as yesterday. Each call stands alone: a failed call is filed per endpoint in `detail.machines[id].errors` (and the job's error), what the other calls brought is stored. Counter calls (counters × days) go at most 4 at a time. Removals are mirrored where a call answered in full: export states of the days the export has rows for, stops of the window (not when the page limit cut the read short) and runs of the window that did not come back are deleted, and their days queued like a change. The nightly reconcile (`runReconcile`) re-reads the lists 7 days deep and the machine API for the last 7 days. The backfill reads the machine API from 2026-11-25 up to the day before yesterday, 3 days per machine per run, oldest first (`detail.machines[id].backfillThrough`). A failure that may pass (unreachable, login, 5xx, 408, 429, an answer that is not JSON) holds a machine's backfill (and its next read) back; one that will not (a 404 or another 4xx of one call, errors in the answer) does not: the days move on with what the other calls brought. The machine part of a sync run keeps to 20 seconds of the 45, and documents stop 10 seconds before the run's end (`MACHINE_RESERVE_MS` in `run.ts`) so a long document backlog still leaves the lists and the machines that much. Ten seconds do not cover every machine; with a backlog the read moves round them by `machineReadOrder`, so every machine takes its turn and none is left out of its full read run after run. Calls per machine per 5 minutes went from one full read to one full read and four today reads (about 3 times the calls, counters of one day instead of two). OptiCloud documents no rate limit; a 429 counts as a failure that may pass.

After a run the sync calls `applyMachineChanges({ orderNos, localDays }, now)` from `lib/readmodel/machines.ts` with the order numbers (lists only, also the order a row moved away from) and Copenhagen days (any time column of a list row; start and end of a machine API row) whose raw rows were inserted or changed. They are queued in `app.sync_private` "pending:machines" in the same transaction as the write and dropped only when the call returned; a throw is filed in the job's status (`machines`, `detail.applyError`) and never fails the sync.

Fixture mode: `fixtures/machine-lists.json` and `fixtures/machine-api.json` (orders 58588 to 58590 of `fixtures/scans.json`, 2026-10-20/21, and a test part of order 2), laid on the synthetic history's last days and orders by `lib/sync/fixture-machines.ts`.

## 3. core.machine_events: what derive writes (`lib/derive/machine.ts`)

Rebuildable from raw.* like the rest of core. `source_id` is unique, so a rebuild replaces by key. `station_no` is the config.stations row of the machine.

| machine | event_type | From | event_at / ended_at | order_no, barcode | value | batch_id / payload | source_id |
|---|---|---|---|---|---|---|---|
| `schirmer` | `part` | schirmer_parts | label_time / null | order_no, element_barcode | length_mm | payload {lot, barNo, partNo, commission} | `sp:<part_id>` |
| `schirmer` (or the run's machine) | `run` | machine_runs | start_at / end_at | order_no null (the lot is in payload) | produced of `snit` (another machine: its first counter) | payload {lot, counters} | `run:<run_key>` |
| `kmw_welding` | `run` | kmw_frames | weld_start (or left_welder − total_sec) / left_welder | order_no, element_barcode | total_sec | payload {result, welded, heatSec, pressSec, waitSec, note} | `kf:<frame_key>` |
| `kmw_corner_cleaning` | `run` | kmw_frames where cleaner_sec | left_welder / buffer_infeed | order_no, element_barcode | cleaner_sec | | `kc:<frame_key>` |
| `buffer` | `run` | kmw_parts where entered_buffer | entered_buffer / left_buffer (null while in buffer) | order_no, element_barcode | buffer_minutes | payload {station, status, path, partType} | `kp:<part_key>` |
| `buffer` | `fill_level` | kmw_buffer | slot_time / null | | percent_occupied | payload {freeCompartments, parts, elements, orders, oldestPartMinutes, oldestOrderNo, partsOver4h, partsOver24h} | `kb:<iso time>` |
| any | `running` / `stopped` | machine_states | start_at / end_at | | | | `ms:<machine_id>:<iso start>` |
| any | `stop` | machine_stops | start_at / end_at | | duration_seconds | payload {reason, category, planned} | `st:<stop_id>` |
| any | `counter_hour` | machine_counter_hours | hour_start / +1h | | produced | payload {counter, rejected} | `ch:<machine_id>:<counter>:<iso hour>` |

Machine name per OptiCloud machine id: from config.stations (901 → `schirmer`, 902 → `kmw_welding`, 904 → `buffer`; another `machine` row → by its name, KMW → `kmw_welding`).

As built (`deriveMachineEvents`, writer `lib/readmodel/machine-write.ts`):

- `duration_seconds` is set on everything with an end (runs, periods, stops, counter hours: 3600), null while open. A stop's `value` is its `duration_seconds` too.
- `station_no`: a gateway list row goes to the station with its `machine_id`; one without a known id goes to the station the list's other rows name by id (the one most of them name), else the first station of that machine (corner cleaning to the welder's station). So a second `kmw_welding` station (the old OptiCloud machine "KMW" added as a station) never takes KMW Svejser's frames, whatever its station number: events belong to a station, and every per-station read goes by `station_no`. A machine API row goes to the station with that OptiCloud id; a machine with no such station, or one derive cannot name (not Schirmer, KMW or buffer), writes no events.
- Which kind an event is can be read from the `source_id` prefix (`originOf`): `kf:` frames and `run:` order runs are both `run` events of a machine.
- Rows with no usable time are skipped (a part never labelled, a frame with neither weld_start nor left_welder, a buffer part never entered).

Test data: order numbers below 1000 (e.g. order 2 on the buffer) are kept in machine_events but are not attached to orders.

## 4. Order steps 1 to 4 (fills `docs/read-model.md` §4)

Per order, from its machine events (matched on `order_no`):

| Step | start | end | work | source |
|---|---|---|---|---|
| `schirmer` | start of the first part's cut (its label_time minus its cut time, see below) | last label_time | the time the order's own parts were cut; the rest of end − start is waiting | `machine` |
| `wait_kmw` | schirmer end | first `kmw_welding run` start | end − start | `machine` |
| `kmw` | first welding start | last corner cleaning end (else last welding end) | time inside a welding or corner cleaning run (overlapping runs once) | `machine` |
| `buffer` | first `buffer run` start | last left_buffer (null while any part is still in) | end − start | `machine` |

**Schirmer work (decided 2026-12-18).** The label time (label printed = part finished) is the only time Schirmer gives, and it is good enough: no cut start is needed. The span from an order's first to its last label is not work. The machine cuts other orders' parts in between and stands still, so an order of one door could show over four hours in Schirmer. Instead:

- Each part has its own cut span: `[label_time − min(gap, 5 minutes), label_time]`. `gap` is the time since the previous Schirmer label on the machine, of **any** order (also a test order or a part with no order). With no earlier label, or a gap above the cap, the cut is the cap: `SCHIRMER_CUT_CAP_SECONDS` = 300 in `lib/derive/machine.ts` (`schirmerCutSpan`).
- Schirmer work of an order is the union of its parts' cut spans (`schirmerCuts`): overlapping and touching spans count once. Two parts of the order labelled back to back make one stretch.
- The step runs from the start of the first cut to the last label. What is not a cut in it is waiting: `wait_seconds` of the step, and waiting in the order's totals.
- Example, order 59070 (one door, 8 parts, 2026-12-14): labels 08:03:38, then 11:10:32, 11:12:07, 11:16:59, then 12:40:32, 12:40:39, 12:42:56, 12:43:53. Before: 4 h 40 min of Schirmer work. Now: about 10 to 15 minutes of work, the rest waiting (the test in `lib/derive/machine.test.ts` is modelled on it and gives 14.5 minutes in five stretches).
- The previous label is read with the order's events (`loadOrderMachineEvents` in `lib/readmodel/machine-write.ts` hands each Schirmer part its `previousAt`). Derive does the rest. A caller that hands derive no `previousAt` must hand in the labels of the other orders too (`withPreviousLabels`).
- The order page draws the Schirmer row as these stretches (dark) on a bar of waiting (light), and prints the work time and, from a minute up, the waiting beside it. The hover names the first and last label, the work and the waiting between. `lib/reports/orders.ts` reads the labels and uses the same `schirmerCuts`, so nothing but the rule in derive decides.
- A label that arrives late and lies before another order's label does not rebuild that other order by itself (labels come in time order, so this is the first read and repairs only). The full rebuild puts it right.

- A step with no events keeps today's behaviour: `none`, or `assumed` for Schirmer when the setting is set. **A measured Schirmer step replaces the assumed one.**
- Measured steps have `counts_in_lead = true`. `start_at` of the order moves back to the first machine event (for a Schirmer part: the start of its cut, not its label); `start_source = 'machine'`.
- Working-seconds twins are computed with the work calendar like every other step.
- An order with machine events but no scans yet gets a `core.orders` row (status in progress) so it shows on Ordrer as "i gang, før montage".

As built (`orderMachine` in `lib/derive/machine.ts`, the split in `lib/derive/order.ts`):

- **The steps still add up to the lead time.** The table gives each step's `start_at` and `end_at`; its `duration_seconds` is the time the split counts to it (`docs/read-model.md` §5), so overlapping steps never count an instant twice. Every instant from the order's start to packed goes to one step: an element at assembly (Montage), else at packing (Pakning), else a frame in a KMW welding or corner cleaning run (KMW, work), else a part of the order being cut at Schirmer (Schirmer, work), else between the first cut and the last Schirmer label (Schirmer, waiting), else a part in the buffer (Buffer). Otherwise, before the first scan, the machine step the order waits in: Venter før KMW until the first weld, KMW (waiting) until the KMW end, then Buffer (with neither KMW nor buffer data: Venter før KMW). From the first scan on, the scan rules as before. In the plain sequence (Schirmer, wait, KMW, buffer, assembly) each step's duration is exactly its end − start (for Schirmer: work plus the waiting inside it).
- `kmw`: `work_seconds` is the time in a run, `wait_seconds` the rest of the step. `schirmer`: `work_seconds` is the time its parts were cut, `wait_seconds` the rest of the step. `wait_kmw` and `buffer` are all wait. `touch_seconds` of steps 1 to 4 is null.
- `wait_kmw` needs both Schirmer and KMW data; when the first weld is before the last label its `end_at` is the last label (the step is 0 long). A step that gets time from the split without its own data (Venter før KMW with only Schirmer data so far) is `machine` too, from the split's first to its last instant.
- Order `work_seconds` counts Montage, Pakning, KMW runs and the Schirmer cuts. The waiting inside the Schirmer step is in `wait_seconds`.
- `start_source = 'machine'` when the first machine event (the first cut's start) is at or before the first scan; a machine event that comes after the first scan (a part cut again) leaves the start alone.
- An order with no scan yet: `first_scan_at`/`last_scan_at` are its first and last machine event (the first being the start of its first cut) (so the lists and the clock refresh, which go by `last_scan_at`, see it), no elements or passes, `current_step` the machine step it is in now (`buffer` while a part waits there), and no forecast unless it has a 3E document.
- Only route events count: Schirmer `part`, and `run` of `kmw_welding`, `kmw_corner_cleaning`, `buffer`. A buffer part still in counts in the Buffer step up to now.

## 5. Station days for machines

`core.station_day_facts` rows for stations 901, 902, 904 per local day, same columns:

- `count_through`: Schirmer parts labelled; welder frames that left the welder; buffer parts that left the buffer. A machine (not the buffer) with none of its list rows that day is counted by the day's sum of its main counter (`counter_hour`; the first of `snit`, `welds`, `welded`, `ud`, `element`, `emne`, else the first by name; `mainCounterOf`), and its time per piece is running seconds ÷ that count. This is how the old machine "KMW" (counter `emne`, no frames) gets its row.
- A station derive cannot name (not Schirmer, KMW or a buffer) has no row: none of its events are stored (§3).
- `elements_through`: distinct element barcodes in those.
- `time_per_piece_seconds` (median) / `mean_piece_seconds`: Schirmer: running seconds ÷ parts (one value; median = mean; null with no running data). Welder: median `total_sec`. Buffer: median minutes in buffer × 60 (this is dwell, labelled "Tid i buffer" in the UI); a part with no `buffer_minutes` counts left − entered. The working twin is the same figure (machine time). `pass_seconds_total`: Schirmer its running seconds, else the sum.
- `busy_seconds` / `busy_in_shift_seconds`: running seconds from `running` events (inside shifts for the second). A period with no end runs to the next period of the station, else to now. `idle_seconds` = observed − busy in shift; 0 on a day with no running/stopped period at all (not known). `gaps`/`longest_gap_seconds`: `stopped` periods within shifts (gaps of at least the 5 minute floor).
- `open_count`: buffer parts still in (entered, not left). `rework_passes`, `missing_scan_out_count`, `auto_stopped_count`, `paused_seconds` 0; `longest_wait_before_*` null.
- `first_scan_at`/`last_scan_at`: first and last machine event of the day (not the hourly counters or fill levels).
- `by_element_type`: `[]` for now.
- A day with no event of the station has no row, and nor has a day where nothing went through, the machine did not run, there was no stopped stretch in the shifts and no part waits in the buffer (only counters, fill levels or stops): it reads "Ingen data endnu", never "Normal".
- Rebuilt for every day in `localDays` from `applyMachineChanges`, the days the changed events lie on, and today on every run. Every other path that rebuilds station days (the scan run's clock days, `rebuildAll`) hands machine stations to the same code (`replaceStationDays` dispatches them).

Status (Normal / Stod stille / Langsommere) then works through `stationStatus` as for any station.

## 6. Reports (rpt.* and pages)

- Stationer and station detail: machine rows show their facts. Station detail of a machine shows a state timeline (running/stopped), stops with reasons, hourly counters and, for the buffer, fill level over the day and the longest-waiting orders/parts.
- New page **Buffer** (`/buffer`): fill level now and over time vs `buffer_capacity`, parts over 4 h / 24 h, orders waiting longest, parts per order.
- Oversigt: the today strip counts machine stations; steps 1 to 4 drop out of "Ingen data endnu" once measured.
- Ordre detail and Gantt: steps 1 to 4 with real times, the Schirmer row as its stretches of work on a bar of waiting with the work and waiting printed (§4, and reports.md "How the route shows them"); the part path per element (Schirmer label → weld → buffer → station).
- Ledelse: bottleneck and step times include the machine steps; stop reasons per machine for the month.
- Exports and chat tools: the same queries, plus `machine_day`, `machine_stops`, `buffer_now`.

Open periods in the reports: `rpt.machine_timeline` ends an open `running`/`stopped` period where the station's next such period starts (as `deriveMachineStationDay` does), so a period the gateway never closed is not drawn over every later day; one with no later period stays open and the page ends it at now. `rpt.today` counts an open running period as running only for a day after its start and only while no later period of the station has started by `p_now`. (`supabase/migrations/20261201130000_machine_review_fixes.sql`, with the indexes for the time-window reads of raw.* and `core.machine_events (event_at)`.)

Built in `supabase/migrations/20261201120000_machine_reports.sql` (`rpt.today` with `machines_running`/`machines_total`, `rpt.machine_timeline`, `rpt.machine_counters`, `rpt.machine_stops`, `rpt.buffer_now`, `rpt.buffer_fill`, `rpt.buffer_waiting`, `rpt.order_part_paths`) and `apps/web/lib/reports/machines.ts`; what each returns is in `docs/reports.md` §8. The reports read the shapes of §3 as they are: stop `reason`/`category`/`planned` and counter `counter`/`rejected` from `payload`, fill level fields from the camelCase payload keys, buffer runs open while `ended_at` is null.
