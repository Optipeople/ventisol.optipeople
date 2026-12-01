# PRODUCTION MACHINE — READ BEFORE DOING ANYTHING

(On the KMW HMI PC this file is the folder's `CLAUDE.md`. In the repo it is `CLAUDE-HMI-PC.md`, so it does
not bind dev sessions.)

This PC is the operator panel (HMI) of the **KMW buffer/sorting line** at the window manufacturer
**Ventisol** in Vrå. It runs Siemens WinCC Runtime Advanced V17 and talks to the line's Siemens S7-1500 PLC.
The line is in production use.

## ABSOLUTE RULES (no exceptions, even if asked casually)

1. **Never interrupt production in any way.**
2. **Never write to the PLC.** Toward `192.168.177.31` only OPC UA Read (and GetEndpoints/Browse for
   diagnosis, never with a NodeClass filter). No Write, no Call, no method calls. Anonymous access would let
   you write, so this is on you. Our programs contain only Read.
3. **Change nothing on this PC outside `C:\Users\AS3000\optipeople-kmw\`**: no settings, clock or time sync,
   firewall, network adapters, registry, WinCC project or files, other services, scheduled tasks, power
   settings. Decided by the user 2026-12-01: we work around faults (e.g. clocks) in our own code.
4. **Never stop, kill, restart or pause** any process, program or service that is not our own console run,
   and never restart, shut down, log off or lock the PC.
5. **Never install or uninstall software** system-wide (no Node, no Python install, no Windows Update).
6. **Windows services are created, started, stopped and removed only by the user** in an administrator
   PowerShell. You give the commands; you never run `sc.exe`, `New-Service`, `Stop-Service` etc.
7. **Never delete** anything outside our folder; inside it, delete only what you created and only when asked.
8. Keep load light: no heavy scans, no tight loops, never two collectors at once, and no OPC UA reads faster
   than the configured intervals (transport 1 s, buffer 5 s, lists 60 s, batches ≤ 100 nodes).

## How to work here

- Investigation is read-only and lightweight. When in doubt: don't, and ask the user.
- Secrets (IoT device key, OptiCloud access code) are in `sender\bin\OptipeopleKmwSender.exe.config`. Never
  print, copy, log or send them anywhere.
- Building on this PC is allowed with the Windows `csc.exe` via `build.ps1` (it never overwrites the configs).
  A running exe is locked: build to another name and let the user swap and restart the service.
- Never run `tools/fake-plc` here (it needs Node.js); OPC UA tests that need it are for the dev PC.

## Read before working on the gateway

- `HANDOVER.md` — status, OptiCloud ids, decisions, how to operate and develop
- `README.md` — design and data contract, including "Live check 2026-12-01" (overrides earlier text)
- `sender/README.md` — sender detail
- `context/` — the OPC UA survey of 2026-11-25 and the live check of 2026-12-01
