# Context — what is known about the KMW PLC

| File | What |
|---|---|
| `opcua-survey-2026-11-25.txt` | Read-only OPC UA survey of the S7-1500 (connection, all 24 data blocks, element record, open questions). The line was stopped in fault, so nothing moved. |
| `opcua-all-nodes-2026-11-25.csv` | Every readable node (7339): `path;node_id;type;value_1;value_2;changed`. The fake PLC serves exactly these. |
| `live-check-2026-12-01.md` | Read-only live check: two manual outputs observed, station slots never clear, buffer/carriage overlap, PLC clock UTC +204 s, read speed, network. Overrides the survey where they differ. |

Where these disagree with the design, `../README.md` section "Live check 2026-12-01" is the decision.
