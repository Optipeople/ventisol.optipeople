# OPC UA client tests and the fake PLC

Dev machine only. Nothing here goes on the HMI PC, and nothing here may connect to the real PLC
(192.168.177.31): use `localhost` only.

## Fake PLC (`tools/fake-plc`)

A node-opcua server that behaves like the KMW S7-1500 as far as the gateway can tell:

- every `ns=3;s=...` node from `context/KMW/Ventisol_OPC-UA_alle_data_2026-11-25.csv` (7338 nodes), same string
  node ids, value = `value_1`. Namespace 3 = `http://www.siemens.com/simatic-s7-opcua` (index 2 is a placeholder
  DI namespace, as on the PLC).
- Siemens types are served as the OPC UA built-in type the client sees on the wire: `BYTE`→Byte,
  `WORD`/`DATE`→UInt16, `DWORD`/`TOD`→UInt32, `TIME`→Int32, `DT`→Byte array of 8, `STRING`→String.
- Security None, anonymous (policy id `anonymous`), read-only nodes. Unknown ids give `BadNodeIdUnknown`
  (e.g. `DB_Ausgabe_Anzeige_Monitor`, as on the PLC).
- TCP buffers are capped at 8192 bytes (`--buffer`), so a 100-node read is a multi-chunk message, as it may be on
  the PLC.

Start (Node.js 18+; first time `npm ci` in `tools/fake-plc`):

```powershell
cd apps\kmw-gateway\tools\fake-plc
npm ci                                   # once; installs node-opcua 2.187.26 into node_modules (git-ignored)
node fake-plc.js                         # static values from the CSV, opc.tcp://localhost:4840
node fake-plc.js --simulate              # parts move, counters count, fill level changes
node fake-plc.js --simulate --port 48400 --tick 1000 --dwell 5
```

Options: `--port` (default 4840), `--csv <path>` (default: the survey CSV), `--simulate`, `--tick ms` (default 3000),
`--dwell s` (min time a part stays in a compartment/station, default 20), `--token-lifetime ms` (max secure channel
lifetime the server grants, default 600000), `--buffer bytes` (default 8192). Stop with Ctrl+C (or kill the
`node` process). **Do not leave it running.**

`--simulate`, every tick:

1. a part at an output station `DB_Daten_Transport.Station.Austransport[s].Position[0]` older than `--dwell` is
   cleared (strings `""`, `Element_ID` `"0"`, numbers 0);
2. the oldest part in `DB_Puffer_Daten.Puffer_1.Fach[i].Position[0]` older than `--dwell` moves (all 9 record
   members together) to a free station `Position[0]`; a sash (Funktionsnummer 200/802) counts
   `Stueckzahl_Vollstaendiges Element_Gesamt/_Tag` +1;
3. the part at `DB_Daten_Transport.Station.Eckenputzer` moves to the first free `Fach[i].Position[0]`
   (`Stueckzahl_Einzelelement_Gesamt/_Tag` +1) and a new part appears at the Eckenputzer (order 70001, 70002, …,
   frame 100 then sash 200 with the same `Element_ID`, 14-digit `Scan_ID`);
4. `DB_Logik_HMI.Logik.Puffer_Fuellstand.Anzahl_freie_Faecher` / `Prozent_Belegt` are recomputed (a Fach counts as
   used when any of its 5 positions has a `Scan_ID`).

Steps 2 and 3 happen at random with rates that swap every 2 minutes, so the buffer fills and drains. Parts already
in the CSV count as having entered at server start. Each tick prints one log line.

## UaProbe (`tools/UaProbe`)

Read-only command line reader on top of `UaClient` (no write code exists).

```powershell
cd apps\kmw-gateway
& C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe -nologo -langversion:5 -target:exe -out:tools\UaProbe\bin\UaProbe.exe tools\UaProbe\UaProbe.cs src\Ua\UaBinary.cs src\Ua\UaChannel.cs src\Ua\UaClient.cs src\Common\INodeReader.cs
tools\UaProbe\bin\UaProbe.exe opc.tcp://localhost:4840 i=2258 'ns=3;s=\"DB_HMI\".\"Produktionsdaten\".\"Stueckzahl_Einzelelement_Gesamt\"'
tools\UaProbe\bin\UaProbe.exe opc.tcp://localhost:4840 --file nodes.txt --repeat 5 --interval 2000
```

Windows PowerShell 5.1 strips plain `"` from native arguments, hence `\"`; or put the ids in a file (one per line,
or lines copied from the survey CSV). Output: `node id <TAB> .NET type <TAB> value`. Options `--batch N`,
`--timeout ms`, `--repeat N`, `--interval ms`.

## Client tests

```powershell
cd apps\kmw-gateway
powershell -ExecutionPolicy Bypass -File tests\Ua\run-ua-tests.ps1            # ~5 min
powershell -ExecutionPolicy Bypass -File tests\Ua\run-ua-tests.ps1 -Quick     # skips the soak test
```

It builds `tests\Ua\bin\UaClientTest.exe` and `UaProbe.exe`, starts the fake PLC on port 48401 (static values),
runs the tests below and always stops the fake PLC at the end.

| Test | What |
|---|---|
| `selftest` | Node id parsing/encoding, Variant decoding of every supported type, arrays, unknown types → `NodeError`, DataValue status, endpoint parsing, clear exception for a closed port |
| `probe` | UaProbe reads server time, a counter, and a node that does not exist |
| `full` | All 7338 CSV nodes in one `Read` call (74 requests of 100), every value and .NET type compared with `value_1`; also one 1000-node request (multi-chunk both ways) |
| `soak` | ~300 nodes (47×5 buffer `Scan_ID`s, every station slot's `Scan_ID`/`Element_ID`, Eckenputzer record, counters, fill, `DB_Status`) every second for 150 s with a requested channel lifetime of 60 s: values verified, ≥1 channel renewal, 40 s idle in the middle (longer than the 30 s session timeout) survived through keep-alive reads |
| `timeout` | A request times out (1 ms) while the socket stays in step: `Read` throws, the session is closed politely (`SessionClosed`) within ~2 s, `Dispose` of the broken client is instant; a healthy `Dispose` closes its session |
| `drop` | The fake PLC is killed while the client reads: `Read` throws `UaException` with a clear message, later calls throw at once, reconnecting with a new `UaClient` works once the server is back |
