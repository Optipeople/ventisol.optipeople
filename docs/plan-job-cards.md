# Plan: job cards (which job the operator is doing)

Not built. Planned 2026-12-01 from Morten's decisions of the same day. Builds on the command cards of
[`plan-scan-commands.md`](plan-scan-commands.md) (Arbejdsform `Session`, `Event` column, `Mark`, §3.1
rules for new words) and on the change being made to it now: on a Session station an element scanned
before START waits as **ready** and START starts its clock. Where this plan names that change it
assumes: ready elements live in memory only (no rows), and START writes one In per ready element.
Reconcile the names with plan-scan-commands.md once that change has landed.

Read with: [`opticloud-scans.md`](opticloud-scans.md) (table, Events, Rules, Orders on machines),
[`read-model.md`](read-model.md) (§2 pairing and split time, §7 stations, §9 rebuilds),
[`plan-shift-end.md`](plan-shift-end.md).

Where this plan makes a judgment call it says **Decision:** with one line of why. Job names in this
plan (Glasning, Beslag, Fuger, Kvalitetskontrol) are **examples**; Ventisol makes the real list.

## 1. What was decided

- Some stations are complex. Besides START, PAUSE and HOLD they use **many job cards**, one per job
  the operator does on a window or door (examples: glasning, beslag, fuger).
- **Switch job mid-session.** A job card scanned while elements are running splits their time: the
  clock closes on the old job and goes on on the new job. A job card scanned before START (or before
  any element) sets the job the next time is booked on. **One current job per station.**
- The jobs are an **OptiCloud list** (like `VentisolBarcodes`): a name and a code per job, kept and
  printed on the portal's Kommandokort page, read by the station app.
- HOLD stays as built (it ends the session). Enkel stations work exactly as today, with no cards.

## 2. How it works on the floor

Each station that uses job cards has its START, PAUSE and HOLD cards plus one card per job. A job
card is the same at every station (the scanner says which station it is for).

The tile shows the station's current job in a band under the header: `Job: Glasning`, or
`Intet job` when none is set.

### 2.1 Enkel station, and a Session station without job cards (unchanged)

As today. A job card there is refused and nothing is stored, with the shared message of
plan-scan-commands.md §3.1: `Kortet bruges ikke her` / `Station 10 kører Enkel`, or on a Session
station that does not use job cards `Kortet bruges ikke her` / `Station 30 bruger ikke jobkort`.

### 2.2 The normal day

1. The operator scans **GLASNING**. Tile: `Job: Glasning` / `Næste tid bogføres på Glasning`.
   Nothing is stored (no element yet).
2. He scans the elements; they wait as ready (`3 klar – scan Start`).
3. He scans **START**. Each ready element is scanned in, booked on Glasning.
   Tile: `Startet – 3 i gang` / `Job: Glasning`.
4. He scans **FUGER**. Each element in progress gets an Out on Glasning and an In on Fuger.
   Tile: `Skiftet til Fuger` / `3 i gang · Glasning afsluttet`. The element timers go on (they show
   the element's total time at the station); the band says `Job: Fuger`.
5. He finishes one early: scanning it again scans it out on Fuger, the others go on.
6. He scans **HOLD**. Every element in progress is scanned out on Fuger, the session ends.
   The station keeps `Job: Fuger` for the next session (§6.1).

### 2.3 Switching during a pause

1. Elements are on pause (PAUSE). He scans **BESLAG**. Tile: `Job: Beslag` /
   `Pause – fortsætter på Beslag ved Start`. Nothing is stored (no clock runs).
2. **START** resumes the paused elements on Beslag (the Resume Ins carry Beslag).

### 2.4 Shortcuts and mistakes

- The same job card again: `Allerede Glasning` / `3 i gang`. Nothing happens.
- A job card read twice within 2 s: ignored (`RepeatScans`), as every card.
- A job code not in the list: refused, `Ukendt jobkort` / `VS-JOB-XYZ`. The station reads the list
  again at once (§5.3), so a card printed a minute ago works on the next scan.
- A job taken out of use in the portal: refused, `Jobkortet er fjernet` / `Beslag bruges ikke længere`.
- Elements scanned and started with no job set: they run with no job (`Intet job`), unless the
  station requires one (§4, open question 1): then START is refused,
  `Scan et jobkort først` / `Station 30 kræver et job før Start`.
- A wrong job card: scan the right one. The few seconds on the wrong job stay as a short pass on it.
  **Decision:** no undo for a job switch. Why: it costs seconds of misbooked time; an undo card is one
  more card to keep and one more rule to learn.

## 3. Barcodes

### 3.1 The scheme

| Payload | Kind | Meaning |
|---|---|---|
| `VS-JOB-<code>` | Job | set the station's current job to `<code>` from the job list |
| `VS-JOB` (no code), `VS-JOB-` with a code that breaks the rules below | Unknown | `Ukendt kort`, as any unknown `VS-` |

Added to the table in plan-scan-commands.md §3.1 and to `ScanCodes` as a prefix, like `VS-PL-`.
It follows the `<WORD>-<value>` rule there.

Code rules (checked in the portal when a job is added, and by `Classify`):

- 1 to 10 characters, `A` to `Z` and `0` to `9`, beginning with a letter. No `-`, no æ, ø, å
  (Code 128 here is ASCII; a keyboard wedge on a Danish layout types letters and digits safely).
- Stored and compared upper case. Read with `+` for `-` as every `VS-` payload (`VS+JOB+GLAS`).
- Unique in the list, also against jobs taken out of use, and never changed or reused (§5.4).
- Examples: `VS-JOB-GLAS`, `VS-JOB-BESL`, `VS-JOB-FUG`, `VS-JOB-QC`.

**Decision:** a short readable code chosen in the portal (suggested from the name), not a number.
Why: the code is what is stored on every row and printed under the barcode; `GLAS` reads in the raw
list and in a log, `07` does not.

### 3.2 Classification

`ScanCodes.Classify` stays pure (it knows no list). A new record:

```csharp
public sealed record JobCode(string Raw, string Code) : ScanCode(Raw);   // Code: upper case, rules of §3.1
```

`VS-JOB-` is matched before the command registry, as `VS-PL-` is. A well-formed code is a `JobCode`
whether or not it is in the list; the workflow looks it up (§6). A malformed one is
`UnknownCode(LooksLikeCommand: true)`.

## 4. Which stations use job cards

**Decision:** job cards work only on Session stations, and only where Opsætning turns them on: a
second setting per station, **Jobkort**, shown when the Arbejdsform is Session.
Why: Session is where START/PAUSE/HOLD already give a clock to split; the setting keeps a stray job
card from splitting the data of a simple Session station, shows the job band only where it means
something, and is the place for "job required" if Ventisol wants it.

| Value | Shown as | Behaviour |
|---|---|---|
| `Off` | `Nej` | job cards refused (§2.1); the default; every station after the update |
| `On` | `Ja` | §2 |
| `Required` | `Ja, job krævet før Start` | as `On`, and START (and an element at Idle, if that still starts a session) is refused with no current job. Built only if Ventisol answers yes to open question 1 |

- `settings.json` per station: `"jobCards": "On"`, read as a string like `workMode`; missing or
  unknown is `Off`. Version stays 1.
- Saved only with Arbejdsform Session; switching a station away from Session saves `Off`.
- Not mirrored in the portal: the rows say which job each pass had.
- Turning it off on a station with a current job clears the job. Elements in progress keep running
  and are scanned out on the job they have (no switch rows).

## 5. The job list in OptiCloud

### 5.1 The list

Name `VentisolJobs`, friendly name "Ventisol jobkort". Made by the portal the first time a job is
added (`ensureTable`, as `VentisolBarcodes`). The station app never creates it.

| Column | Type | What |
|---|---|---|
| `Code` | String (0), required | the code of §3.1, upper case; unique (checked by the portal) |
| `Name` | String (0) | the job's name on the card, the tile and the reports, e.g. `Glasning` |
| `Active` | Bool (4) | false: taken out of use (§5.4); missing reads as true |
| `SortOrder` | Int (2) | order on the page and on the printed sheets |
| `AddedBy` | String (0) | portal user |
| `AddedAt` | DateTime (3) | |
| `ChangedAt` | DateTime (3) | last rename or (de)activation |

### 5.2 Who writes it

The portal only, as the service account (`getOptiCloudLists`), from the Kommandokort page: add,
rename, take out of use, put back in use, reorder. The portal's `OptiCloudLists` gains `updateRow`
(`PUT api/MasterData/UpdateRow/{rowId}`, the call the station client already has).
Code in `apps/web/lib/barcode/job-cards.ts`, the same shape as `extra-barcodes.ts`; in fixture mode
the list lives in memory (`lib/sync/fixture-lists.ts`).

### 5.3 How the station reads it (offline first)

New `Cloud/JobList.cs` in Core:

- Finds the list by name (`GetTables`); none means no jobs (every job card `Ukendt jobkort`).
- Reads every row (`GetRowsPaged`, a few dozen rows, one page) on start, then every 5 minutes, and at
  once when a scanned code is unknown or inactive (at most once per 30 s, so a bad card cannot
  hammer OptiCloud).
- Keeps the last good read in `job-list.json` in the data folder (written whole, then renamed, like
  `packing.json`), loaded on start before any network. Offline the station uses the file.
- No file and no network: every job card is refused, `Ukendt jobkort` / `Joblisten er ikke hentet`.
- A viewer reads the list the same way, for the names on its tiles.
- Only the code goes into the rows. The name is looked up for the screen only, so a stale cache never
  puts a wrong name into the data.

**Decision:** an unknown code is refused, not booked. Why: every printed card comes from the list, so
an unknown code is a card from another system or a list the station has not read yet; the instant
re-read fixes the second case on the next scan. Offline with a card printed after the last read is the
one case that blocks, and it is rare (cards are printed in the office, then hung).

### 5.4 Rename and removal

- **Rename** changes `Name` only. Every report shows the new name, also for past time (names are
  joined at read time, §8.2). Why: "Fuger" renamed "Fugning" is the same job. A job whose meaning
  changes gets a new code.
- **Remove**: a job that was never booked (no pass with its code in `core.station_intervals`) is
  deleted for good. A booked one is taken out of use (`Active` false): its card is refused at the
  station (§2.4), it is not printed, the reports keep its name. It can be put back in use.
- The code never changes and is never reused. Why: it is the key on every row ever written.

## 6. State and rules

### 6.1 The station's current job

`StationState` gains `CurrentJob` (code or null) and `JobSince`.

- Set by a job card (§6.2). Cleared by: the station's shift-end stop (plan-shift-end.md: when it
  stops the station, or at the next span's start when nothing ran), turning Jobkort off, a change of
  Arbejdsform.
- **Kept** through PAUSE, START and HOLD (open question 2). Why: a batch of the same job followed by
  another batch of it should not need the card again; the band on the tile shows the job at all times.
- Kept across a restart: `job-state.json` in the data folder (station number, code, since). Why: a
  job set before START writes no row, and the rows are otherwise the only memory. On start the file
  wins when it is from the current shift span; else the job on the latest In of an element in
  progress at the station (from the replay); else none.
- A viewer shows the job of the elements in progress (from the rows). It does not see a job set with
  nothing running.

### 6.2 A job card at a Session station with job cards

| Station state | Job card (known, active, different job) |
|---|---|
| Idle, nothing ready | sets the job, no rows |
| Idle, elements ready (before START) | sets the job, no rows; START books them on it |
| Running | sets the job; per element in progress an Out with `Event = Job` (old job) and an In with `Event = Job` (new job) |
| Paused | sets the job, no rows; START resumes the paused set on the new job |
| Running beside a paused set | as Running for the running elements; the paused ones resume on the new job |

- The switch rows: every Out at the scan time `t`, `DurationSec` the segment since its last In. The Ins
  at `t + 1 ms`, `t + 2 ms`, … in the order the elements were first scanned in.
  Why: no tie between an Out and an In of the same element for any reader to sort, and the element
  scanned in last stays last (OptiPeople, `MachineOrders`), as with Resume.
- Every In, Out and switch row written at the station carries the job of its segment (§7). Mark rows
  carry no job.
- The same job again: nothing (`Allerede Glasning`). A job card sets a state; it does not toggle.
- **Decision:** a job card never starts the clock. Why: one meaning per card; START starts, a job card
  says what the time is for.

### 6.3 Edge cases

| Case | What happens | Why |
|---|---|---|
| Job card at an Enkel station, or Jobkort `Off` | refused, `Kortet bruges ikke her`, not stored | Enkel stays exactly as today |
| Unknown code | refused, `Ukendt jobkort`, list re-read | §5.3 |
| Inactive job | refused, `Jobkortet er fjernet` | §5.4 |
| Same job again | nothing, `Allerede <job>` | commands set a state |
| Switch with "Max i gang" elements in progress | allowed: the Out and the In of each are one swap, never beyond the max | the count does not change |
| Element scanned out after a switch | Out on the new job | the segment belongs to it |
| PAUSE after a switch | Pause Outs on the current job | as any Out |
| HOLD | Hold Outs on the current job; the job is kept | §6.1 |
| Tile stop, stop in OptiPeople | Out on the current job | as any Out |
| Shift end while Running | ShiftEnd Outs on the current job, then the job is cleared | next morning starts with `Intet job` |
| Element scanned in at another station | an ordinary In there, with that station's job (or none) | jobs are per station |
| Restart while Running | elements in progress come back with the job of their latest In; the station's job from `job-state.json` | §6.1 |
| Restart while Paused | the paused set and the station's job come back; START resumes on it | |
| Network down | outbox, as today; job list from `job-list.json` | offline first |
| Job renamed while a station shows it | the tile shows the new name after the next list read | names are for the screen only |
| Job taken out of use while it is a station's current job | the job stays current until changed; new scans of its card are refused | stopping running time on a setting change would surprise the floor |
| Card read on an older station version | `Ukendt kort` / `VS-JOB-GLAS`, not stored | roll out the station app before hanging cards |
| Clock change | nothing | every time is UTC |

## 7. Data in OptiCloud

### 7.1 Two ways to store a switch

| | A: split the pass (Out + In with `Event = Job`) and a `Job` column | B: a `Job` column and one `Mark` with `Event = Job` per element at a switch |
|---|---|---|
| A pass's job | one job per pass, from its In | a pass can span several jobs; split by Marks |
| Readers that only pair In and Out (old station apps, viewers, `lib/report.ts`, the portal before its update) | times right; the switch reads as an Out and an In 1 ms apart (the 60 minute rule joins them as one visit) | times right; the Mark is skipped |
| Portal derive | `core.station_intervals` gains `job`; split time, working time and every per-pass figure becomes per job by grouping; Job In continues the visit like Resume | every per-pass figure needs sub-pass segments: split time (`allocate.ts`) would have to cut passes at Marks, or a new segment table |
| Station replay | chains Job Out → Job In, as it chains Pause → Resume | must rebuild an element's job from the Marks on its open pass |
| Counts | more passes; counting by visit (built) keeps pieces right; `rpt.station_type_distribution` (counts passes) must move to visits | unchanged |

**Decision: A.** Why: it reuses exactly the model PAUSE/START already proved: each pass has one job,
so every figure the read model has (wall clock, working time, split time) becomes a per-job figure by
grouping on one column, and old readers keep the right times. B would leave the pass intact but push a
sub-pass model into the derive code and the station replay.

### 7.2 Table change

One new column in `VentisolScans`, added on connect and optional (`ScanEvent.OptionalColumns`), like
`Event`:

| Column | Type | What |
|---|---|---|
| `Job` | String (0), friendly name "Job" | the code of the job the segment is booked on; left out when there is none |

One new `Event` value (added to the tables in plan-scan-commands.md §6.1 and opticloud-scans.md):

| Direction | Event | Written when | Pairs? |
|---|---|---|---|
| `Out` | `Job` | a job card while running, per element in progress; `Job` = the old job | yes |
| `In` | `Job` | the same switch, per element; `Job` = the new job; 1 ms after | yes |

- Which rows carry `Job`: every In and Out written at a station with a current job (ordinary,
  `Job`, `Pause`, `Resume`, `Hold`, `ShiftEnd`). The Out carries the job of the segment it closes, so a
  pass whose In is outside the window or lost still has its job. A `Mark` carries none.
- A pass's job is its In's; with no In, its Out's. A pass with neither is "Uden job".
- **Decision:** the job is stored as its code only, no name. Why: the name can change (§5.4); the code
  cannot.
- **Decision:** `Event = Job` on both switch rows, not two values (`JobOut`, `JobIn`). Why: the
  Direction already says which; one value is one more line in every reader's map, not two.
- An Enkel station's rows, and a Session station's with Jobkort off, are exactly today's (no `Job`, no
  new `Event`).

### 7.3 Compatibility

- **Old rows** have no `Job`: "Uden job". No rebuild changes them.
- **Old station apps and viewers**: ignore the `Job` column; read `Event = Job` as `Scan` (unknown
  values read as `Scan`, `ScanEvent.ReadEvent`). So a switch is an Out and an In: times right, the
  element stays on the station, the day report counts one extra done record per switch. Only during
  a mixed rollout; every PC takes the same release.
- **The portal before its update**: `raw.scans.event` stores `Job` as text, `parseScanEvent` reads it
  as `Scan`; the 60 minute rule joins the passes into one visit. Times right, no job shown.
- **Rollback of the station app**: an outbox file with `"event": "Job"` and `"job"` is read by the old
  version (unknown properties ignored, unknown event `Scan`): it sends the rows without job. No time
  is lost.

## 8. Station app changes

All in `apps/station/src`. Names follow the Session code as built.

- **`ScanCodes.cs`**: `JobCode`, the `VS-JOB-` prefix, the code rules (§3).
- **`StationConfig.cs`, `StationSettings.cs`, `StationSettingsJson.cs`, `SetupRules.cs`**: `JobCardMode
  { Off, On, Required }`, `StationConfig.JobCards`, `"jobCards"` read as a string with fallback `Off`;
  saved only with Session (§4).
- **`Cloud/JobList.cs`** (new): read, cache file, refresh rules of §5.3, `Find(code)` →
  `(Name, Active)` or null. Driven by `CloudSync` with the same login. Test double in `FakeOptiCloud`
  (a `VentisolJobs` table).
- **`StationState.cs`**: `CurrentJob`, `JobSince`, `SetJob(code, now)` returning a `StationOutcome`
  (`OutcomeKind.JobSet` or `JobSwitched`, reasons `UnknownJob`, `JobRemoved`, `AlreadyJob`,
  `JobRequired`). `ScanResult` gains `Job`; every In and Out the state writes takes `CurrentJob`.
  `ActiveElement` keeps the job of its latest In (`Job`), for the replay and the screen.
- **`StationWorkflow.cs`**: `SessionWorkflow` routes `JobCode` to `SetJob` when `JobCards` is on (with
  the lookup in `JobList`), else `NotUsed`. `EnkelWorkflow` and `PackingWorkflow` refuse it with
  `NotUsed`.
- **`job-state.json`** (new, beside `packing.json`): the current job per station (§6.1).
- **`Cloud/ScanEvent.cs`, `Cloud/ScanJson.cs`**: `ScanEventKind.Job`; the `Job` column (optional);
  `ToValues` leaves it out when null; `TryFromValues` reads it upper case; `FileScan.Job`.
- **`Cloud/ScanReplay.cs`, `DayReport.cs`**: a chain also joins an Out with `Job` to the next In with
  `Job` of the same element at the same station; `WorkRecord.Passes` keep each pass's job;
  `ReplayResult` gives each element in progress its job. `DayReport` counts a chain once (as built).
- **`Cloud/MachineOrders.cs`**: no change expected. A switch is an Out and an In of the same element
  within the 3 s settle, so nothing is sent; tests prove it. (Sending the job as a sixth custom field
  is open question 5.)
- **`OutcomeTexts`**: the texts of §2. **UI**: the job band in the tile header (`Job: Glasning`,
  `Intet job`), the flashes, the Jobkort drop-down in Opsætning, `DemoScanner` cycling the cached jobs
  for a station.
- **Shift end** (`ShiftEnd.cs`, `ShiftEndWatch.cs`): the stop rows carry the job; the stop clears it.

## 9. Web portal and read model

### 9.1 Raw scans and the job names

- Migration: `raw.scans` gains `job text`. `lib/sync/scans.ts` `toRawScan` copies `Job` (upper case,
  empty to null).
- `lib/scans.ts`: `ScanEventKind` gains `"Job"`, `EndEvent` gains `"job"`; `Scan` gains `job`.
- **`config.jobs`** (new): `code` (key), `name`, `active`, `sort_order`, `synced_at`. A mirror of
  `VentisolJobs`, written by the sync run and right after every save on the Kommandokort page.
  **Decision:** mirror the list instead of reading it at report time. Why: reports and the chat run in
  SQL and must not call OptiCloud; a code with no mirror row shows as the code.

### 9.2 Pairing (`lib/derive/pairing.ts`)

- `core.station_intervals` gains `job text` (null: no job), from the pass's In, else its Out (§7.2).
- `start_event` / `end_event` gain `job`. In the same-time order of read-model.md §2, a Job Out goes
  with the Pause Out and a Job In with the Resume In (the 1 ms stamps make it moot for new rows; the
  rule keeps an odd row safe).
- **Visits**: a pass that starts with `job` always continues the visit before it, as `resume` does.
  So pieces (`count_through`, time per piece by visit) are unchanged by a switch.
- In progress, missing out, split time: unchanged. A switch swaps one open pass for another at the
  same station, so "Max i gang" and `superseded` see the same count.
- `rpt.station_type_distribution` moves to visits (it still counts single passes, read-model.md §7);
  check every figure that counts passes rather than visits for the same reason.
- Bump `DERIVE_VERSION`; the next sync run rebuilds everything.

### 9.3 Time per job

- **Station day** (`core.station_day_facts`): `by_job` (jsonb), one entry per job seen that day:
  `job`, `elements`, `passes`, `seconds` (split time, the pass's share), `working_seconds`, and
  `median_element_seconds` (per element, the sum of its passes on that job that day). "Uden job" is
  an entry with `job` null, shown only on a station that has job time that day.
- **Period**: `rpt.station_job_performance(from, to, station_no?)` over `core.station_intervals`,
  grouped by station and job, the same columns. Never an average of daily medians (read-model.md §7).
- **Order**: `getOrderDetail` gives per element and station the time per job; the order's touch time
  is unchanged (the passes sum to the same).
- Which time: **split time** for "time on a job", as for time per piece. Why: at a station with
  several elements an hour of glasning on four elements is an hour of the station's work, not four.

### 9.4 Pages and chat

- **Stationer / station page**: a "Tid pr. job" table on a day and on a period (job, elements, time,
  median per element, share of the station's time). Only on a station with job time.
- **Ordre detail**: each pass shows its job; the element's time at a station splits by job.
- **Chat**: `station_timeline` and the order tools report the job of each pass; a new tool
  `station_jobs(station, from, to)` reads `rpt.station_job_performance`. The prompt explains that a
  job switch is not a scan-out and that a job's time is split time.
- **Kommandokort** (`/indstillinger/kommandokort`): a new "Jobkort" section between the command
  cards and the extra barcodes. A table of the jobs (code, name, in use), a form to add one (name;
  code suggested from the name, editable until saved), rename, take out of use / put back, move up
  and down. Printing: the active jobs on sheets of three (as the extra barcodes), tone `blue`, the
  name large, the barcode and `VS-JOB-GLAS` under it; a checkbox per job to print only some.
  `lib/barcode/command-cards.ts` gains `jobCard(code, name)`.
- Jobs are not edited anywhere else (not in Stationer, not on the station PC).

## 10. Open questions

For Ventisol:

1. Must a job be set before START at a station that uses job cards (the `Required` setting), or may
   time run with no job (`Intet job`)?
2. Should the job stay after HOLD (the plan's default) or be cleared, so every session starts with a
   job card?
3. Is a job per station enough, or do two people at one table sometimes do different jobs on
   different elements at the same time (a job per element)? This plan books one job per station.
4. Should a station have a default job (set at the start of each shift), and should each station only
   accept its own jobs (a `Stations` column in the list)? Neither is in this plan.
5. Should OptiPeople see the job (a sixth custom field `Job` on the element's order)?
6. Normal times per job (Kalkule mod målt per job), or time per job only as information for now?
7. The real job list: names, how many, which stations. Cards laminated per station, or one board?

For the OptiCloud backend owner:

1. A Bool column (`Active`, dataType 4) in a list written by the portal: any reason to prefer String?
2. `UpdateRow` from the portal's service account: same rights as `CreateRow`?

## 11. Build steps

Each step is one commit with its tests. Steps 1 to 8 are the station app, 9 to 13 the portal. The
station app may ship before the portal (§7.3), but no card is hung before step 9 (the list) and the
release that has step 6 are both out.

1. **Rules and vectors.** `opticloud-scans.md`: the `Job` column, `Event = Job`, the rules of §6 and
   §7. `scan-rules-vectors.json`: events gain `job`; done records gain `job`; new cases tagged
   `"needs": "jobs"` (switch while running, switch with two elements, switch then pause and resume,
   switch then shift end, pass with no In takes the Out's job, old rows without job). Both suites skip
   the tag until their step lifts it.
2. **Classification.** `JobCode` in `ScanCodes`. Tests: `VS-JOB-GLAS`, `vs+job+glas`, `VS-JOB-` and
   `VS-JOB` and `VS-JOB-GL-AS` and an 11-character code as Unknown, `VS-JOB-9X` as Unknown (must begin
   with a letter); every existing classification test unchanged.
3. **Setting.** `JobCardMode`, JSON with fallback, Opsætning drop-down shown for Session only.
   Tests: old file reads `Off`, unknown reads `Off`, saved `Off` when not Session.
4. **Rows.** `ScanEventKind.Job`, the optional `Job` column, `ToValues`, `TryFromValues`, `ScanJson`.
   Tests: Enkel and job-less Session rows identical to today's, round trips, the column created on
   connect against `FakeOptiCloud`.
5. **Job list.** `JobList`, `job-list.json`, refresh rules. Tests: no list, list read, offline from
   file, no file and offline, unknown code triggers one re-read within 30 s, inactive job.
6. **Engine.** `SetJob`, rows carry the job, `job-state.json`, `SessionWorkflow` routing, ready
   elements started on the current job, shift end clears it. Tests: every cell of §6.2 and every row
   of §6.3 that is in the engine.
7. **Replay.** Chains over Job switches, the job of elements in progress, `DayReport` by chain. Lift
   the vector tag. Tests: restart while running after a switch, while paused after a switch.
8. **Screen and OptiPeople.** The band, flashes, Opsætning, `DemoScanner`; `MachineOrders` tests (a
   switch sends nothing, the last scanned in stays last).
9. **Job list in the portal.** `updateRow` on `OptiCloudLists`, `job-cards.ts`, the Jobkort section of
   Kommandokort with printing, `config.jobs` and its sync. Tests: code rules, suggested code, unique
   against inactive jobs, delete only when never booked (else deactivate), mirror written.
10. **Raw scans.** Migration `raw.scans.job`, `toRawScan`, `Scan.job`, `"Job"` in `parseScanEvent`.
    Tests: every row kind of §7.2, old rows.
11. **Pairing.** `core.station_intervals.job`, `start_event`/`end_event` `job`, Job continues the
    visit, `rpt.station_type_distribution` by visit, `DERIVE_VERSION`. Lift the vector tag in
    `pairing.test.ts`. Tests: the vectors; a switch is one visit; counts unchanged by a switch.
12. **Time per job.** `by_job` in `deriveStationDay`, `rpt.station_job_performance`, order detail.
    Tests: a day with a switch at a station with "Max i gang" 3 (split time per job sums to the
    station's split time), "Uden job".
13. **Pages and chat.** Station page, order detail, chat tools and prompt.
14. **Docs and rollout.** `apps/station/README.md` (Jobkort), `read-model.md`, `reports.md`,
    `opticloud-scans.md` final. Make the real job list with Ventisol, print, set Jobkort on one
    station, watch a day.

## 12. Test plan

- **Unit, station app**: steps 2 to 8. Every existing test stays green with Jobkort `Off`: that is
  the proof Enkel and plain Session are unchanged.
- **Unit, portal**: steps 9 to 13. Existing tests green on rows without `Job`.
- **Shared vectors**: the `jobs` cases run in both suites, so the screen and the portal agree on the
  job of every pass.
- **Against FakeOptiCloud**: a scan PC and a viewer. GLAS, three elements, START, FUG, one element
  out, PAUSE, BESL, START, HOLD. Check the rows in `/fake/state` (Out and In pairs at each switch, the
  job on each), the viewer's band, the machine's order (not touched by the switch), a restart after
  BESL during the pause (job and paused set come back).
- **Offline**: delete the network after a list read; job cards still work; delete `job-list.json`
  too: refused with `Joblisten er ikke hentet`; network back: works within one read.
- **Old readers**: the last released station app as a viewer against the same data: right times,
  no error. The portal before step 10 synced against it: right times, one visit per element.
- **Portal**: add, rename, deactivate a job on Kommandokort in fixture mode; the station (against
  FakeOptiCloud with the same list) shows the new name and refuses the deactivated card.
- **Scanners**: print a sheet of job cards; scan with an LI3678 in COM port mode and in keyboard mode
  on a Danish layout (`VS+JOB+GLAS`).
- **Floor**: one station with Jobkort for a day with Ventisol. Compare the portal's time per job with
  the operator's own account of the day.
