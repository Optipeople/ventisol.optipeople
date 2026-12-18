# Optipeople Sender — Schirmer BAZ, Ventisol

**Status (2026-11-25 14:35): sending live as the Windows service `OptipeopleSender` (automatic delayed start,
LocalSystem), installed and started by the user 2026-11-25 14:33:49. `SendEnabled` is `true`.
Do not stop, restart, reconfigure or remove it; the same rules as for the collector apply.**

Verified at 14:35 as a service: connected to the hub, heartbeat registered in OptiCloud, continued from where
the console run stopped with nothing waiting, idle priority, 47 MB. As a service it knows 120 lots from the
local order files (the share is not reachable), which covers new lots.
`bin\OptipeopleSender.old2.exe` is the second build, also left over and unused.

Back-fill result (2026-11-25):
- 2026-10-26 was sent at one IoT message per 5 s: complete in OptiCloud (Snit 517, lot 103).
- 2026-10-27 .. 2026-11-25 13:34 was sent as a burst at one message per 250 ms, approved by the user. OptiCloud
  acknowledged every message but about 16 % of the counts never arrived (Snit 6,992 of 8,340; 17 of 22 days short).
  Order starts and states in that burst are probably incomplete too. **Do not send faster than 5 s again.**
- The user decided to leave the historical gap for later. Open options: resend with the same timestamps
  (may double the counts that did arrive; test one day first, e.g. 2026-11-13: 116 of 220) or have the period
  cleared in OptiCloud and resend. The sender has no resend mode; a resend needs a separate state folder.
- All list rows arrived (none refused). `MinSendIntervalMs` is back at 5000 in the config.
- `bin\OptipeopleSender.old.exe` is the first build, left over from swapping builds; not used.

A second small program next to the collector. It only **reads** the collector's `data\` folder (and the order
XML files) and sends to OptiCloud. It writes only in `sender\data\`. All rules in
`C:\Users\user\.claude\CLAUDE.md` and in the collector README apply. The collector itself was not changed.

Arrival check 2026-11-25 14:39 (collector vs OptiCloud `ExternalGetUnitsProduced`, counter Snit):
- From about 14:20 on, every window matches exactly. Heartbeats arrive every 10 minutes. List rows complete.
- 13:35 to about 14:15 today is also short in OptiCloud (12 of 55 parts) although it was sent at normal live pace
  and acknowledged; it directly follows the burst (13:35-13:42), so OptiCloud probably kept dropping for a while. Unconfirmed.
- `ExternalGetUnitsProduced` takes `from`/`to` as **local time** (a `Z` is ignored): UTC windows come out one hour late.
- This PC's clock is **239 s ahead** of the OptiCloud server (HTTP Date header). Live entries therefore arrive
  dated about 3 minutes in the future; OptiCloud accepts them, but everything is stamped 4 minutes late versus real
  time. The clock must not be changed by Claude (production PC rule); raised with the user.

## What it sends (decided with the user 2026-11-25)

| Data | Channel | Detail |
|---|---|---|
| Order on the machine | IoT Hub `BatchSetting` / `startBatch` | **The lot is the order.** `name` = full lot name. Sent when a labelled part belongs to another lot than the previous one. |
| Counter `Snit` | IoT Hub `PartCounter` | +1 per labelled part |
| Counter `lot` | IoT Hub `PartCounter` | +1 per bar (Stav), counted when the bar's first part is labelled |
| Running / stopped | IoT Hub `MachineState` | `Runtime` at the first production event after a gap, `Downtime` back-dated to 1 s after the last event when the gap exceeds 10 minutes |
| Heartbeat | IoT Hub `Heartbeat` | at connect and every 10 minutes |
| One row per finished part | External API upsert into list `VentisolSchirmerParts` | key `PartId` = lot + `#` + part number |

- OptiCloud machine "Schirmer" `ef5f0f3c-baa6-45ec-aa00-08d85ecb2d4c`, device `OM01320`, account Ventisol A/S.
- List `VentisolSchirmerParts`, id `8382c7b5-08de-459d-b84d-96775211af4b`, created 2026-11-25 with the service account.
  Columns: PartId (key), Barcode, ElementBarcode, OrderNo, Commission, Lot, Batch, BarNo, PartNo, LengthMm, LabelTime (UTC), MachineId.
- `ElementBarcode` = first 12 digits of the 14-digit part barcode = the element barcode the stations scan
  (`VentisolScans.Barcode`). This lets the portal join Schirmer parts to station scans.
- Why the order follows labels and not bar requests: the machine asks for the next lot's bars while parts of
  the previous lot are still being labelled. Following bar requests gave about 50 order switches a day; following
  labels gives about 7.
- Counts are summed per 5 s slot (`BucketSeconds`) and per lot; two entries of one counter are always at least 1 s apart.
- An event is prepared once it is 20 s old (`SettleSeconds`), so the collector (polls every 15 s) has stored it.
  Preparation looks every 1 s when idle. Lag from a label to its IoT message is about 21 to 31 s:
  20 s settle, up to 5 s to the end of its slot, up to 1 s tick, up to 5 s for the next send slot.
  Until 2026-12-18 it was 45 s settle, 30 s slots and a 10 s tick (about 45 to 90 s).
- Only bar requests and part labels later than what was already prepared are used. An event the collector adds
  later with an older time is not sent (rare; avoids double counting).

## Where things are

| Path | What |
|---|---|
| `sender\src\*.cs` (+ `..\src\Model.cs` from the collector) | Source, no external libraries; own minimal MQTT 3.1.1 publisher |
| `sender\bin\OptipeopleSender.exe` | The program |
| `sender\bin\OptipeopleSender.exe.config` | Settings **and the secrets** (device connection string, External API access code) |
| `sender\data\outbox.jsonl` | Prepared but not yet confirmed entries and rows |
| `sender\data\sent.json` | Last confirmed sequence number per channel |
| `sender\data\state.json` | Back-fill start and how far events were prepared |
| `sender\data\dead.jsonl` | Rows OptiCloud refused three times |
| `sender\data\sender.log` | Its own log |
| `sender\data\dryrun\preview-*.jsonl` | Output of `--dry-run` |

The service-account login is **not** stored anywhere; it was only used once to create the list.

## Settings that matter

- `SendEnabled` — master switch, `false` = prepare and send nothing.
- `BackfillFrom` — empty = from the oldest stored event (2026-10-26).
- `HoldAfter` — prepare and send nothing after this local time. Used to send one day first and check it in the portal.
- `OrderXmlSeedDirs` — the Ventisol share by UNC path. Reachable as the logged-in user, **not** as a service
  (LocalSystem). Older lots get their barcode only when the back-fill runs as the logged-in user. New lots
  come from `prog.bak`, which the service can read.

## Running

    sender\bin\OptipeopleSender.exe --dry-run      prepare everything, write previews, send nothing
    sender\bin\OptipeopleSender.exe                run in a console until Ctrl+C
    sender\bin\OptipeopleSender.exe --run-for=600  run for 600 s, then stop cleanly

Only one sender runs at a time (mutex `Global\OptipeopleSender`). Console and service use the same state
folder, so a back-fill started in a console is continued by the service.

Build (other output name if the exe is in use):

    C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:exe /optimize+ /codepage:65001 /out:sender\bin\OptipeopleSender.exe /r:System.dll /r:System.Core.dll /r:System.Configuration.dll /r:System.ServiceProcess.dll /r:System.Xml.dll /r:System.Web.Extensions.dll src\Model.cs sender\src\*.cs

Service install (by the user, administrator PowerShell; not done yet):

    sc.exe create OptipeopleSender binPath= "C:\Users\user\.claude\optipeople-collector\sender\bin\OptipeopleSender.exe" start= delayed-auto DisplayName= "Optipeople Sender"
    sc.exe start OptipeopleSender

## Tested / not tested (2026-11-25)

- Dry run over 2026-10-26 .. 2026-11-25: 161 order starts, 263 state changes, 8340 parts, 1700 bars,
  505 IoT messages (about 42 min at one per 5 s), 8340 rows (about 2 h 20 min at one per second), 95 rows without barcode.
- Row upsert: one real row sent twice, one row in the list. Works.
- **Not tested: the MQTT connection** (TLS to `IotHubProdOptipeople.azure-devices.net:8883`, login, publish).
- Not tested: the main loop against the real services, restart in the middle of sending, running as a service.

## Open points

- OptiCloud docs do not confirm that back-dated counts are booked to the order running at event time, nor a
  maximum age for back-dated messages. Plan: send 2026-10-26 only (`HoldAfter=2026-10-27`), check in the portal, then the rest.
- The device last had activity on 2026-10-26 10:01; data may already exist for that morning.
- During the back-fill the portal shows old lots as the current order.
- Each return to a lot starts a new run of that order in OptiCloud.
