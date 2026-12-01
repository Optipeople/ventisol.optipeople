# Schirmer gateway in this repo

Source and documentation of the Schirmer BAZ collector and sender, taken from the handover zip
`context/optipeople-collector-handover-2026-11-25.zip` (2026-11-25). The running copy lives on the
Schirmer line PC in `C:\Users\user\.claude\optipeople-collector\`; this is the reference copy.

Differences from the zip:
- No `data\` folders (customer names) and no `.exe` files.
- The two `.exe.config` files are in `config\` (the repo ignores `bin\`). The secrets in
  `OptipeopleSender.exe.config` are placeholders; the real values exist only on the PC.

Read `HANDOVER.md` first, then `README.md` (collector) and `sender\README.md`.
