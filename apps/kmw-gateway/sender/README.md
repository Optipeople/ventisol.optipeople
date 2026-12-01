# Optipeople KMW Sender

Status (2026-12-01): built and self-tested on the dev PC (fake clock, fake hub and fake API; no network). Never run
against OptiCloud, not installed anywhere. The lists and the device still have to be created in OptiCloud.

The second program of the KMW gateway (see `../README.md`, including "Live check 2026-12-01", which wins over the
earlier text). It **only reads** the collector's data folder (`events\*.jsonl`, `parts.json`) and writes only in its
own folder `sender\data\`. Same pattern as the Schirmer sender (`apps/schirmer-gateway/sender/`).

## What it sends

| Data | Channel | Rule |
|---|---|---|
| `Heartbeat` | IoT Hub | at every (re)connect and every `HeartbeatMinutes` (10) |
| `MachineState` `Runtime` / `Downtime` | IoT Hub | Runtime = an `AutoStates` bit true (`DB_Allgemein.Betriebsart_Anlage.Automatik.Status.Aktiv`) and no `FaultStates` bit true (`DB_Status.{Gesamt,Uebergabe,Fahrwagen,Puffer,Ausgabe}.Stoerung`). `Bereit` is not used. Evaluated once per group of events with the same time; sent only on change. |
| `PartCounter` `Ind` | IoT Hub | +1 when a part enters the buffer the first time (not for parts already there at the collector's start) |
| `PartCounter` `Ud` | IoT Hub | +1 when a part **arrives** at a station (station slots are never cleared) |
| `PartCounter` `Element` | IoT Hub | increase of the PLC total `Stueckzahl_Vollstaendiges Element_Gesamt` (`counter` events) |
| `PartCounter` `Einzel` | IoT Hub | increase of the PLC total `Stueckzahl_Einzelelement_Gesamt` |
| one row per part | External API upsert, list `VentisolKmwParts`, key `PartKey` | on every change (once per event group) and every `RefreshMinutes` (15) while the part is in the buffer |
| one row per 5 min | External API upsert, list `VentisolKmwBuffer`, key `Time` | `SnapshotMinutes` (5), UTC slots |

PLC totals: the first value seen, a decrease, or a jump above `MaxCounterDelta` (1000) only sets the baseline.
Counts are summed per `BucketSeconds` (30) slot; two entries of one counter are always at least 1 s apart.
IoT entries of the same type are grouped (up to `MaxEntriesPerMessage`), **never more than one message per 5 s**
(`MinSendIntervalMs`, floor 5000 enforced in code), also across a restart (the first message, a heartbeat, goes out
5 s after start). Rows: one per `RowIntervalMs` (1000).

### VentisolKmwParts columns

| Column | Type | How |
|---|---|---|
| `PartKey` (key) | String | `ScanId` + `@` + first-seen PC local time `yyyyMMddHHmmss` (not clock-corrected, so it never changes) |
| `ScanId` | String | `scan` |
| `ElementBarcode` | String | first 12 digits of a 14-digit all-digit Scan_ID, else empty |
| `ElementId` | String | `element` (Element_ID as read) |
| `OrderNo`, `OrderPos` | Int | `order` / `pos` (Auftrag / Auftrag_Position), empty when not a number. Never parsed from Element_ID or Scan_ID |
| `Function` | Int | `func` |
| `PartType` | String | `PartTypeMap` (default 100/801 Frame, 200/802 Sash), else `Unknown` |
| `HeightMm`, `WidthMm` | Int | `h`, `w` as read |
| `Status` | String | from the location: `infeed` Infeed, `carriage:N`/`bcarriage:N` Carriage, `buffer:F.P` Buffer, `station:S.P` Station, after `part_gone` Gone |
| `Location` | String | current location; for a gone part the last one before it went |
| `FirstSeen` | DateTime | time of `part_seen` |
| `EnteredBuffer` | DateTime | first move into a buffer slot; empty when the part was already in the buffer at start |
| `ElementComplete` | DateTime | `element_complete.time` (PLC time corrected by the collector) for the part's Element_ID |
| `LeftBuffer` | DateTime | first time seen outside the buffer after being in it |
| `ArrivedStation` | DateTime | first move into a station slot |
| `Station` | Int | S of `station:S.P` |
| `LeftLine` | DateTime | `part_gone` time. From a station this comes only when the slot is overwritten: "no later than" |
| `BufferMinutes` | Int | (now, or `LeftBuffer`) − `EnteredBuffer`, whole minutes. For a part already in the buffer at start: from `FirstSeen` (a lower bound) |
| `Path` | String | e.g. `infeed 23:40 > buffer:27.1 23:41 > bcarriage:1 12-02 00:20 > station:2.1 00:20 > gone 00:40` (PC local time, date added when it changes); a part already there at start begins with `(already in buffer at start) buffer:3.2` (or `(already on the line at start)`); more than 60 steps are shortened with `...` |
| `MachineId` | String | config |

### VentisolKmwBuffer columns

`Time` (key, String ISO UTC of the slot), `PercentOccupied` and `FreeCompartments` (Int, last `fill` event),
`Parts`, `Elements`, `Orders` (Int, distinct, parts with Status Buffer in the sender's model), `OldestPartMinutes`
(Int, largest BufferMinutes), `OldestOrderNo` (Int, its order), `PartsOver4h`, `PartsOver24h` (Int), `MachineId`.

All times are UTC ISO 8601 (`2026-12-01T22:41:00.000Z`). An unknown value is left out of the row
(`SendEmptyAsNull=true` sends null instead).

## PC clock

Windows time sync on the HMI PC does not work and nothing may be changed there. Once an hour (and at start) the
sender reads OptiCloud's HTTP `Date` (HEAD, then GET, to the root of the `ExternalBaseUrl` host, no credentials),
three times, and takes the median of server − PC. When that exceeds `ClockCorrectMinSeconds` (5) it is added to
every time sent from then on: IoT entry times, the message `time` and heartbeat times, the row time columns, the
times in `Path`, and the buffer slots (which stay on round 5 minutes of the corrected clock). It is logged hourly (a warning above `ClockWarnSeconds`, 60)
and kept in `state.json`, so it survives restarts and a failed reading keeps the last value. Units already in the
outbox keep the correction they were prepared with. `clock` events from the collector (PLC offset) are only logged.

## How it works

1. **Tail.** Reads `events\yyyy-MM-dd.jsonl` in seq order with shared access (the collector keeps appending), takes
   only complete lines, skips any seq it already had, moves to the next day's file once the current one is read to
   its end and the next exists. The collector picks the file by PC date at append time, so a PC clock set back across
   midnight makes it append to a day file already left: the last 3 files left (and a day file that appears before
   the current one while running) stay watched, and what is read from all of them is merged by seq. An unreadable
   line (the torn last line of a collector that crashed mid-write) is logged and skipped once. Position (file, byte
   offset, last seq, watched earlier files) is in `state.json`.
2. **Model.** `Generator` keeps every part on the line, the element-complete times, state bits, PLC totals, fill,
   the open counter slot and the next snapshot time; all of it is saved in `state.json`. A move/gone for a part the
   sender never saw a `part_seen` for takes its record from the collector's `parts.json` and is treated as "already
   there at start".
3. **Outbox.** Each prepare step appends its units plus a commit line to `outbox.jsonl` in one write, then saves
   `state.json` with that commit number. On start, units of a commit later than `state.json`'s (crash in between) and
   a half-written tail are dropped and prepared again from the same events; `sent.json` holds the last confirmed seq
   per channel, so nothing is lost or sent twice. Offline, everything waits and is sent at the normal pace later.
   A waiting row whose part has a newer waiting row is skipped (every row is complete). A row OptiCloud refuses
   three times with the same answer goes to `dead.jsonl`. 401/403/404/408/429/5xx and network errors are retried
   with back-off (5 s .. 120 s), never set aside. Preparing pauses while more than 20,000 units wait.
   **Own files busy** (antivirus, backup, disk full): a failed write of `outbox.jsonl`/`state.json` reloads the saved
   state; while that cannot be read, nothing is prepared (tried again after 10 s, 20 s, ... up to 5 min). While
   `sent.json` cannot be saved, nothing is sent (same back-off), so a crash meanwhile repeats at most one message or row.
   An unreadable `state.json` or `sent.json` stops the sender with a clear log line (never a silent start from the
   first event): restore it, or remove `state.json`, `sent.json` and `outbox.jsonl` together to start over (that sends
   all events still in the collector's files again; set `BackfillFrom` to avoid it).
4. **Time-driven output** (buffer rows, counter slots, refreshes) runs `SettleSeconds` (10) behind the clock when
   caught up. Refresh rows are made only when caught up (not for history being back-filled).
5. **BackfillFrom**: earlier events only build the model. At the first event after it, every part on the line gets a
   row and the machine state at `BackfillFrom` is sent.

## Files

| Path | What |
|---|---|
| `sender\src\*.cs` + `..\src\Common\{Json,JsonWriter,Log,Io}.cs` | source, framework assemblies only |
| `sender\bin\OptipeopleKmwSender.exe` (+ `.exe.config`) | program; the config holds the secrets, from `config\OptipeopleKmwSender.exe.config` |
| `sender\data\outbox.jsonl`, `sent.json`, `state.json`, `dead.jsonl`, `sender.log` | own state |
| `sender\data\dryrun\preview-iot.jsonl`, `preview-rows.jsonl` | `--dry-run` output |

## Running

    sender\bin\OptipeopleKmwSender.exe --dry-run      everything from the oldest event (or BackfillFrom) to now into data\dryrun\; sends nothing, touches no state
    sender\bin\OptipeopleKmwSender.exe                console until Ctrl+C
    sender\bin\OptipeopleKmwSender.exe --run-for=600  run 600 s, then stop cleanly

Service `OptipeopleKmwSender`, mutex `Global\OptipeopleKmwSender` (one sender at a time; console and service share
the state folder), idle priority. Sends nothing while `SendEnabled` is false or a setting is missing/placeholder.
The dry run applies the clock offset the running sender saved in `state.json` (read only).

Build (from `apps\kmw-gateway`):

    C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:exe /optimize+ /codepage:65001 /out:sender\bin\OptipeopleKmwSender.exe /r:System.dll /r:System.Core.dll /r:System.Configuration.dll /r:System.ServiceProcess.dll /r:System.Web.Extensions.dll src\Common\Json.cs src\Common\JsonWriter.cs src\Common\Log.cs src\Common\Io.cs sender\src\*.cs

Tests (no network):

    C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:exe /codepage:65001 /main:OptipeopleKmw.Sender.Tests.TestProgram /out:tests\Sender\bin\KmwSenderTests.exe /r:System.dll /r:System.Core.dll /r:System.Configuration.dll /r:System.ServiceProcess.dll /r:System.Web.Extensions.dll src\Common\Json.cs src\Common\JsonWriter.cs src\Common\Log.cs src\Common\Io.cs sender\src\*.cs tests\Sender\*.cs
    tests\Sender\bin\KmwSenderTests.exe

Service install (by the user, administrator PowerShell):

    sc.exe create OptipeopleKmwSender binPath= "<path>\sender\bin\OptipeopleKmwSender.exe" start= delayed-auto DisplayName= "Optipeople KMW Sender"

## Not tested

The MQTT connection and the External API against the real services (same code as Schirmer, where both work),
the HTTP Date reading, running as a service, real collector output.
