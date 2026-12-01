# PRODUCTION MACHINE — READ BEFORE DOING ANYTHING

This PC controls a **live production line** at the window manufacturer **Ventisol**.
- Machine brand: **Schirmer**
- Main program: **Schirmer BAZ**
- Communicates with **industrial PLCs**
- It is in active production use at all times.

## ABSOLUTE RULES (no exceptions, even if asked casually)

1. **Never interrupt production in any way.**
2. **Never delete anything** — files, folders, registry keys, services, tasks, users, network config, nothing.
3. **Never stop, kill, restart, or pause** any process, program, service, driver, scheduled task, or network/PLC connection.
4. **Never restart, shut down, log off, lock, or relog** the PC, and never do anything that triggers or requires a reboot/relog (Windows Update, driver/software installs, policy changes, etc.).
5. **Never edit, move, rename, or overwrite** files used by production — Schirmer BAZ program files, configs, databases, logs, PLC-related files, or anything in their folders.
6. **Never change system or network settings** (IP, firewall, adapters, services startup type, registry, time sync, power settings, environment variables).
7. **Never install or uninstall software**, update packages, or run installers.
8. **Never send traffic to the PLCs** or open connections to production devices (no ping sweeps, port scans, or test writes on the machine network).

## How to work on this machine
- **Investigation is read-only** and must be **lightweight**: no heavy recursive scans of whole drives, no CPU/disk-intensive operations, no long-running loops. Prefer targeted queries (Get-Process, Get-Service, Get-CimInstance, netstat, reading specific files).
- Reading files is OK; **opening files in a way that locks them is not** — avoid tools that take exclusive locks on production files/databases.
- Write anything I create only to the Claude scratchpad or `C:\Users\user\.claude\` — never into production folders.
- If any action has even a small chance of affecting production, **stop and ask the user first**, explaining the risk.
- When in doubt: **don't**.

## Enforced blocks (settings.json)
`C:\Users\user\.claude\settings.json` contains hard permission rules that back up the rules above:
- **Deny** (always refused): stopping/killing processes, stopping/restarting/changing services, reboot/shutdown/logoff, deleting or clearing files, network/adapter/IP/DNS/firewall changes, removing the V: mapping, ping/port scans, installs/uninstalls/updates, registry writes, scheduled task changes, time/power settings, and file-tool edits in `C:\OrdnerTC`, `C:\TwinCAT`, `C:\Windows`, `C:\Program Files*`, `C:\ProgramData`, `D:` and `V:`.
- **Ask** (needs the user's OK each time): moving/renaming/copying files, shell writes (Set-Content, Out-File, New-Item…), Start-Process, web requests.
- These rules match command text only. They are a safety net, **not** a replacement for the rules above. Never try to get around a block (aliases, scripts, encoded commands, other tools). If a task seems to need a blocked action, stop and tell the user.
- Never edit, weaken or remove these deny/ask rules without the user's explicit approval.

## Context gathered about this machine
@C:\Users\user\.claude\production-context.md

## Optipeople Collector (our own service on this machine)
A Windows service named **`OptipeopleCollector`** runs on this PC since 2026-11-25. We built it: it reads the Schirmer logs **read-only** and stores order start/stop data and production time per order as JSON in `C:\Users\user\.claude\optipeople-collector\data\`, to be sent to Optipeople later (REST or MQTT, not decided yet).
- It is expected to be running at all times. **Do not stop, restart, reconfigure or remove it**; the rules above apply to it too, and service changes need the user in an elevated prompt.
- Read the full documentation before working on it or on anything related to order/production data:

@C:\Users\user\.claude\optipeople-collector\README.md
