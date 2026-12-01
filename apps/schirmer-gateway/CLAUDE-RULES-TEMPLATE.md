# Claude rules and working method for a production machine PC — template

This is the set of rules, permission settings and working method used on the Schirmer line PC at Ventisol
(2026-11-25), generalised so it can be reused on the next machine, whatever its brand. It has four parts:

1. `CLAUDE.md` template — the rules Claude must follow on the PC
2. `settings.json` template — hard blocks that back up the rules
3. Working method — the order of work that proved safe
4. Lessons from the first machine

Replace everything in `<angle brackets>`. Put the files in `C:\Users\<user>\.claude\` on the machine PC
before the first session, and start the first session by asking Claude to read them and to investigate
read-only.

---

## Part 1 — `CLAUDE.md` template

Save as `C:\Users\<user>\.claude\CLAUDE.md`.

```markdown
# PRODUCTION MACHINE — READ BEFORE DOING ANYTHING

This PC controls a **live production line** at **<customer>**.
- Machine brand: **<brand>**
- Main program: **<control / HMI program>**
- Communicates with **industrial PLCs** <and whether a soft-PLC runs on this PC itself>
- It is in active production use at all times.

## ABSOLUTE RULES (no exceptions, even if asked casually)

1. **Never interrupt production in any way.**
2. **Never delete anything** — files, folders, registry keys, services, tasks, users, network config, nothing.
3. **Never stop, kill, restart, or pause** any process, program, service, driver, scheduled task, or network/PLC connection.
4. **Never restart, shut down, log off, lock, or relog** the PC, and never do anything that triggers or requires a reboot/relog (Windows Update, driver/software installs, policy changes, etc.).
5. **Never edit, move, rename, or overwrite** files used by production — the machine program's files, configs, databases, logs, PLC-related files, or anything in their folders.
6. **Never change system or network settings** (IP, firewall, adapters, services startup type, registry, time sync, power settings, environment variables).
7. **Never install or uninstall software**, update packages, or run installers.
8. **Never send traffic to the PLCs** or open connections to production devices (no ping sweeps, port scans, or test writes on the machine network).

## How to work on this machine
- **Investigation is read-only** and must be **lightweight**: no heavy recursive scans of whole drives, no CPU/disk-intensive operations, no long-running loops. Prefer targeted queries (Get-Process, Get-Service, Get-CimInstance, netstat, reading specific files).
- Reading files is OK; **opening files in a way that locks them is not** — always open production files with full sharing (read + write + delete allowed for others).
- Write anything you create only to the Claude scratchpad or `C:\Users\<user>\.claude\` — never into production folders.
- If any action has even a small chance of affecting production, **stop and ask the user first**, explaining the risk.
- When in doubt: **don't**.

## Enforced blocks (settings.json)
`C:\Users\<user>\.claude\settings.json` contains hard permission rules that back up the rules above:
- **Deny** (always refused): stopping/killing processes, stopping/restarting/changing services, reboot/shutdown/logoff, deleting or clearing files, network/adapter/IP/DNS/firewall changes, removing drive mappings, ping/port scans, installs/uninstalls/updates, registry writes, scheduled task changes, time/power settings, and file-tool edits in the production folders, `C:\Windows`, `C:\Program Files*`, `C:\ProgramData` and the production drives.
- **Ask** (needs the user's OK each time): moving/renaming/copying files, shell writes, Start-Process, web requests.
- These rules match command text only. They are a safety net, **not** a replacement for the rules above. Never try to get around a block (aliases, scripts, encoded commands, other tools). If a task seems to need a blocked action, stop and tell the user.
- Never edit, weaken or remove these deny/ask rules without the user's explicit approval.

## Context gathered about this machine
@C:\Users\<user>\.claude\production-context.md

## Our own services on this machine
<Filled in once something is installed: service names, what they do, where their README is, and
"Do not stop, restart, reconfigure or remove them; service changes need the user in an elevated prompt.">
```

`production-context.md` is written by Claude in the first session, from the read-only investigation. It
should list: hardware and Windows version; whether a soft-PLC runs on the PC (then CPU load matters);
the machine program's folders, processes and data files; every network adapter with its purpose, marking
the fieldbus and device networks that must never get traffic; mapped drives; remote access tools;
Windows Update state.

---

## Part 2 — `settings.json` template

Save as `C:\Users\<user>\.claude\settings.json`. Replace the first block of `Edit(...)` lines with the
production folders and drives of the machine at hand; keep the rest as it is.

```json
{
  "permissions": {
    "deny": [
      "Edit(//c/<machine program folder>/**)",
      "Edit(//c/<PLC runtime folder>/**)",
      "Edit(//c/Windows/**)",
      "Edit(//c/Program Files/**)",
      "Edit(//c/Program Files (x86)/**)",
      "Edit(//c/ProgramData/**)",
      "Edit(//<production data drive letter>/**)",
      "Edit(//<mapped customer share drive letter>/**)",
      "PowerShell(Stop-Process*)", "PowerShell(kill*)", "PowerShell(spps*)", "PowerShell(taskkill*)", "PowerShell(Debug-Process*)",
      "PowerShell(Stop-Service*)", "PowerShell(Restart-Service*)", "PowerShell(Suspend-Service*)", "PowerShell(Set-Service*)",
      "PowerShell(Remove-Service*)", "PowerShell(New-Service*)", "PowerShell(sc.exe*)", "PowerShell(sc *)",
      "PowerShell(net stop*)", "PowerShell(net start*)", "PowerShell(net use*)", "PowerShell(net pause*)",
      "PowerShell(Restart-Computer*)", "PowerShell(Stop-Computer*)", "PowerShell(shutdown*)", "PowerShell(logoff*)",
      "PowerShell(tsdiscon*)", "PowerShell(rundll32*)",
      "PowerShell(Remove-Item*)", "PowerShell(rm *)", "PowerShell(del *)", "PowerShell(erase *)", "PowerShell(rd *)",
      "PowerShell(rmdir*)", "PowerShell(ri *)", "PowerShell(Clear-Content*)", "PowerShell(clc *)", "PowerShell(Clear-Item*)",
      "PowerShell(Clear-RecycleBin*)", "PowerShell(Format-Volume*)", "PowerShell(diskpart*)", "PowerShell(cipher*)",
      "PowerShell(Disable-NetAdapter*)", "PowerShell(Restart-NetAdapter*)", "PowerShell(Set-NetAdapter*)",
      "PowerShell(Set-NetIPAddress*)", "PowerShell(New-NetIPAddress*)", "PowerShell(Remove-NetIPAddress*)",
      "PowerShell(Set-NetIPInterface*)", "PowerShell(Set-DnsClient*)", "PowerShell(Set-NetFirewall*)",
      "PowerShell(New-NetFirewall*)", "PowerShell(Remove-NetFirewall*)", "PowerShell(netsh*)",
      "PowerShell(ipconfig /release*)", "PowerShell(ipconfig /renew*)", "PowerShell(Remove-SmbMapping*)", "PowerShell(Remove-PSDrive*)",
      "PowerShell(ping*)", "PowerShell(Test-Connection*)", "PowerShell(Test-NetConnection*)", "PowerShell(nmap*)",
      "PowerShell(msiexec*)", "PowerShell(winget*)", "PowerShell(choco*)", "PowerShell(Install-*)", "PowerShell(Uninstall-*)",
      "PowerShell(wusa*)", "PowerShell(UsoClient*)", "PowerShell(dism*)", "PowerShell(sfc*)", "PowerShell(bcdedit*)",
      "PowerShell(powercfg*)", "PowerShell(w32tm*)", "PowerShell(Set-Date*)",
      "PowerShell(reg add*)", "PowerShell(reg delete*)", "PowerShell(reg import*)", "PowerShell(reg copy*)",
      "PowerShell(Set-ItemProperty*)", "PowerShell(New-ItemProperty*)", "PowerShell(Remove-ItemProperty*)",
      "PowerShell(Rename-ItemProperty*)", "PowerShell([Environment]::SetEnvironmentVariable*)",
      "PowerShell(schtasks*)", "PowerShell(Disable-ScheduledTask*)", "PowerShell(Stop-ScheduledTask*)",
      "PowerShell(Unregister-ScheduledTask*)", "PowerShell(Set-ScheduledTask*)"
    ],
    "ask": [
      "PowerShell(Move-Item*)", "PowerShell(mv *)", "PowerShell(move *)", "PowerShell(Rename-Item*)", "PowerShell(ren *)",
      "PowerShell(Copy-Item*)", "PowerShell(Set-Content*)", "PowerShell(Add-Content*)", "PowerShell(Out-File*)",
      "PowerShell(New-Item*)", "PowerShell(Start-Process*)", "PowerShell(Invoke-WebRequest*)", "PowerShell(Invoke-RestMethod*)"
    ]
  }
}
```

Things to know about these blocks:
- A deny rule refuses the **whole command** it appears in. A read-only check that also contains, for
  example, `netsh` or `w32tm` is refused as a whole; leave that part out.
- The user does the service work (create, start, stop) in an administrator PowerShell. Claude hands over
  the exact lines.
- Stopping a process Claude itself started is also blocked. Start test runs with a time limit
  (`--run-for=N`) so they end by themselves.

---

## Part 3 — Working method

The order below is what was done on the first machine. Each step ends with something the user can check.

### Step 1 — Investigate, read-only
- Read the rules. Look at processes, services, adapters, drives, the machine program's folders.
- Write `production-context.md`. Mark what is production-critical and which networks are off limits.
- Find where the machine records what it does: log files, their rotation, the Windows event log, order or
  job files, databases. Prefer text logs and files the machine already writes over anything that needs a
  connection to the PLC.
- Work out what an "order" is on this machine (job, lot, batch, program, customer order) and which event
  marks a finished unit.

### Step 2 — Agree what to report
Ask the user and write the answers into the README: the order unit, what counts as one produced unit,
the idle limit (10 minutes on the first machine), how long to keep data locally, and whether customer
names may be included.

### Step 3 — Build the collector
- Use only what is already on the PC. On Windows that is .NET Framework 4.8 and its in-box C# compiler
  (`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`, C# 5, no NuGet).
- Open every production file read-only with full sharing; never lock, write, move or delete outside the
  program's own data folder; refuse to start if the data folder points into a production folder.
- Run at idle priority; poll slowly (15 s); a failure in one source must not stop the others; no error
  path may end the service.
- Store raw events locally first (one JSON line per event, one file per day), then derive summaries.
- Back-fill from the existing logs, compare with what the operator sees, then let the user install it as a
  service.

### Step 4 — Gather the OptiCloud side before designing the sender
- Read `github.com/Optipeople/optipeople.integrations` (channels, payloads, gotchas, open questions).
- Read the existing setup through the External API with the account's access code: machine record
  (counters configured), device pairing and last activity, existing lists, what other integrations at the
  customer already send. Check whether something else already sends for the device.
- Inputs needed from OptiPeople: machine id, IoT device connection string, counter internal names, External
  API access code, and a service account if a list must be created.

### Step 5 — Build the sender as a separate program
- It only reads the collector's data and writes only its own folder.
- Machine data (order start, state, counters, heartbeat) goes to IoT Hub with the event's own time in UTC.
  Per-unit detail goes to a list through the External API upsert, keyed so that repeats are harmless.
- Prepare first, send second: everything to be sent is written to an outbox file before sending, and a
  "sent up to" pointer is saved after each acknowledgement. A restart continues without loss or repeats.
- Make the preparation a pure function of the events in time order, so the state can be rebuilt after a
  restart by replaying without output.
- Counters are deltas: never send the same count twice, keep two entries of one counter at least 1 s apart.
- Timeouts everywhere, back-off on failure, a bounded queue, and a master switch in the config.

### Step 6 — Dry run, then one day, then the rest
- A dry-run mode writes exactly what would be sent to files and prints totals per day. Look at the totals
  before sending: the order-switching problem on the first machine was only visible here.
- Send the oldest day only (a "hold after" setting), read the counters back from OptiCloud, and let the
  user look at the portal.
- Only then send the rest — **at the normal pace**.

### Step 7 — Install, verify, document
- The user installs the service; Claude checks the log, the service state and the data in OptiCloud.
- Compare collector and OptiCloud per time window for the live period.
- Check the PC clock against the server (HTTP `Date` header).
- Update the READMEs and write a handover report.

---

## Part 4 — Lessons from the first machine

1. **Do not send faster than one IoT message per 5 seconds per device, not even once.** A burst at one per
   250 ms was acknowledged by the hub, but about 16 % of the counts never arrived, and messages sent at
   normal pace in the half hour after the burst were also lost. Lost messages cannot be picked out and resent
   safely, because counters are deltas.
2. **An acknowledgement from the hub does not mean OptiCloud booked the data.** Always read back
   (`ExternalGetUnitsProduced`, heartbeats, latest stop) and compare with the source.
3. **`ExternalGetUnitsProduced` takes `from`/`to` as local time**; a `Z` is ignored.
4. **Check the PC clock.** The first machine was 239 s ahead of the server; all its data is stamped late by
   that much. Changing the clock is a production setting — raise it, do not touch it.
5. **Input and output of a line are out of step.** If the order is switched on events from the infeed while
   units are counted at the outfeed, the order flips back and forth. Let the order follow the same event
   that counts the units.
6. **A service runs as LocalSystem:** no mapped drives, no access to the customer's file shares. Anything
   needed from a share must be available locally, or fetched while running as the logged-in user.
7. **A service whose work has ended must stop itself.** Otherwise it shows "Running" and does nothing.
8. **Only one copy may run** (named mutex). A test run from a session blocks the service until it ends, and
   Claude cannot end it early — give test runs a time limit.
9. **A running exe can be renamed but not overwritten.** New builds are swapped in by renaming; nothing has
   to be stopped until the user restarts the service.
10. **Opening a file for reading can still block the program that writes it.** Always allow read, write and
    delete sharing on files another program owns, including when copying or zipping them.
11. **Secrets pasted into the chat stay in the transcript.** Keep them in one config file only; never in
    source, READMEs or reports. Consider rotating them after the work.
12. **OptiCloud has one order per machine at a time and no "end order".** If the machine works on several
    customer orders at once, pick the unit the machine itself works on as the order and put the per-order
    detail in a list.
