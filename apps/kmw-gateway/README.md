# KMW gateway — buffer line data to OptiCloud

Status: in development (started 2026-12-01). Not installed anywhere yet.

Reads the KMW buffer/sorting line's Siemens S7-1500 over OPC UA (read only) and sends to OptiCloud what
Ventisol needs to see about the buffer: every part and element in it, where it has been, where it is now,
how long it has waited, and how full the buffer is. Same pattern as the Schirmer gateway
(`apps/schirmer-gateway/`): a **collector** and a **sender**, two Windows services, C# on .NET Framework 4.8,
compiled with the `csc.exe` that ships with Windows, **no external libraries** (nothing may be installed on
the production PC).

Background for every node named here: `context/KMW/KMW-OPC-UA-Findings.txt` (survey 2026-11-25) and
`context/KMW/Ventisol_OPC-UA_alle_data_2026-11-25.csv` (every readable node with a sample value).

## The line in one paragraph

Parts (frames and sashes) come from the corner cleaner (`Eckenputzer`), are fetched by the carriage
(`Fahrwagen`) and stored in one of 47 buffer compartments (`Fach[0..46]`, 5 positions each). When all parts of
an element (window) are in, the element is "complete" (`DB_Puffer_Vollstaendige_Elemente`) and the parts are
taken out to one of 4 output stations (`Austransport[0..3]`, 5 positions each) where people assemble.
**The buffer is a store, not a production step: there is no "running order".** What matters is dwell time,
long-waiting orders, and fill level.

## Where it runs

On the line's HMI PC (Windows 11 Pro, user `AS3000`, Siemens WinCC Runtime). It has the machine network
`192.168.177.30` (PLC = `192.168.177.31`) and Ventisol's network `192.168.10.23` (internet). It is a
production PC: the rules in `apps/schirmer-gateway/CLAUDE-RULES-TEMPLATE.md` apply — read only toward
the machine, nothing installed, services are created/started/stopped only by the user.

## Hard rules for the code

- **Never write to the PLC.** The OPC UA client implements only the services needed to read
  (Hello, OpenSecureChannel, CreateSession, ActivateSession, Read, CloseSession, CloseSecureChannel).
  There is no Write/Call code path at all. Anonymous access on this PLC also allows writing, so this matters.
- Security policy `None`, anonymous identity (what the survey used; the server offers nothing else for login).
- Browse is not needed at runtime (node ids are known). If a tool browses, it must not use a NodeClass filter
  (the S7-1500 returns wrong results with one).
- Light load: read in batches of at most 100 nodes; poll interval from config (default 1000 ms).
- The sender never sends faster than one IoT message per 5 s per device (lesson from Schirmer: bursts lose data
  although OptiCloud acknowledges them).

## Layout

| Path | What | Owner of the code |
|---|---|---|
| `src/Ua/` | Minimal OPC UA binary client (read only) | `UaClient : INodeReader` |
| `src/Common/` | `Json`, `JsonWriter`, `Log`, `Io` helpers (ported from Schirmer `Model.cs`) | shared |
| `src/Collector/` | Poll loop, snapshot → events, local store, Windows service | collector |
| `sender/src/` | Outbox, IoT Hub MQTT publisher, External API rows, Windows service | sender |
| `tools/fake-plc/` | Dev only (Node.js, never on the PC): OPC UA server that serves the nodes from the survey CSV, and can simulate parts moving | tests |
| `tests/` | Self-tests and fixtures | |
| `build.ps1` | Builds both exes with the framework `csc.exe` | |

Interface between the OPC UA client and the collector (in `src/Common/INodeReader.cs`):

```csharp
interface INodeReader : IDisposable
{
    // Reads the values of the given node ids (Siemens symbolic, e.g.
    // ns=3;s="DB_Puffer_Daten"."Puffer_1"."Fach"[0]."Position"[0]."Scan_ID").
    // Result[i] is the value of nodeIds[i]: string, bool, byte/short/ushort/int/uint/long/ulong/float/double,
    // DateTime (UTC) for an OPC UA DateTime, or a NodeError (bad status code) for that node.
    // Siemens DTL timestamps are read as their separate member nodes (YEAR, MONTH, ... as in the CSV). Throws only when the connection itself fails;
    // the caller reconnects.
    object[] Read(IList<string> nodeIds);
}
```

## What the collector reads

Every poll (≈ 300 nodes, 3–4 Read calls):

- The `Scan_ID` of every slot: `DB_Daten_Transport.Station.Eckenputzer`, `.Fahrwagen[0..4]`,
  `.Puffer_Fahrwagen[0..4]`, `.Austransport[0..3].Position[0..4]`, and
  `DB_Puffer_Daten.Puffer_1.Fach[0..46].Position[0..4]`. An empty slot has `Scan_ID` empty/"0".
- Line state: `DB_Status.{Gesamt,Uebergabe,Fahrwagen,Puffer,Ausgabe}.{Bereit,Stoerung}`,
  `DB_Allgemein.Betriebsart_Anlage.*.Status.Aktiv`, `DB_HMI.Betriebsart.*`.
- Counters: `DB_HMI.Produktionsdaten.Stueckzahl_Einzelelement_Gesamt`,
  `."Stueckzahl_Vollstaendiges Element_Gesamt"` (note the space).
- Fill level: `DB_Logik_HMI.Logik.Puffer_Fuellstand.Prozent_Belegt`, `.Anzahl_freie_Faecher`.
- Fault/warning words: `DB_HMI_Meldungen.Meldungen.*` (raw bits; texts come later from KMW).

When a `Scan_ID` appears that the collector has not seen in that slot, it reads that slot's full element
record once (`Auftrag`, `Auftrag_Position`, `Element_ID`, `Scan_ID`, `Funktionsnummer`, `Hoehe`, `Breite`,
`Aufliegende_Seite`, … — exact member names from the CSV). Every 60 s it reads the complete-elements list
`DB_Puffer_Vollstaendige_Elemente.Element[0..29]` (Element_ID, Funktionsnummer, Fachnummer[0..10], Zeitstempel
DTL) and the carriage job list `DB_Fahrwagen_Bearbeitungsliste` for PLC timestamps. Dummy dates
(1999-09-09, 2070-01-01, 2099-01-01) and `Element_ID` "0" mean empty.

Key facts: `Scan_ID` = unique physical part (14 digits, first 12 = the element barcode the Ventisol stations
scan, to be confirmed). `Element_ID` = `<order>_<position>_<nnn>` = the window, shared by its frame and sash.
`Funktionsnummer` 100/801 looks like frame, 200/802 like sash (guess, unconfirmed).
Station index: `Austransport[0]` = output station 1 (guess, very likely). Arrays are 0-based.

## Events the collector writes

`data/events/yyyy-MM-dd.jsonl`, one JSON object per line, appended, never rewritten. Common fields:
`seq` (long, increasing forever, never reused), `t` (local time with offset, `yyyy-MM-ddTHH:mm:ss.fffzzz`,
PC clock at the poll that saw it), `kind`.

| kind | Extra fields | When |
|---|---|---|
| `part_seen` | `scan`, `element`, `order`, `pos`, `func`, `h`, `w`, `side`, `where` | First time a Scan_ID is seen anywhere |
| `part_moved` | `scan`, `from`, `to` | Its location changed between two polls |
| `part_gone` | `scan`, `from` | It is no longer in any slot for `GoneAfterPolls` consecutive polls that read every slot (buffer polls, every `BufferPollMs`; default 3, so about 15 s) |
| `element_complete` | `element`, `func`, `fachs` (int[]), `plcTime` | A new entry appears in the complete-elements list |
| `state` | `name`, `value` | A state/mode/fault bit changed (`name` = node path under the DB) |
| `counter` | `name`, `total` | A total counter changed |
| `fill` | `percent`, `free`, `parts`, `elements` | Fill level or part/element count changed, at most once per 60 s |
| `alarm` | `word`, `bits` | A fault/warning word changed |
| `collector` | `msg` | Start, stop, connection lost/back (so gaps are explainable) |

A location (`where`, `from`, `to`) is a string: `infeed`, `carriage:N`, `bcarriage:N`, `buffer:F.P`
(F = compartment 1..47, P = position 1..5, **1-based in our data**, converted from the PLC's 0-based index),
`station:S.P` (S = 1..4, P = 1..5), or `gone`.

The collector also keeps `data/parts.json` (atomic rewrite every poll that changed something): every part
currently on the line with its record, first-seen time, current location, time it entered the buffer, time
its element became complete, and its full path (list of `{where, t}`). On start it reloads this file and
continues, so a restart does not create new parts or `part_gone` for parts still there. It keeps
`data/state.json` (last `seq`, last values of state/counter/fill). Retention: 31 days of event files.

## What the sender sends

1. **IoT Hub, one machine "KMW"** (device id from config; to be created in OptiCloud). Same envelope as
   Schirmer (`inputType` + `functions[]`):
   - `Heartbeat` at connect and every 10 min.
   - `MachineState`: `Runtime` while the line is in automatic without a fault, `Downtime` otherwise.
   - `PartCounter`: `Ind` (+1 per part entering the buffer), `Ud` (+1 per part leaving the line from a station),
     `Element` (+1 per element complete).
2. **External API list `VentisolKmwParts`** — one row per physical part, upserted (key `PartKey`) whenever
   the part changes: `PartKey` (= `Scan_ID` + `@` + first-seen local `yyyyMMddHHmmss`), `ScanId`,
   `ElementBarcode` (first 12 digits), `ElementId`, `OrderNo`, `OrderPos`, `Function`, `PartType`
   (Frame/Sash/Unknown), `HeightMm`, `WidthMm`, `Status` (Infeed/Carriage/Buffer/Station/Gone), `Location`,
   `FirstSeen`, `EnteredBuffer`, `ElementComplete`, `LeftBuffer`, `ArrivedStation`, `Station`, `LeftLine`,
   `BufferMinutes`, `Path` (e.g. `infeed 13:01 > buffer:27.1 13:02 > station:2.1 15:40`), `MachineId`.
   Times in UTC. While a part is in the buffer its row is also refreshed every 15 min so `BufferMinutes`
   stays current.
3. **External API list `VentisolKmwBuffer`** — one row per 5 min (key = UTC time of the slot): `Time`,
   `PercentOccupied`, `FreeCompartments`, `Parts`, `Elements`, `Orders`, `OldestPartMinutes`,
   `OldestOrderNo`, `PartsOver4h`, `PartsOver24h`, `MachineId`.

From these the portal reports: parts and orders by time in buffer, the longest-waiting orders, fill level over
time, path of any part or order, and joins to station scans via `ElementBarcode`.

The two lists and the IoT device must be created in OptiCloud by a person (service account); the sender only
takes their ids from its config. Secrets live only in `sender\bin\OptipeopleKmwSender.exe.config` on the PC
and are never committed. The committed configs are in `config/` with placeholders (the repo ignores `bin/`);
`build.ps1` copies a config next to its exe only when none is there yet.

## Live check 2026-12-01 — corrections to the above (these win where they differ)

Read-only check on the HMI PC; the line was in automatic but idle, and two parts were sent manually from the
buffer to stations. Movement findings rest on those two parts (n=2) and the output path only.

1. **Empty slot = `Scan_ID` ""** (an empty record has `Element_ID` "0"). Keep treating "0" as empty too.
2. **Output stations are never cleared.** The previous `Scan_ID` stays in `Austransport[s].Position[p]` until
   the next part overwrites it. So arrival at a station is visible, departure is not. Consequences:
   - A part at a station leaves only when overwritten: `part_gone` with `from` = the station and
     `"overwritten": true`. `LeftLine` is then "no later than" that time.
   - The sender counts `Ud` (+1) when a part **arrives** at a station, not at `part_gone`.
   - A part still sitting in a station slot is Status `Station`, however old.
   - At the collector's first poll, parts in station slots may have left long ago: mark them `initial`.
3. **Output route:** `buffer:F.1` → `bcarriage:1` → `carriage:1` → `bcarriage:1` → `station:S.1`. Stays of about
   10–22 s per step. Every hand-over after the first fell inside one 1-s poll, with no gap.
   **The part is in its buffer slot and in `bcarriage:1` at the same time for about 10 s**, and the buffer slot
   clears when the part reaches the carriage. The tracker must treat this as one move (`buffer` → `bcarriage`
   at the first poll it shows up downstream). It must not produce a move back to the buffer, nor `part_gone`,
   while the old buffer slot still shows it. `LeftBuffer` = the first time the part is seen outside the buffer.
4. **`DB_Status.*.Bereit` is False all the time, even while moving: do not use it.** MachineState `Runtime` =
   `DB_Allgemein.Betriebsart_Anlage.Automatik.Status.Aktiv` and no `DB_Status.*.Stoerung`. Otherwise `Downtime`.
5. **Counters:**
   - `"Stueckzahl_Vollstaendiges Element_Gesamt"` goes +1 when a complete element is **output**, about 9 s
     before its part reaches the station. Part 1 above was one part of a two-part element and did not count.
     The sender's `Element` counter = the delta of this PLC counter (from `counter` events), not
     `element_complete`.
   - `Stueckzahl_Einzelelement_Gesamt` did not change on output. It probably counts infeed (unconfirmed).
     Send its delta as counter `Einzel`.
6. **Lists:**
   - `DB_Puffer_Vollstaendige_Elemente` entries are reset when the element is output, and a removed part's
     compartment is set to 0. Entries live from completion to output, so reading every 60 s is fine.
   - `DB_Fahrwagen_Bearbeitungsliste` jobs live about 1 minute, so 60 s sampling misses them. **Do not read
     the job list for now.**
   - `Fachnummer` in both lists is **1-based** (20 = `Fach[19]`), the same as our location numbers.
7. **PLC clock = UTC, about 204 s ahead of real UTC** (stable over 13 min, but it can change). The collector
   reads `DB_Allgemein.Betriebszeit.Datum_Uhrzeit_DTL` (YEAR..SECOND, NANOSECOND) every 60 s and keeps
   `plcOffsetSec` = PLC − PC UTC. It writes it in `state.json` and as a `clock` event whenever it changes by
   more than 2 s. `element_complete` carries `plcTime` (raw, as read, UTC) and `time` (corrected to PC local
   time with offset).
   PC clock: 0.15–0.4 s behind internet time, but Windows time sync on the HMI PC is not working, so it is
   unguarded. **Decision (2026-12-01): nothing is changed on the PC or PLC, clocks included.** So the sender
   measures `pcOffsetSec` = OptiCloud HTTP `Date` − PC UTC once per hour (median of 3 requests). When
   |offset| > 5 s it adds the offset to every timestamp it sends (IoT entries and row times). It logs the
   offset, as a warning above 60 s, and keeps the last value in its state.json.
8. **Read speed:** all 266 slots plus about 35 status nodes take about 0.94 s, which is at the limit. Poll the
   31 transport slots (infeed, carriage, bcarriage, stations) and the state/counter/fill nodes every
   `PollMs` (1000). Poll the 235 buffer slots every `BufferPollMs` (default 5000). Parts sit in the buffer
   for hours, and a part leaving the buffer is seen first in `bcarriage` anyway.
9. **Formats:** `Element_ID` is not always `<order>_<pos>_<nnn>` (e.g. `58995_1`, Funktionsnummer 101).
   Order numbers are not always 5 digits (order 2635 → `Scan_ID` `00263501010112`). Never parse order or
   position out of `Element_ID` or `Scan_ID`; use the `Auftrag` / `Auftrag_Position` members.
   `ElementBarcode` = first 12 of the 14-digit `Scan_ID` still holds.
10. Infeed, storing into the buffer, station `Position[1..4]` and moves between compartments have not been
    observed yet. A second check while producing is needed.

## Open points

- The line was stopped in fault during the survey: we have not seen live movement. Confirm on site, read only,
  before relying on it: do slots clear when a part leaves, how long a part sits in each slot, poll rate needed.
- PLC clock UTC or local? The HMI PC clock vs OptiCloud offset (Schirmer's PC was 239 s ahead).
- Funktionsnummer meaning, Scan_ID digits, station index, alarm texts: questions for KMW
  (list in the findings report, section 10).
- `DB_Ausgabe_Anzeige_Monitor` is not published yet; if KMW publishes it, compare with `Austransport`.
