# Optipeople Collector — Schirmer BAZ, Ventisol

**Status (2026-11-25): installed and running as the Windows service `OptipeopleCollector`.**

A small read-only program on the Schirmer line PC that collects everything related to order start and stop
from the machine's own logs and stores it locally as JSON. The purpose is a report on production time per
order, to be sent to Optipeople. Sending is **not built yet**: the user will decide between REST and MQTT.

## Rules for anyone (or any Claude session) working on this

- The service runs on a **live production PC**. All rules in `C:\Users\user\.claude\CLAUDE.md` apply.
- **Do not stop, restart, reconfigure or remove the service.** Service changes are blocked for Claude
  (`sc.exe`, `Stop-Service`, … are on the deny list) and need the user, in an elevated prompt.
- While the service runs, `bin\OptipeopleCollector.exe` is in use and cannot be replaced. Deploying a new
  build therefore needs the user to stop and start the service. Build new versions to a different file name.
- Only one collector can run at a time (global mutex). A second copy exits with
  "Another collector is already running", so `--once` / `--run-for` test runs do not work while the service runs.
- Checking on it is always fine and read-only: see "Checking that it works".
- The collector must stay read-only towards production: it may never write, lock, move or delete anything
  outside its own `data` folder, and never talk to the PLC or the machine network.

## What the user decided (2026-11-25)

- Report both per **lot/batch** and per **customer order**.
- Show both **elapsed** and **active** time; gaps over **10 minutes** count as idle.
- Local storage as JSON, one file per day, **one month** kept; the first start back-filled one month.
- Customer names/references (`Kommission`) **are** included.
- Rust was preferred, but **C# on .NET Framework 4.8** was chosen: nothing may be installed on this PC, and
  .NET 4.8 with its compiler is already part of Windows.

## Where things are

| Path | What |
|---|---|
| `C:\Users\user\.claude\optipeople-collector\src\*.cs` | Source (5 files, no external libraries) |
| `...\bin\OptipeopleCollector.exe` | The program the service runs |
| `...\bin\OptipeopleCollector.exe.config` | Settings (data folder, poll interval, idle limit, retention, paths) |
| `...\data\events\yyyy-MM-dd.jsonl` | Every event, one JSON object per line, one file per day |
| `...\data\daily\yyyy-MM-dd.json` | Per lot and per customer order for that day |
| `...\data\totals.json` | Per lot and per customer order over the whole kept window |
| `...\data\lots.json` | Cache: lot + part number -> bar, customer order, customer name |
| `...\data\state.json` | How far each source has been read |
| `...\data\collector.log` | The collector's own log (max 1 MB + one `.old`) |

Service: name `OptipeopleCollector`, display name "Optipeople Collector", automatic (delayed) start,
account LocalSystem, installed 2026-11-25 10:00:59 by the user.

## How an order looks on this machine

- **Lot / batch (`Los`)**: e.g. `260855_16112026_12_17_34` = batch number + time the file was generated.
  This is the unit the machine works with. Some lots have plain names (`SV HVID 16_49`, `ReCut468`).
- **Customer order (`Onr`)**: e.g. `58954`. One lot holds parts for several customer orders, and one
  customer order can be spread over several lots.
- **Order file**: XML such as `U49Schirm260855_58954.xml`, delivered on `V:\`, loaded by the operator.
  It lists bars (`Stabdaten`), parts (`Teiledaten`) and for each part the order number (second token of
  `Position`) and customer text (`Kommission`).

## Sources (all opened read-only with full sharing)

| Source | Gives |
|---|---|
| `C:\OrdnerTC\Server\BABcomm-P_LoadProdData.fbProdManager-.dat` + `BAB-...-bak\` | `bar_requested` (PLC asks for the next bar) |
| `C:\OrdnerTC\Server\PrintServerComm-Call_Printing.fbPrinting1-.dat` + `PrintServer-...-bak\` | `part_labelled` (label printed = part finished) |
| `C:\OrdnerTC\Server\ServerXML.dat` + `ServerXML-bak\` | `job_loaded`, `job_deleted` |
| Windows Application event log, provider `projNetSchirmer` | `lot_released`, `lot_cancelled`, `lot_finished`, `bar_released`, `bar_cancelled`, `bar_finished`, `profile_released/cancelled/finished`, `bar_done`, `auto_start`, `auto_stop`, `alarm` |
| `...\Projekt\OldLogfiles\EventLog_*.evtx` (daily exports) | The same event-log events for the back-fill and after downtime |
| `C:\OrdnerTC\Server\prog.bak\*.xml`, `...\Projekt\Prod\*.xml` | Order files: part -> bar, customer order, customer name |
| `V:\` and its sub-folders (only when run as the logged-in user) | Older order files; cached in `lots.json` |

The `.dat` logs are rotated by the Schirmer servers at about 640 KB into the `-bak` folders; the collector
follows that rotation. Repeated identical bar requests (the PLC sometimes floods thousands) are collapsed.

## How it works

1. Every 15 seconds it checks the three `.dat` logs for new complete lines and the live event log for new
   `projNetSchirmer` events. Once a minute it looks for new order files, every 10 minutes for new event-log exports.
2. Each line/event becomes one normalised event and is appended to that day's `events\*.jsonl`.
   Duplicates (same event from two sources, or after a restart) are dropped.
3. When something new arrived, `daily\*.json` and `totals.json` are recalculated and rewritten
   (atomically, and only when the content changed).
4. Once a day, its own daily files older than 31 days are removed.
5. On start it reloads its stored events and continues from the positions in `state.json`, so downtime is
   caught up automatically as long as the source logs still hold the data.

It runs at idle process priority. Measured: back-fill of one month in about 5 s; in service about 1 s of
CPU in the first five minutes and around 60 MB of memory.

## Time definitions

- **Production events** = bar requested, bar done, part labelled.
- **Elapsed** = from the start of the first credited work to the last production event.
- **Active** = the time between two consecutive production events (across all lots) is credited to the lot
  of the later event; a gap longer than `IdleLimitMinutes` (10) is idle and credited to nobody.
- **Per customer order** = time ending in a part label goes to that part's order; time ending in a bar event
  is shared between the orders with parts on that bar, by number of parts. Active never exceeds elapsed, and
  the orders' active time adds up to their lot's.
- `releasedAt` / `finishedAt` are the operator's release and "finished" actions from the HMI. "Finished" is
  pressed manually and rarely, so the last label is the dependable end time.

## JSON formats

Event line (`events\*.jsonl`); fields that do not apply are left out:

    {"ts":"2026-11-25T09:44:32.790+01:00","type":"part_labelled","lot":"260855_16112026_12_17_34","part":43,"order":"58942","source":"print"}

Fields: `ts` (local time with offset), `type`, `lot`, `bar`, `part`, `profile`, `order`, `file`, `text`, `source`.

`daily\yyyy-MM-dd.json`:

    { "schema": "optipeople.schirmer.daily/1", "machine": "...", "date": "...", "idleLimitMinutes": 10,
      "machineDay": { "firstProductionEvent", "lastProductionEvent", "activeSeconds", "barsDone",
                      "partsLabelled", "alarms", "automaticStarts", "automaticStops" },
      "lots": [ { "lot", "batch", "start", "end", "elapsedSeconds", "activeSeconds", "barsRequested",
                  "barsDone", "partsLabelled",
                  "orders": [ { "order", "commission", "start", "end", "elapsedSeconds", "activeSeconds",
                                "partsPlanned", "partsLabelled" } ] } ] }

`totals.json` (whole window):

    { "schema": "optipeople.schirmer.totals/1", "machine", "generatedAt", "windowFrom", "windowTo", "idleLimitMinutes",
      "lots":   [ { "lot", "batch", "file", "releasedAt", "finishedAt", "start", "end", "elapsedSeconds",
                    "activeSeconds", "daysActive", "barsPlanned", "barsRequested", "barsDone",
                    "partsPlanned", "partsLabelled", "orders": [ ...as above... ] } ],
      "orders": [ { "order", "commission", "start", "end", "elapsedSeconds", "activeSeconds",
                    "partsPlanned", "partsLabelled", "lots": [ ... ] } ] }

`"order": null` inside a lot means time or parts that could not be tied to a customer order.

## Checking that it works (read-only)

    Get-CimInstance Win32_Service -Filter "Name='OptipeopleCollector'" | Select-Object State,StartMode,ProcessId
    Get-Content C:\Users\user\.claude\optipeople-collector\data\collector.log -Tail 10
    Get-Content C:\Users\user\.claude\optipeople-collector\data\events\<today>.jsonl -Tail 5
    Get-Content "C:\OrdnerTC\Server\PrintServerComm-Call_Printing.fbPrinting1-.dat" -Tail 2

Healthy = service `Running`, no "Poll failed" / "Source ... failed" lines in the log, and the newest stored
event is within about 15 seconds of the newest line in the Schirmer logs while the machine is producing.

## Known limitations

- Explicit release / cancel / finished / bar-done events only exist in the event log. Its daily exports go
  back about a month, and the live log is a 20 MB ring: on 2026-11-24 a burst of repeated bar requests pushed
  out 06:56–13:56, so those events are missing for that period (bar requests and labels are not affected).
- The parsed HMI texts are Danish (`Frigivelse`, `Annullering`, `Færdig`, `Partier`, `Stave`, `Profiler`).
  If the HMI language changes, those events arrive as `prod_enable_other` with the raw text.
- Lots with a reused plain name (e.g. `SP48_HVID_GRÅ_08_21_13`) can have several file versions with different
  part numbering; their parts may end up without a customer order.
- `partsPlanned` / `barsPlanned` come from the order file and can differ slightly from what the machine ran.
- As a service (LocalSystem) it cannot see the mapped `V:` drive. New order files come from `prog.bak`;
  older ones were cached in `lots.json` during the test runs as the logged-in user.
- Lots are run interleaved and over several days; elapsed time therefore includes waiting. Use active time
  for "machine time spent".

## Building, testing, installing

Build (in-box compiler, nothing to install; use another output name while the service is running):

    C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:exe /optimize+ /codepage:65001 /out:bin\OptipeopleCollector.exe /r:System.dll /r:System.Core.dll /r:System.Configuration.dll /r:System.ServiceProcess.dll /r:System.Xml.dll /r:System.Web.Extensions.dll src\*.cs

Console runs (only when the service is not running):

    bin\OptipeopleCollector.exe --once          catch up once and exit
    bin\OptipeopleCollector.exe --run-for=120   run the normal loop for 120 s, then stop
    bin\OptipeopleCollector.exe                 run until Ctrl+C

How the service was installed (by the user, in an administrator PowerShell):

    sc.exe create OptipeopleCollector binPath= "C:\Users\user\.claude\optipeople-collector\bin\OptipeopleCollector.exe" start= delayed-auto DisplayName= "Optipeople Collector"
    sc.exe start OptipeopleCollector

## Retention and safety built into the program

- Removes only its own files named `yyyy-MM-dd.json(l)` in `data\events` and `data\daily`, older than `RetentionDays`.
- Refuses to start if `DataDir` points into `C:\OrdnerTC`, `C:\TwinCAT`, `C:\Windows`, `Program Files`,
  `C:\ProgramData`, `D:`, `V:`, a network path or a drive root.
- A failure in one source never stops the others, and a failed poll never ends the service.

## Update 2026-11-25 13:15 — sender built

Sending is now built as a **separate program** in `sender\`. Read `sender\README.md` first: it has the
decisions, the OptiCloud ids, the test status and what is still open. The sections below about "next step"
and "open questions" are answered there. The collector was not changed.

## Handoff — where we are and what comes next (written 2026-11-25 11:55)

**Done and verified**
- Investigation, collector, one-month back-fill, real-time collection, customer names, documentation.
- Service health at 11:54 after 1 h 53 min of running: `Running`, 5.1 s CPU in total, 62 MB memory, no
  problem lines in `collector.log`, newest Schirmer label stored within seconds, 708 events today,
  23 daily files (2026-10-26 .. 2026-11-25).
- Not yet observed: behaviour across a PC restart (automatic delayed start + catch-up) and the daily
  retention run. Worth a look the first morning after a restart.

**Next step: send the data to Optipeople**
- The user has the relevant context (REST or MQTT, endpoint, credentials, payload expectations) and will
  give it at the start of the next session. Ask for it; do not guess endpoints or formats.
- Nothing is sent anywhere today. The collector has no network code at all.

**Things the next session must know before building the sender**
- Deploying any new build needs the user: the running exe is locked, the service must be stopped and
  started, and that is blocked for Claude (`sc.exe`, `Stop-Service`, `Start-Service` are denied; the session is
  not elevated). Plan the work so the user has to do this once: build to another file name, test, then
  hand over exact commands for an administrator PowerShell.
- A second collector cannot run next to the service (global mutex `Global\OptipeopleCollector`), so a new
  build cannot be test-run with the normal options while the service runs. Options: give the sender its own
  test mode that only reads `data\` and does not take the mutex, or make it a separate small program.
- Only the tools already on this PC may be used: .NET Framework 4.8 and the in-box C# 5 compiler
  (`csc.exe`): no string interpolation, no `?.`, no NuGet. HTTP is available in the framework
  (`System.Net.Http`, TLS 1.2 must be enabled explicitly via `ServicePointManager.SecurityProtocol`).
  There is no MQTT client in the framework; MQTT would mean writing a minimal client or bringing in a
  library file, which the user must approve.
- Network: the company network is adapter `X113_Frei` (192.168.10.80, gateway 192.168.10.1). The other
  adapters are EtherCAT, the steel-length unit and the label printer: never send anything there. Outbound
  web requests from a Claude session are "ask"-gated; firewall and network settings must not be changed.
- The service runs as LocalSystem: it has no user profile settings, no mapped drives, and uses the machine's
  proxy settings (if any).
- Sending must never be able to disturb collection or production: separate thread, timeouts, bounded retries
  with back-off, no unbounded memory queue, and no error path that ends the service.
- Suggested shape (not decided): keep a "sent up to" cursor per stream in the data folder, send new event
  lines in small batches plus the changed `daily` / `totals` documents, and resend after downtime from the
  cursor. Events have no id field yet; the natural key is `ts + type + lot + bar + part` (see `Ev.Key()`).
- Secrets (API keys, MQTT passwords) belong in the `.exe.config` or a separate file in the collector
  folder, never in source or in this README.
- Customer names are in the data (`commission`); the user approved collecting and sending them.

**Open questions for the user**
- REST or MQTT, and the endpoint/credentials/payload format.
- Send raw events, the per-day summaries, the totals, or a combination; and how often.
- Whether the collector should stay under `C:\Users\user\.claude\` or move to a permanent folder (a move
  also needs the user to re-point the service).
