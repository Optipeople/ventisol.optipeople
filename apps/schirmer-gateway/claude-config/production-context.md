# Production context — Ventisol / Schirmer line PC
Gathered read-only on 2026-11-25. Everything listed here is PRODUCTION-CRITICAL unless stated otherwise. Do not touch.

## Hardware / OS
- Beckhoff Automation industrial PC, model C66xx-0050, hostname `SE-0001-0807_00` (WORKGROUP)
- Intel i7-6700, 2 cores, 16 GB RAM
- Windows 10 IoT Enterprise LTSC 21H2 (10.0.19044), user `user`
- eGalax touchscreen (xTouchMon)
- Drives: C: (system + production), D: (local data), **V: = `\\win2012.ventisol.local\Schirmer 2`** (Ventisol server share, live SMB connection to 10.10.122.25)

## TwinCAT 3 (soft-PLC running ON THIS PC, real-time)
- TwinCAT 3.1.4024.53, `SysStartupState=5` (Run mode), AMS Net ID starts 192.168.191.11
- **The PLC runs on this PC itself, so CPU/RAM load on this PC can affect real-time control. Keep all activity light.**
- Services (all critical): TcSysSrv (TCATSysSrv, ADS port 48898/8016), TcEventLogger, TcNcI, TcMcGst (NC motion), TcpIpServer (TF6310), TcReportingServer, TcXmlDataSrv, TcUpsSrv, TF3300 Scope Server, TcAdsGitServer
- UI: TcSysUI.exe (C:\TwinCAT\3.1\System)
- Beckhoff IPC diagnostics: DevMgrSvr-UA, Modular Device Profile (MDP)

## Schirmer BAZ application
- Project root: `C:\OrdnerTC\Schirmer\SE-0001-0807-2645-Ventisol\Projekt\` (machine/order no. SE-0001-0807-2645)
- Shared servers: `C:\OrdnerTC\Server\`; other: `C:\OrdnerTC\prod`, `C:\OrdnerTC\RemoteControl`
- Processes (started at boot via projAutostart):
  - projAutostart.exe, projNetSchirmer.exe (v1.2.5.29 per marker files; talks to TwinCAT via ADS)
  - HMI-CP.exe (operator HMI, `Projekt\Shell\HMI-CP\`)
  - projServerManager.exe (`Projekt\Server\`)
  - From `C:\OrdnerTC\Server\`: projServerBAB, projServerStahlBAB, projServerXMLProd, projServerPRODStat, projServerProfildat (x3), projServerPrint (x2)
- Key data: prog.mdb, LanguageStrings_AutoStart.mdb, folders Prod, Profil, XML, NCDaten, SPS-Fehler, SPS-Hand, system, Maschdat, MaschKonst, BDE, ProductionLog (actively written)

## Network adapters
| Adapter | IP | Purpose |
|---|---|---|
| X113_Frei | 192.168.10.80 / gw 192.168.10.1, DNS 10.10.122.10 | Company network (Ventisol server, internet) |
| FC9024_Slot6_X1_EtherCAT1_BK | TwinCAT driver | **EtherCAT fieldbus 1** |
| FC9024_Slot6_X2_EtherCAT2_EK | TwinCAT driver | **EtherCAT fieldbus 2** |
| FC9024_Slot7_X1_Stahllaenge_SLA1 | 192.168.193.31 | Steel-length unit SLA1 (ADS peer 192.168.193.32) |
| FC9024_Slot6_X4_Drucker_ED1_Intermec | 192.168.5.1 | Intermec label printer 192.168.5.2:9100 |
| X112_Frei, Slot6_X3, Slot7_X2/X3/X4 | (disconnected) | unused |

## Remote access present
- TeamViewer service (running from `C:\Users\user\AppData\Local\Temp\TeamViewer\`, an unusual location), OpenSSH server (port 22), RDP (port 3389)

## Other
- Windows Update: wuauserv Manual/stopped, UsoSvc running (an update could still trigger a reboot; do not change it without the user's approval)
- Adobe ARM, Edge Update, Windows Search present (non-production, but still do not stop them)
