# Handover — KMW buffer gateway (Ventisol, Vrå)

Written 2026-12-01. Read this first, then `README.md` (design and data contract), `sender/README.md`
(sender detail) and `context/` (what is known about the PLC). This folder is the whole project: source,
tests, tools, build script, built programs and documentation. Development can continue from here, on a
dev PC or on the HMI PC (within the rules in `CLAUDE-HMI-PC.md`).

## 1. What it does

Reads the KMW buffer/sorting line's Siemens S7-1500 over OPC UA, **read only**, and reports to OptiCloud:
every part and element in the line, where it has been, where it is now, how long it has waited in the
buffer, and how full the buffer is. The buffer is a store, not a production step: there is no running order.

Two small Windows services on the line's HMI PC, C# on .NET Framework 4.8, built with the `csc.exe` that is
part of Windows, **no external libraries**:

| | Collector | Sender |
|---|---|---|
| Service | `OptipeopleKmwCollector` | `OptipeopleKmwSender` |
| Program | `bin\OptipeopleKmwCollector.exe` | `sender\bin\OptipeopleKmwSender.exe` |
| Reads | the PLC (OPC UA Read only) | the collector's `data\` |
| Writes | only `data\` | only `sender\data\` |
| Network | `opc.tcp://192.168.177.31:4840` (machine network) | IoT Hub MQTT/TLS 8883, `https://dataexport.optipeople.dk` 443 |

Install folder on the HMI PC: `C:\Users\AS3000\optipeople-kmw\` (this folder).

## 2. Data flow

    S7-1500  --OPC UA Read-->  Collector  -->  data\events\yyyy-MM-dd.jsonl  (part_seen/moved/gone, element_complete,
                                               data\parts.json, state.json    state, counter, fill, alarm, clock)
                                                   |
                                                Sender  -->  IoT Hub, device OM01488 -> machine "KMW Buffer"
                                                        -->  External API lists VentisolKmwParts, VentisolKmwBuffer

## 3. OptiCloud setup (done 2026-12-01)

Account Ventisol A/S `4ce03c38-8273-478a-9bcc-08d85eca379b`, factory "Ventisol - Vrå".

- Machine **KMW Buffer** `14fb9a26-5ef7-4c73-12ad-08df4f8d3d27`, IoT device **OM01488** on
  `IotHubProdOptipeople.azure-devices.net`. (The older machine "KMW" `bdd5de36-…` is not used.)
- Part counters on KMW Buffer (IO Output tab), internal name = what the sender sends:
  `Ind` "Ind i buffer" (parts stored into the buffer), `Ud` "Ud til station" (parts arriving at an output
  station), `Element` "Hele elementer ud" (delta of the PLC's complete-element counter = elements output),
  `Einzel` "Enkeltdele (PLC)" (delta of the PLC's single-part counter, probably infeed — unconfirmed).
- List **VentisolKmwParts** `d2107ba2-eab0-4602-aa3f-f93eb307897c` ("KMW buffer - emner"), key `PartKey`, one
  row per physical part. List **VentisolKmwBuffer** `e974bd6b-9f2f-4756-bc4d-972ad8b2771f`
  ("KMW buffer - fyldning"), key `Time`, one row per 5 minutes. Columns: `README.md` and `sender/README.md`.
- Secrets (device connection string, External API access code) are only in
  `sender\bin\OptipeopleKmwSender.exe.config` on the PC. The repo copy in `config\` has placeholders.
  The service-account password is stored nowhere and the programs do not need it.

## 4. Decisions and why

| Decision | Why |
|---|---|
| .NET 4.8 + csc, no libraries, own OPC UA and MQTT clients | Nothing may be installed on the production PC. |
| OPC UA client implements only Read (+ session/channel services) | Anonymous access on this PLC also allows writing; writing must be impossible, not just avoided. |
| Collector and sender are separate programs | A sender fault cannot stop collection; each can be changed and tested alone (as on Schirmer). |
| Transport slots + state every 1 s, buffer slots every 5 s, complete list every 60 s, job list never | A full 1-s read of everything took 0.94 s of PLC time per second. This is about a third of that. |
| A part only counts as missing on polls that also read the buffer (gone after 3, ≈ 15 s) | Otherwise a part stored into the buffer between buffer reads was reported gone and seen again. |
| Station slots: a part leaves when overwritten | The PLC never clears station slots (live check). `LeftLine` is "no later than". |
| `Ud` counts arrivals at a station | Departures from stations are invisible. |
| Runtime = automatic and no fault | `DB_Status.*.Bereit` is False all the time. |
| PLC clock offset measured every minute; PC offset vs OptiCloud `Date` header every hour | The PLC runs ~204 s fast on UTC; the PC has no working time sync. **Nothing may be changed on the PC or PLC**, clocks included, so we correct in our code. |
| Never faster than one IoT message per 5 s per device | Schirmer lesson: bursts lose data although OptiCloud acknowledges them. |
| Order/position only from `Auftrag`/`Auftrag_Position`, never parsed from ids | Formats vary (`58995_1`, order 2635 → Scan_ID `00263501010112`). |
| `ElementBarcode` = first 12 digits of the 14-digit `Scan_ID` | Same element barcode the Ventisol stations scan (`VentisolScans`) — to be confirmed with real scans. |

## 5. Status (2026-12-01)

Built and tested on a dev PC, **not yet run against the real PLC or OptiCloud**:

- Collector self-test 332/332, sender tests 325/325, OPC UA tests (selftest, probe, full 7338 nodes, timeout,
  150 s soak with token renewal and keep-alive, server drop/reconnect) all pass.
- End to end against the fake PLC (`tools/fake-plc --simulate`): collector 180 polls, 401 events, no gaps,
  1 s CPU, 32 MB; sender dry run gives rows and counters, and `Ind` (tracker) = `Einzel` (PLC counter).
- An independent code review found no way to write to the PLC; its findings were fixed (commits c0b2fdf, 08a898a).
- OptiCloud machine, device, counters and lists are set up (section 3).

Next: install on the HMI PC — probe, collector in a console, sender dry run, a 10-minute real send, then the
user creates the services (section 7).

## 6. Known gaps and open points

- **Live movement seen only for two manual outputs** (line idle on 2026-12-01). Not yet observed: infeed and
  storing into the buffer (is there a buffer/carriage overlap on the way in?), station `Position[1..4]`, moves
  between compartments, what `Stueckzahl_Einzelelement_Gesamt` counts. Watch the first production day.
- First test of our own OPC UA client against the real S7-1500 is the install's probe step. Doubts: the
  PLC's buffer/chunk limits, anonymous policy id, strict sequence-number check.
- Questions for KMW (Michael Grehl): Funktionsnummer meaning (100/801 frame, 200/802 sash is a guess),
  Scan_ID digits, station index (`Austransport[0]` = station 1 is a guess), alarm texts for
  `DB_HMI_Meldungen`, whether `DB_Ausgabe_Anzeige_Monitor` will be published.
- Not observed yet: both services across a PC restart, a long network outage, 24-h IoT token renewal live.
- Corrupt sender state stops the sender with a clear error (by design). Recovery: restore the files, or remove
  `state.json`, `sent.json` and `outbox.jsonl` together (re-sends what the collector still has, unless
  `BackfillFrom` is set).

## 7. Operating it

Check (read only, always allowed):

    Get-CimInstance Win32_Service -Filter "Name LIKE 'OptipeopleKmw%'" | Select Name,State,StartMode
    Get-Content C:\Users\AS3000\optipeople-kmw\data\collector.log -Tail 20
    Get-Content C:\Users\AS3000\optipeople-kmw\sender\data\sender.log -Tail 20

Services are created, started and stopped **only by the user** in an administrator PowerShell:

    sc.exe create OptipeopleKmwCollector binPath= "C:\Users\AS3000\optipeople-kmw\bin\OptipeopleKmwCollector.exe" start= delayed-auto DisplayName= "Optipeople KMW Collector"
    sc.exe create OptipeopleKmwSender binPath= "C:\Users\AS3000\optipeople-kmw\sender\bin\OptipeopleKmwSender.exe" start= delayed-auto DisplayName= "Optipeople KMW Sender"
    sc.exe start OptipeopleKmwCollector
    sc.exe start OptipeopleKmwSender

Console runs (for tests; never two collectors at once, and not while the service runs):

    bin\OptipeopleKmwCollector.exe --run-for=600        (also --once)
    sender\bin\OptipeopleKmwSender.exe --dry-run        prepare into sender\data\dryrun\, send nothing
    sender\bin\OptipeopleKmwSender.exe --run-for=600    real send if SendEnabled=true
    tools\UaProbe\bin\UaProbe.exe opc.tcp://192.168.177.31:4840 --file tools\UaProbe\nodes.txt   read-only probe

Settings are in the two `.exe.config` files, read at start (a change needs a restart of that program or
service by the user). `SendEnabled` is the master switch for sending.

## 8. Developing it

- Build everything: `powershell -ExecutionPolicy Bypass -File build.ps1` (add `-Test` to run the collector
  self-test). It builds `bin\OptipeopleKmwCollector.exe`, `sender\bin\OptipeopleKmwSender.exe` and the test
  exes. It copies `config\*.exe.config` next to an exe **only if none is there**, so the configs with secrets
  are never overwritten. A running exe is locked: on the PC, stop the service (user) or build to another name
  and swap, as described for Schirmer.
- Sender tests: the csc command is in `sender/README.md`; run `tests\Sender\bin\KmwSenderTests.exe`.
  No network is used.
- OPC UA tests and end-to-end runs need the fake PLC (`tools/fake-plc`, Node.js + node-opcua). **Dev PC only —
  never install Node or run the fake PLC on the HMI PC.** See `tests/Ua/README.md`.
- C# 5 language level (`/langversion:5`): no `$""`, `?.`, `nameof`, expression bodies, tuples, `out var`.
- Code map: `src/Ua` OPC UA client · `src/Collector` poll loop, `Tracker.cs` (part logic), store, service ·
  `src/Common` JSON/log/IO helpers · `sender/src` events tail, part model, rows, IoT, outbox, service ·
  `tools/UaProbe` read-only probe · `tools/kmw_watch.py` older asyncua watch script · `tests/*`.
- Source of truth is the git repo `ventisol.optipeople`, folder `apps/kmw-gateway/`. Changes made on the PC
  should be brought back there.
