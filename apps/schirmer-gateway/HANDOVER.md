# Handover — Optipeople data collection for the Schirmer BAZ at Ventisol

Written 2026-11-25. This is the delivery report for the work done on the Schirmer line PC on that day.
It describes what was built, what runs today, how it was verified, what is known to be wrong or untested,
and how to change it later. The two READMEs hold the technical detail; this report is the overview.

## 1. Result in one paragraph

The Schirmer BAZ line PC at Ventisol now reports its production to OptiCloud by itself. Two small Windows
services run on the PC: the **collector** reads the machine's own log files (read-only) and stores order
start/stop and production data locally; the **sender** sends that data to OptiCloud. Since 2026-11-25 14:20
the numbers in OptiCloud match the machine exactly. Nothing was installed on the PC, no production file or
setting was changed, and production was never interrupted.

## 2. What runs on the PC

| | Collector | Sender |
|---|---|---|
| Windows service | `OptipeopleCollector` | `OptipeopleSender` |
| Running since | 2026-11-25 10:00:59 | 2026-11-25 14:33:49 |
| Start type / account | automatic (delayed), LocalSystem | automatic (delayed), LocalSystem |
| Program | `bin\OptipeopleCollector.exe` | `sender\bin\OptipeopleSender.exe` |
| Reads | Schirmer log files, Windows event log, order XML files | the collector's `data\` folder, order XML files |
| Writes | only `data\` | only `sender\data\` |
| Network | none | Azure IoT Hub (MQTT/TLS, port 8883) and the OptiCloud External API (HTTPS) |
| Documentation | `README.md` | `sender\README.md` |

Everything lives in `C:\Users\user\.claude\optipeople-collector\`. Both programs are C# on .NET Framework 4.8,
built with the compiler that is part of Windows, with no external libraries. Both run at idle priority
(measured: about 50–60 MB memory each, a few seconds of CPU per hour).

## 3. Data flow

    Schirmer BAZ logs (.dat), Windows event log, order XML files      (read-only, shared access)
            |
            v
    OptipeopleCollector  ->  data\events\yyyy-MM-dd.jsonl   one line per machine event
                             data\daily\, data\totals.json   time per lot and per customer order
            |
            v
    OptipeopleSender     ->  sender\data\outbox.jsonl        prepared, not yet confirmed
            |
            +--> Azure IoT Hub, device OM01320  -> OptiCloud machine "Schirmer"
            |        order start (lot), Runtime/Downtime, counters Snit and lot, heartbeat
            +--> OptiCloud External API         -> list VentisolSchirmerParts, one row per finished part

## 4. What OptiCloud receives

| Data | How | Rule |
|---|---|---|
| Order on the machine | IoT `BatchSetting` / `startBatch` | The **lot** (`Los`) is the order. Sent when a labelled part belongs to another lot than the previous one. |
| Counter `Snit` | IoT `PartCounter` | +1 per labelled part (a finished, cut frame piece). |
| Counter `lot` | IoT `PartCounter` | +1 per bar (`Stav`), counted when the bar's first part is labelled. |
| Running / stopped | IoT `MachineState` | `Runtime` at the first production event after a gap; `Downtime`, back-dated to 1 s after the last event, when the gap exceeds 10 minutes. |
| Heartbeat | IoT `Heartbeat` | At connect and every 10 minutes. |
| Finished parts | External API upsert | One row per labelled part in the list `VentisolSchirmerParts`. |

OptiCloud identifiers (account Ventisol A/S, `4ce03c38-8273-478a-9bcc-08d85eca379b`):

- Machine "Schirmer": `ef5f0f3c-baa6-45ec-aa00-08d85ecb2d4c`, factory "Ventisol - Vrå" `7d8f4bec-dfce-4a89-efc2-08d85ecac2d3`
- IoT device: `OM01320` on `IotHubProdOptipeople.azure-devices.net`
- List `VentisolSchirmerParts`: `8382c7b5-08de-459d-b84d-96775211af4b`
  (columns: PartId = key, Barcode, ElementBarcode, OrderNo, Commission, Lot, Batch, BarNo, PartNo, LengthMm, LabelTime in UTC, MachineId)

`ElementBarcode` is the first 12 digits of the Schirmer's 14-digit part barcode. It is the same barcode the
Ventisol scan stations write to the list `VentisolScans`, so Schirmer parts can be joined to station scans
per window element and per customer order.

## 5. Decisions and why

| Decision | Reason |
|---|---|
| C# on .NET Framework 4.8, no libraries | Nothing may be installed on the production PC; the framework and its compiler are part of Windows. |
| Collector and sender are two programs | The sender could be built and tested against live data without stopping the collector, and a sender fault cannot stop collection. |
| The lot is the OptiCloud order | OptiCloud allows one order per machine at a time. The Schirmer finishes about one part a minute for many customer orders mixed together; the lot is the unit the machine actually works on. |
| Per-customer-order data goes to a list | It does not fit the one-order-at-a-time model; a list row per part can be joined to the station scans. |
| The order follows labels, not bar requests | The machine requests the next lot's bars while the previous lot's parts are still being labelled. Following bar requests gave about 50 order switches a day; following labels gives about 7. |
| Own minimal MQTT publisher instead of the Azure SDK | The SDK would mean bringing a dozen library files onto the PC; publishing needs only connect, publish, acknowledge. |
| IoT Hub for machine data, External API for rows | IoT Hub takes the event's own timestamp; the External API row upsert is safe to repeat. The main REST API stamps server time and is not safe to repeat. |
| Customer names (`Kommission`) are included | Approved by the user. |

## 6. What was done, in order (2026-11-25)

1. Read-only investigation of the PC and the Schirmer logs; rules and context written down (`CLAUDE.md`, `production-context.md`).
2. Collector built, one month back-filled from the logs, installed as a service by the user (10:00).
3. Integration documentation read (`Optipeople/optipeople.integrations`, `Optipeople/ventisol.optipeople`); existing OptiCloud setup read through the External API.
4. Sender built; dry run over the stored month; order-switching rule corrected after the dry run.
5. List `VentisolSchirmerParts` created with the Ventisol service account (login used once, not stored).
6. First day (2026-10-26) sent at the default pace and verified in OptiCloud: exact match.
7. Rest of the month sent as a burst, at the user's request. Result: data loss, see section 8.
8. Sender installed as a service by the user; a defect found and fixed (a service whose work had ended still showed "Running"); service restarted by the user with the fixed build (14:33).
9. Live arrival verified against the collector (14:39).

## 7. Verification

| Check | Result |
|---|---|
| 2026-10-26 sent at one message per 5 s | OptiCloud: Snit 517, lot 103 — equal to the collector. Hourly distribution equal (after allowing for the read API's local-time windows). |
| Row upsert sent twice | One row in the list; repeating is safe. |
| Live data from 14:20 on 2026-11-25 | Every checked window equal: 10/10, 2/2, 6/6, 2/2 parts. |
| Heartbeats | Registered every 10 minutes. |
| List rows for the whole month | All sent, none refused. |
| Sender as a service | Connected, continued from where the console run stopped, nothing waiting. |
| Collector health | Running throughout; newest event always within seconds of the machine. |

## 8. Known issues and open points

1. **Historical data is incomplete in OptiCloud.** 2026-10-27 up to about 14:15 on 2026-11-25 was sent as a
   burst (one IoT message per 250 ms instead of per 5 s) or directly after it. OptiCloud acknowledged every
   message, but about 16 % of the counts did not arrive (Snit 6,992 of 8,340; 17 of 22 days short), and order
   starts and states from that period are probably incomplete too. The user decided this is not important.
   The list rows are complete for the whole period. **Lesson: never send faster than one message per 5 s per
   device, also not once.**
2. **The PC clock is 239 s ahead** of the OptiCloud server. Everything from this machine is stamped about
   4 minutes later than it happened. Correcting the clock is a production PC setting and was not touched.
3. **Not observed yet:** behaviour of both services across a PC restart, the collector's daily retention run,
   a longer network outage, and renewal of the IoT access token after 24 hours (the sender reconnects by itself).
4. **Barcodes as a service:** the Ventisol share is not reachable for a service. New lots get their barcode
   from the local order-file copies (`C:\OrdnerTC\Server\prog.bak`). If a lot's file is not there, its rows are
   sent without barcode.
5. **Each return to a lot starts a new run of that order in OptiCloud** (about 7 a day).
6. **Leftover files:** `sender\bin\OptipeopleSender.old.exe` and `OptipeopleSender.old2.exe` are earlier
   builds, unused. Deleting is blocked for Claude on this PC.
7. **Late events:** an event the collector adds later with an older timestamp is not sent to IoT Hub (rare;
   chosen to avoid double counting).
8. **Local retention:** the collector keeps 31 days. OptiCloud holds the history from now on.
9. OptiCloud's integration documentation was a first version, not yet reviewed by the backend team. Findings
   from this work that it does not state: the burst behaviour above, and that
   `ExternalGetUnitsProduced` takes `from`/`to` as local time.

## 9. Operating it

Checking is always read-only and allowed:

    Get-CimInstance Win32_Service -Filter "Name='OptipeopleCollector' OR Name='OptipeopleSender'" | Select-Object Name,State,StartMode
    Get-Content C:\Users\user\.claude\optipeople-collector\data\collector.log -Tail 10
    Get-Content C:\Users\user\.claude\optipeople-collector\sender\data\sender.log -Tail 10
    Get-Content C:\Users\user\.claude\optipeople-collector\sender\data\sent.json

Healthy means: both services `Running`; no "Poll failed", "IoT Hub:" or "List row not accepted" lines repeating
in the logs; the sender log shows a "Status:" line every 30 minutes with nothing or little waiting.

If the sender cannot reach OptiCloud it keeps everything in its outbox and sends it when the connection is
back, at the normal pace. If the PC was off, the collector catches up from the Schirmer logs and the sender
follows. Rows that OptiCloud refuses three times are set aside in `sender\data\dead.jsonl`.

## 10. Changing it

- **Rules first:** `C:\Users\user\.claude\CLAUDE.md` applies to every change. Claude may not stop, start or
  change services; the user does that in an administrator PowerShell.
- **Settings** are in the two `.exe.config` files and are read at start, so a change needs a service restart by the user.
- **New build:** the running exe is in use. Build to another file name, then rename the old exe and the new
  one into place (renaming a running exe works and stops nothing), then the user restarts the service.
  Build commands are in both READMEs.
- **Testing the sender safely:** `OptipeopleSender.exe --dry-run` prepares everything into
  `sender\data\dryrun\` and sends nothing. `HoldAfter` in the config limits real sending to a period.
- **Secrets** (IoT device connection string, External API access code) are only in
  `sender\bin\OptipeopleSender.exe.config`. The Ventisol service-account password is stored nowhere.

## 11. Contents of the delivery zip

| Path in the zip | What |
|---|---|
| `HANDOVER.md` | This report |
| `CLAUDE-RULES-TEMPLATE.md` | Rules, settings and working method, generalised for the next machine |
| `claude-config\` | The actual `CLAUDE.md`, `production-context.md` and `settings.json` used on this PC |
| `optipeople-collector\` | The whole project: source, programs, configs, READMEs, and the data folders as they were at packing time |

In the zip, the secrets in `OptipeopleSender.exe.config` are replaced by placeholders. The data folders
contain customer names and references (`Kommission`).
