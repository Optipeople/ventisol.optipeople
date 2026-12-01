# KMW buffer line — read-only live check, 2026-12-01 (HMI PC, user AS3000)

Report from the agent on the HMI PC, kept as received (lightly formatted). All access was OPC UA Read only
(`opc.tcp://192.168.177.31:4840`, anonymous, no security). Nothing was written, no subscriptions.

**Important limit:** the line was NOT producing. It was in automatic with no fault but idle; the operator
sent two parts manually from the buffer to output stations. Everything about part movement rests on those two
parts (output path only). Infeed, storing into the buffer and normal flow were not observed (n=2).

## State of the line (10:38–10:51 local, UTC+1)

- `DB_Allgemein.Betriebsart_Anlage.Automatik.Status.Aktiv` = True, Einrichten = False,
  `Grundstellung.Status.Beendet` = True, `Wert_HMI` = 1.
- `DB_Status.{Gesamt,Uebergabe,Fahrwagen,Puffer,Ausgabe}.Stoerung` = False (all five).
- `DB_Status.*.Bereit` = False in all five areas the whole time, also while the carriage moved parts —
  not a usable "running" signal.
- Idle: zero value changes in ~5 min before the manual outputs.
- Buffer: 46 parts, `Prozent_Belegt` 81, `Anzahl_freie_Faecher` 9. Five parts on the output stations.
- Counters at start: `Stueckzahl_Einzelelement_Gesamt` 34584, `"Stueckzahl_Vollstaendiges Element_Gesamt"` 12818
  (34343 and 12703 on 2026-11-25).

## Observed sequence of the two manual outputs (PC local time)

Part 1: Scan_ID 05898202010112, Element_ID 58982_2_001, Auftrag 58982, Funktionsnummer 200, from `Fach[19].Position[0]`
- 10:48:35.6 appears in `Station.Puffer_Fahrwagen[0]` (still also in Fach[19])
- 10:48:45 Fach[19] cleared; Puffer_Fahrwagen[0] cleared; appears in `Station.Fahrwagen[0]`
- 10:48:49 Prozent_Belegt 81 → 79, Anzahl_freie_Faecher 9 → 10
- 10:49:07.6 Fahrwagen[0] cleared; appears again in Puffer_Fahrwagen[0]
- 10:49:19.5 Puffer_Fahrwagen[0] cleared; `Austransport[0].Position[0]` 05898201010112 → 05898202010112

Part 2: Scan_ID 05897301010102, Element_ID 58973_1_001, Auftrag 58973, Funktionsnummer 100, from `Fach[27].Position[0]`
- 10:49:34.5 appears in Puffer_Fahrwagen[0] (still also in Fach[27])
- 10:49:45 Fach[27] cleared; Puffer_Fahrwagen[0] cleared; appears in Fahrwagen[0]
- 10:49:47 Prozent_Belegt 79 → 77, Anzahl_freie_Faecher 10 → 11
- 10:50:04.5 Fahrwagen[0] cleared; appears again in Puffer_Fahrwagen[0]
- 10:50:08.5 `"Stueckzahl_Vollstaendiges Element_Gesamt"` 12818 → 12819
- 10:50:17.4 Puffer_Fahrwagen[0] cleared; `Austransport[1].Position[0]` 05897503010102 → 05897301010102

## Answers

1. **Slot clearing.** Buffer slots, Fahrwagen and Puffer_Fahrwagen are cleared when the part leaves. Empty
   Scan_ID is "" (never "0"; Element_ID of an empty record is "0"). **Output stations are NOT cleared**: the
   previous Scan_ID stays until the next part overwrites it (n=2). Arrivals visible, departures not. Unknown
   whether a station slot is ever cleared when no new part follows.
2. **Dwell (output path, n=2).** Fahrwagen 20 s and 22 s; Puffer_Fahrwagen 10, 10, 12, 13 s (passed twice).
   A 1-s poll saw every step. Infeed and buffer dwell not observed.
3. **Same Scan_ID in two slots:** yes, once per part — buffer slot and Puffer_Fahrwagen[0] together for ~10 s
   (buffer slot clears when the part moves on to Fahrwagen[0]). All other hand-overs within one poll, no
   overlap, no gap.
4. **Moves between compartments:** none seen (37 parts stayed put). Not enough to rule out.
5. **Route out:** buffer → Puffer_Fahrwagen[0] → Fahrwagen[0] → Puffer_Fahrwagen[0] → Austransport[n].Position[0].
6. **Counters, fill, lists.**
   - Fill level follows ~4 s after the buffer slot clears; one compartment ≈ 2 %.
   - `"Stueckzahl_Vollstaendiges Element_Gesamt"` +1 for part 2 only, ~9 s BEFORE it reached the station.
     Part 1 was one part of a two-part element (other part still in buffer) and did not count.
   - `Stueckzahl_Einzelelement_Gesamt` did not change → does not count outputs (probably infeed, unconfirmed).
   - `DB_Puffer_Vollstaendige_Elemente`: entry for part 2 (Element[0], 58973_1_001) reset to empty
     (Element_ID "0", Zeitstempel 1999-09-09 09:09:09). Entry for part 1 (Element[4], 58982_2_001) stayed,
     with the removed part's compartment set to 0 (Fachnummer 5,20 → 5,0).
   - `DB_Fahrwagen_Bearbeitungsliste.Auftrag.Ausgabe[1]` held part 2's job (Fachnummer 28,
     Daten.Zeitstempel 2026-11-30 12:59:32 = complete-list time, Zeitstempel_Bearbeitung 2026-12-01 09:52:25
     PLC time ≈ 10:49:01 local after offset) and was empty at the next 60-s sample. Jobs live ~1 min, so 60-s
     sampling misses them. `Auftrag.Holen` stayed empty (no fetch from infeed).
7. **Clocks.** PLC (`DB_Allgemein.Betriebszeit.Datum_Uhrzeit_DTL`) is on **UTC**, about **204 s ahead** of real
   UTC (203.81–203.87 s over 13 min, stable — measure, don't hard-code). PC clock 0.15–0.4 s behind internet
   time (Date header of https://dataexport.optipeople.dk); time zone W. Europe Standard Time. **Windows time
   sync on the PC is not working** (w32tm: not synchronised, source Local CMOS Clock).
8. **Network:** `IotHubProdOptipeople.azure-devices.net:8883` OK (13.69.71.0) and
   `dataexport.optipeople.dk:443` OK (20.50.2.26), both via interface "Ventisol" (192.168.10.23). PLC via
   "Maschine" (192.168.177.30 → .31).
9. **Scan_IDs seen** (Scan_ID / Element_ID / Auftrag / Funktionsnummer / where):
   05898201010112 / 58982_1_001 / 58982 / 200 / Austransport[0].Position[0] (overwritten 10:49:19) ·
   05897503010102 / 58975_3_001 / 58975 / 100 / Austransport[1].Position[0] (overwritten 10:50:17) ·
   05894308010102 / 58943_8_001 / 58943 / 801 / Austransport[2].Position[0] ·
   05899501010502 / 58995_1 / 58995 / 101 / Austransport[3].Position[0] ·
   05899501010602 / 58995_1 / 58995 / 101 / Austransport[3].Position[1] ·
   05898202010112 / 58982_2_001 / 58982 / 200 / Fach[19] → Austransport[0] ·
   05897301010102 / 58973_1_001 / 58973 / 100 / Fach[27] → Austransport[1] ·
   05897501010102 / 58975_1_001 / 58975 / 801 / Fach[1] ·
   05897201010112 / 58972_1_001 / 58972 / 200 / Fach[2] ·
   05898202010102 / 58982_2_001 / 58982 / 100 / Fach[4] ·
   05897401010102 / 58974_1_001 / 58974 / 100 / Fach[5] ·
   00263501010112 / 2635_1_001 / 2635 / 200 / Fach[40]

## Other findings

- Compartment numbers inside the lists are **1-based** (Fachnummer 20/28 = Fach[19]/Fach[27]); data arrays are 0-based.
- The job index matched the station (job in Ausgabe[1] → Austransport[1], n=1). Fachnummer_Ziel stayed 0.
- Element_ID has two formats (`<Auftrag>_<Pos>_<nnn>`, and `58995_1` with Funktionsnummer 101). Order numbers
  are not always 5 digits (2635 → Scan_ID 002635…).
- Read speed: all 266 Scan_ID slots + ~35 status/counter nodes ≈ 0.94 s per read (batches of 100); the 31
  transport slots alone are fast. One 7-node round trip ≈ 20–25 ms (~3 ms per node).
- All node names from the 2026-11-25 survey were valid.

## Sanity check on poll load (same day)

At 1 s for everything the PLC's OPC UA server answered almost continuously (0.94 s of 1.04 s per cycle);
1160 cycles without errors, steady response times. Suggested: transport/status/counters 1 s, buffer slots
5–10 s, complete list 60 s → roughly 25–30 % busy. (The gateway uses 1 s / 5 s / 60 s and does not read the
job list.)

## Not yet known (needs a run while producing)

Infeed timing in Eckenputzer/Fahrwagen and whether 1 s catches it; storing into the buffer and whether
Puffer_Fahrwagen is involved on the way in; whether station slots ever clear and how Position[1..4] behave;
what `Stueckzahl_Einzelelement_Gesamt` counts; dwell statistics with a real sample; relocations between
compartments.

Files on the HMI PC from this check: `C:\Users\AS3000\Documents\KMW_live_2026-12-01_manual.csv`,
`KMW_live_2026-12-01.csv`, tools in `C:\Users\AS3000\Documents\KMW\opcua-test\` (portable Python + asyncua,
`live_poll.py`, `analyze_live.py`).
