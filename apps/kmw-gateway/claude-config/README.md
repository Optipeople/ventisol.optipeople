# Claude config for the KMW HMI PC

- `settings.json` — hard permission blocks for Claude Code on the HMI PC (adapted from the Schirmer PC):
  denies stopping processes/services, `sc.exe`, reboot, deletes, network/firewall/time/registry changes,
  installs, ping/port scans and edits under Windows, Program Files and ProgramData (Siemens WinCC).
  Moving/copying/writing files and web requests need approval each time. Install it as
  `C:\Users\AS3000\.claude\settings.json` (the user decides; merge with an existing file).
- The rules themselves are in `../CLAUDE-HMI-PC.md`, which is the folder's `CLAUDE.md` in the install package.

The blocks match command text only; they back up the rules, they do not replace them.
