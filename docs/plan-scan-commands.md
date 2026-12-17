# Plan: command cards Start, Pause and Hold (Arbejdsform "Session")

Feature #1 from Ventisol's feedback of 2026-11-25. Steps 1 to 13 of §10 are built (1 to 4 on
2026-11-25, 5 to 13 on 2026-11-30); step 14, the docs and the rollout with Ventisol, is not done. What
was built differently from this plan is in §12, As built.
Features #2 (packing checklist and pallet building at packing, Arbejdsform `Pakning`,
[`plan-packing-checklist.md`](plan-packing-checklist.md)) and #3 (pallet data, ids `VS-PL-<10 digits>`,
printing and the portal's pallet views, [`plan-pallet-labels.md`](plan-pallet-labels.md)) are planned
on top of the barcode classification (§3), the Arbejdsform setting (§4) and the `Event` column with
`Direction = Mark` (§6) defined here. Steps 2 to 4 of §10 must land before either of them.

What happens to an element still running at a station's shift end is planned in
[`plan-shift-end.md`](plan-shift-end.md), for every Arbejdsform. It writes the `Event` value `ShiftEnd`.

Read with: [`opticloud-scans.md`](opticloud-scans.md) (table, Writing, Rules, Orders on machines),
[`read-model.md`](read-model.md) (pairing, split time), [`../apps/station/README.md`](../apps/station/README.md).

Where this plan makes a judgment call it says **Decision:** with one line of why.

## 1. What Ventisol asked for

- More barcodes the scanner understands, not only element labels: **Start**, **Pause** and **Hold**,
  printed as command cards at the station.
- Purpose: count active time per order more precisely. The operator can go on a break (Pause), or a
  pane breaks or something odd happens and the work goes on Hold.
- The "multiple order issue": the operator would rather scan Start, then every element he will work
  on, then Hold when he is done with all of them, than scan each element in and out.
- Not every station works like that. Simple stations keep today's scan-to-start, scan-to-stop. So it
  is a setting per station.

## 2. How it works on the floor

Each station has a set of three cards: START, PAUSE, HOLD. The scanner says which station a card is
for, so the cards are the same at every station.

### 2.1 Enkel station (unchanged)

Exactly as today. Scan an element: it starts. Scan it again: it stops. With "Max i gang" 1 a
different element switches. A command card here is refused and nothing is stored:
`Kortet bruges ikke her` / `Station 10 kører Enkel` (the shared message of §3.1).

### 2.2 Session station: the normal day

1. The operator scans the elements he will work on, one by one. Each goes on the station's ready
   list (klar): no clock runs, nothing is stored. Tile per scan: `Klar – 3 elementer` /
   `Scan Start for at starte tiden`. The tile shows `Klar` and the elements greyed, no timer.
   Scanning a ready element again takes it off the list (`Fjernet fra klar` /
   `Ordre 58556 · Pos. 5 · stk. 3 · 2 klar`), nothing stored.
2. He scans **START**. Every ready element is scanned in at the START time, 1 ms apart in the order
   they were scanned ready (§5.2). Tile: `Startet – 3 i gang` / `Tiden kører for 58556 (2), 58557 (1)`
   (one element: its line). One row per element with its own timer, as on a "Max i gang" station.
3. An element scanned while the session runs starts at once (`Startet – 4 i gang` / the element).
   START with nothing ready opens the session (`Startet` / `Scan elementerne, og Hold når du er
   færdig`, the tile `Klar – scan elementer`), and each element then starts at its own scan.
4. He finishes one early: scanning it again scans that one out (`Scannet ud`), the rest go on.
5. He scans **HOLD** when he is done with all. Every element in progress is scanned out.
   Tile: `Hold – 3 afsluttet` / `58556 (2), 58557 (1) · 1 t 12 min`. The station is idle.

**Decision (Ventisol, 2026-12-01):** the clock starts at START, not at the element scan. Why:
operators scan the elements they will produce first, then START when they begin (§12).

### 2.3 Session station: a break

1. Elements are in progress. He scans **PAUSE**. Every element is scanned out, marked as paused.
   Tile: `Pause` / `3 elementer på pause · tiden er stoppet`. The tile turns grey with
   `PAUSE` and how long the pause has lasted (`Pause 0:12:40`); the element rows stay, with frozen
   timers.
2. He comes back and scans **START**. Every paused element is scanned in again.
   Tile: `Fortsætter` / `3 i gang igen`. The timers go on from where they stopped.
3. An element scanned during the pause is refused, nothing stored:
   `Pause – scan Start først` / `Ordre 58556 · Pos. 5 · stk. 3 er ikke startet`.

### 2.4 Session station: something goes wrong

- One pane breaks: he scans that element again. It is scanned out, the others go on.
- Everything has to stop (the table is needed for something else): he scans **HOLD**. Every element
  is scanned out, as in 2.2.
- A held or scanned-out element is picked up again by scanning it, here or at any other station.
  That is a new pass, as today (rework rules unchanged).

**Decision:** HOLD means "stop all, the session ends". It does not mean "unfinished". Why: Ventisol
uses Hold both for "done with all" and for "something odd happened", so the scans cannot tell the
two apart. **Decision (Ventisol, 2026-11-25):** Hold needs no reason for now. `VS-HOLD-<WORD>` stays
reserved for reason cards later (§3.1) and reads as Unknown until then.

### 2.5 Session station: shortcuts and mistakes

- An element scanned with no session is ready, not started (2.2). A forgotten START loses no scan:
  the tile keeps saying `Klar` / `Scan Start for at starte tiden`, and START starts them.
- START while running: `Allerede i gang` / `3 i gang`. Nothing happens.
- PAUSE while paused: `Allerede på pause` / `Scan Start for at fortsætte`.
- PAUSE with nothing in progress (ready ones are not in progress), or HOLD with nothing in
  progress, paused or ready: `Intet i gang` / `Scan elementerne og Start først`.
- HOLD with only ready elements clears the list, nothing stored: `Hold – 3 elementer fjernet` /
  `Tiden blev ikke startet`.
- One element more than "Max i gang" (in progress and ready together): `Maks 4 i gang – scan en ud
  eller Hold`, not started.
- A `VS-` card the app does not know: `Ukendt kort` / `VS-XYZ`.

## 3. Barcodes

### 3.1 The scheme

Element labels are digits only. Every other barcode Ventisol prints for this system is Code 128
with a payload of capital letters, digits and `-`, always beginning `VS-`. So the two can never be
mistaken for each other, and a retail code (digits) is never a command.

| Payload | Kind | Owner | Meaning |
|---|---|---|---|
| `058556050103` (and the 11 and 14 digit forms) | Element | today | an element, rules unchanged (`Barcode.TryParseScan`) |
| `VS-START` | Command `Start` | #1 | Session: start a session, or go on after a pause |
| `VS-PAUSE` | Command `Pause` | #1 | Session: stop every clock at the station, keep the elements |
| `VS-HOLD` | Command `Hold` | #1 | Session: stop every element, end the session |
| `VS-UNDO` | Command `Undo` | #2 | Pakning: take the piece added last off the open pallet and un-check it |
| `VS-PRINT` | Command `Print` | #2 (floor), #3 (printing) | Pakning: print the open pallet and close it |
| `VS-REPRINT` | Command `Reprint` | #2, #3 | Pakning: print the last pallet printed at the station again |
| `VS-CLEAR` | Command `Clear` | #2 | Pakning: scanned twice within 10 s, empty the open pallet |
| `VS-PL-<10 digits>` | Pallet | #3 (format), #2 (scan) | a pallet label; at Pakning it reopens that pallet. Format: `yyMMdd` + PC digit + 3-digit counter. Any other `VS-PL-…` is Unknown (`Ukendt pallelabel`) |
| `VS-SHIPPED` | proposed | #3 | mark a pallet shipped at loading (#3, open questions); Unknown until defined |
| `VS-HOLD-<WORD>` | reserved | future | a Hold with a reason. Decided: no reasons for now (§2.4); Unknown until then |
| any other `VS-<WORD>` | Unknown | | refused, `Ukendt kort` |

Rules for new words (features #2, #3 and later): one word of `A` to `Z`, at most 12 letters, or
`<WORD>-<value>`. Each new word is added to the registry in `Barcode.cs` and to this table. Words are
English; the Danish is on the printed card and the screen.

**Decision:** a known command at a station whose Arbejdsform does not use it is refused, nothing is
stored, with one shared message: `Kortet bruges ikke her` / `Station 30 kører Session` (the station's
name and Arbejdsform). The same goes for a pallet label at a station that is not `Pakning`.
Why: one rule the operator learns once, and each mode needs no texts for the other modes' cards.
Which words each mode uses:

| Arbejdsform | Uses |
|---|---|
| `Enkel` | no command, no pallet label |
| `Session` | `VS-START`, `VS-PAUSE`, `VS-HOLD` |
| `Pakning` | `VS-UNDO`, `VS-PRINT`, `VS-REPRINT`, `VS-CLEAR`, pallet labels (#2 §2) |

Pallets are built at the packing station (Ventisol, 2026-11-25), so there is no separate pallet mode
and no extra scanner.

**Decision:** no separate Resume, Done or Cancel card. Why: three cards are easier to keep at a
table than six, and each is a clear state: START = clocks run, PAUSE = clocks stop, HOLD = all done.
A second START or PAUSE does nothing (commands set a state; they do not toggle), so a double read or
a nervous second scan is harmless. A wrong element is taken back by scanning it again, as today.

### 3.2 Reading a payload

- Trim, upper-case.
- The separator after `VS` may arrive as `-` or `+`. Why: a Zebra cradle in keyboard mode on a
  Danish Windows layout types the US `-` key as `+`. In COM port mode (production) the bytes arrive
  as printed. Inside the payload (`VS+PL+2611251007`) the same goes.
- Only digits: the element rules, as today. A `VS` payload: the command registry. Anything else:
  Unknown (`Ukendt stregkode`, as today).

### 3.3 Classification in `Barcode.cs`

`Barcode` stays as it is. Next to it, one entry point the other features reuse:

```csharp
public enum ScanCommand { Start, Pause, Hold, Undo, Print, Reprint, Clear }

public abstract record ScanCode(string Raw);
public sealed record ElementCode(string Raw, Barcode Barcode, bool Strict) : ScanCode(Raw);   // Strict: passed TryParseScan
public sealed record CommandCode(string Raw, ScanCommand Command) : ScanCode(Raw);
public sealed record PalletCode(string Raw, string Number) : ScanCode(Raw);                   // exactly 10 digits (#3 §3)
public sealed record UnknownCode(string Raw, bool LooksLikeCommand) : ScanCode(Raw);          // true: began VS-

public static class ScanCodes
{
    public const string Prefix = "VS-";
    // New scans. inProgress: the station's elements in progress, so one can always be scanned out
    // (today's TryParseInProgress); also the paused ones (§5).
    public static ScanCode Classify(string? text, OrderHints? hints, IEnumerable<Barcode> inProgress);
}
```

Stored rows never hold a command as their barcode (§6), so `Barcode.TryParse` for stored scans is
unchanged.

## 4. The Arbejdsform setting

Per station in Opsætning, next to "Max i gang": **Arbejdsform**, a drop-down.

```csharp
public enum StationWorkMode { Enkel, Session, Pakning }
```

| Value | Shown as | Behaviour |
|---|---|---|
| `Enkel` | `Enkel (scan ind / scan ud)` | today's toggle; the default; every station after the update |
| `Session` | `Session (Start / Pause / Hold)` | this plan |
| `Pakning` | `Pakning (tjekliste og paller)` | feature #2; offered since 2026-11-30, saved only on a packing station |

- Stored in `settings.json` per station as `"workMode": "Session"`, as text. A file without it is
  `Enkel`. A value this version does not know (a newer app wrote it) reads as `Enkel` and the PC logs
  it once. **Decision:** read it as a string, not with the enum converter. Why: an unknown enum value
  makes the whole `settings.json` unreadable today.
- Independent of `StationKind` (Assembly, Packing) and of "Max i gang". A Session station takes "Max
  i gang" as the most elements in one session. Session with "Max i gang" 1 is allowed (Pause for a
  single element); Opsætning then shows a hint, `Session med Maks 1: ét element ad gangen`.
- A viewer shows it in Opsætning too, so a PC switched to Scan mode has it, but a viewer's state
  comes from the rows (§7.6), not from the setting.
- Not mirrored in the portal: the rows say what happened (§6), so the read model needs no setting.
- Changing it while a station has elements on pause: Opsætning warns
  `Station 30 har 3 elementer på pause. De afsluttes, når du gemmer.` and Gem ends them as a HOLD
  would (§5, `Mark` rows). Elements in progress stay in progress in either mode.

## 5. State and rules

### 5.1 The station (Session mode)

```
         element           START              PAUSE
  Idle ─────────▶ Ready ──────────▶ Running ───────▶ Paused
   ▲ ▲              │                ▲  │  ▲           │  │
   │ └── HOLD, ─────┘                │  │  └── START ──┘  │
   │     last one off                │  │                 │
   └──────────── START ──────────────┘  │                 │
   └──────────────────── HOLD ──────────┘                 │
   └──────────────────── HOLD ────────────────────────────┘
```

(START from Idle opens an empty session: Running with 0 elements.)

- **Idle**: nothing in progress, nothing paused, nothing ready.
- **Ready**: no session; 1 to "Max i gang" elements scanned ready, no clock running.
- **Running**: the session is open, 0 to "Max i gang" elements in progress, clocks running.
- **Paused**: the clocks are stopped. The elements that were in progress are kept as the paused set,
  with the time each had worked so far in this session.

Running with 0 elements, Paused with 0 elements and Ready exist only in memory: nothing is stored
for them, and a restart brings the station back as Idle. That loses nothing (no time runs). The
shift end clears the ready list too (§5.3).

### 5.2 One element at a Session station

| Element state | Element scanned | START | PAUSE | HOLD |
|---|---|---|---|---|
| not here | Running: In. Idle or Ready: ready, nothing stored. Refused beyond max (in progress + ready); refused while Paused | | | |
| ready | off the ready list, nothing stored | In at the START (event `Scan`) | nothing | off the list, nothing stored |
| in progress | Out (finished, the session goes on) | nothing | Out, event `Pause` | Out, event `Hold` |
| paused | refused, `Pause – scan Start først` | In, event `Resume` | nothing | `Mark`, event `Hold` |

- The rows are in §6. An Out by PAUSE carries `DurationSec` of the segment since its last In, as
  every Out does. So every reader that pairs In and Out already counts the right active time.
- Resume rows of one START are stamped 1 ms apart, in the order the elements were first scanned in.
  Why: the element scanned in last must stay the last after a restart, or OptiPeople gets a new run
  (`MachineOrders`, "the one scanned In last"). The Ins of the ready elements at a START are
  stamped the same way, in the order they were scanned ready.
- A paused element scanned at another station is an ordinary In there and leaves the paused set
  here. A later START here resumes the rest.
- The stop button on a tile row works as today on an element in progress (Out). On a paused row it
  ends that one element with a `Mark` / `Hold` row.

### 5.3 Edge cases

| Case | What happens | Why |
|---|---|---|
| START twice | second does nothing, `Allerede i gang` | commands set a state |
| PAUSE twice | second does nothing, `Allerede på pause` | same |
| PAUSE or HOLD at Idle | refused, `Intet i gang`, not stored | nothing to stop |
| Element while Paused | refused, not stored | resuming half a session silently would surprise; the message says what to do |
| Element at Idle | ready: no clock, nothing stored, until START | the clock starts at START (§2.2) |
| Ready elements at shift end, or a restart | the ready list is cleared, nothing stored | nothing was started, nothing to replay |
| Same card read twice within 2 s | ignored (`RepeatScans`) | the cradle reads twice; harmless anyway |
| Element beyond "Max i gang" | refused, `Maks 4 i gang – scan en ud eller Hold` | as today |
| Shift end while Running (a forgotten HOLD) | as [`plan-shift-end.md`](plan-shift-end.md): the elements keep running while there is activity; with none within the grace period each gets an Out back-dated to the shift end, `Event = ShiftEnd`; the station is Idle | the same rule for every Arbejdsform |
| Shift end while Paused (a forgotten PAUSE) | the paused set is ended the same way at the shift end ([`plan-shift-end.md`](plan-shift-end.md)); START next morning starts a new session, `Klar – scan elementer` | paused time is never work, and no pause outlives the shift |
| Restart while Running or Paused | rebuilt from journal and OptiCloud (§7.5) | the rows hold it |
| Network down | outbox, as today | unchanged |
| OptiPeople stops the element's order | that element ends (Out), the others go on | as today |
| Mode changed while Paused | warned, ended with `Mark` / `Hold` on Gem | no orphan pauses |
| Command card at an Enkel station | refused, `Kortet bruges ikke her` | Enkel stations keep exactly today's data |
| `VS-UNDO`, `VS-PRINT`, `VS-REPRINT`, `VS-CLEAR` or a pallet label at a Session station | refused, `Kortet bruges ikke her` | belongs to Pakning (#2, §3.1) |
| Viewer on an older version | sees paused elements as not on the station; times right | old readers only pair In and Out |
| Clock change (summer time) | nothing | every time is UTC |

## 6. Data in OptiCloud

### 6.1 Table change

One new column in `VentisolScans`, added on connect like any missing column (`ScanEvent.Columns`):

| Column | Type | What |
|---|---|---|
| `Event` | String (0), friendly name "Hændelse" | why the row was written, one of `ScanEventKind` below; empty means `Scan` |

This plan owns the values. Every feature that writes a value adds it here:

```csharp
public enum ScanEventKind { Scan, Pause, Resume, Hold, CheckedOut, Undo, ShiftEnd }
```

| Value | Written by | Meaning |
|---|---|---|
| `Scan` | today, #1 | an ordinary scan; left out of the row |
| `Pause` | #1 | an Out by PAUSE |
| `Resume` | #1 | an In by START after PAUSE |
| `Hold` | #1 | an Out by HOLD, or a `Mark` ending a paused element |
| `CheckedOut` | #2 | a check-out at a Pakning station |
| `Undo` | #2 | cancels the latest `CheckedOut` of the same barcode at the same station |
| `ShiftEnd` | [`plan-shift-end.md`](plan-shift-end.md) | an Out back-dated to the station's shift end, `Direction = Out` |

And one new value of `Direction`: `Mark`, a row that carries no time and never pairs.

| Direction | Event | Written when | Pairs? |
|---|---|---|---|
| `In` | empty | an element is scanned in (Enkel and Session) | yes |
| `Out` | empty | scanned out, switched, stopped on the tile, stopped in OptiPeople | yes |
| `Out` | `Pause` | PAUSE, per element in progress | yes |
| `In` | `Resume` | START after PAUSE, per paused element | yes |
| `Out` | `Hold` | HOLD, per element in progress | yes |
| `Mark` | `Hold` | HOLD (or a stop, or a mode change) of an element already on pause | no: closes the pause, no time |
| `Out` | `CheckedOut` | #2: a check-out at a Pakning station, `DurationSec` 0 or since its open In there | yes |
| `Mark` | `Undo` | #2: `VS-UNDO` at a Pakning station, for the piece added last to the open pallet | no: cancels that check-out, no time |
| `Out` | `ShiftEnd` | [`plan-shift-end.md`](plan-shift-end.md): an element still running at shift end with no activity within the grace period; stamped at the shift end | yes |
| `Mark` | `ShiftEnd` | [`plan-shift-end.md`](plan-shift-end.md): an element on pause at shift end with no activity within the grace period; closes the pause | no: closes the pause, no time |

- Every row still carries the element's barcode, order, position and station. No row is written for
  START with no elements, or for PAUSE or HOLD with nothing in progress.
- **Decision:** `Event` is left out of the row when it is `Scan`. Why: an Enkel station's rows stay
  exactly as today's, and old rows (no column value) read the same as new ones.
- **Decision:** pause is stored as an Out and a Resume In, not as marks on an open In. Why: every
  reader that exists (station app, viewers, portal, old reports) pairs In and Out, so paused time is
  left out of every time already, before any reader is changed. The price is that one session pass
  becomes several passes; the readers that count pieces chain them (§7.5, §8).
- **Decision:** no station-level rows (no row for the START card itself). Why: every state that
  matters can be rebuilt from the element rows; a station row would need its own pairing and old
  readers would have to skip it.
- `Mark` is used for the paused case here and for #2's `Undo`. A reader tells them apart by `Event`.
  Later rows that carry no time use `Mark` too, with their own `Event` value added to the tables above.

### 6.2 Compatibility

- **Old rows** have no `Event`: read as `Scan`. Nothing changes for them.
- **Old station apps and viewers** read new rows like this: Pause-Out and Resume-In are ordinary Out
  and In, so times are right and a paused element shows as not on the station. A `Mark` row fails
  `ScanEvent.TryFromValues` (unknown direction) and is skipped (`ScanTable` counts it as skipped).
- **The portal before its update**: `toRawScan` stores `Mark` as direction null (the column has a
  check), and `parseScanRow` drops it. Pause and Resume pair as ordinary passes. Nothing breaks; a
  pause over 60 minutes counts as rework until §8 is in.
- **Rollback of the station app** (`StartupGuard`): an outbox file with `"direction": "Mark"` cannot be
  read by the old version and goes to `outbox\failed`; the next new version moves it back. A
  Pause-Out sent by the old version loses its `Event`. Both are rare and lose no time.
- **Pallet events** are not rows in `VentisolScans`: pallets have their own table,
  `VentisolPalletEvents` (#3 §4). A later row that is not an element would use `Barcode` = the `VS-`
  payload and `Direction` = `Mark`. Old apps then skip it (`Barcode.TryParse` fails on letters), and
  the portal stores it without placing it.

## 7. Station app changes

All in `apps/station/src`. Core first, UI on top.

### 7.1 `Ventisol.Station.Core/Barcode.cs`

- Add `ScanCommand`, `ScanCode` and its four records, and `ScanCodes.Classify` (§3.3). The command
  registry is a dictionary from word to `ScanCommand`; `VS-PL-` is matched before it.
- `Classify` runs today's chain for digits: `TryParseScan`, else `TryParseInProgress` (now given the
  in-progress and the paused elements).

### 7.2 `StationConfig.cs`, `StationSettings.cs`, `StationSettingsJson.cs`, `SetupRules.cs`

- `StationWorkMode` enum (§4). `StationConfig` gains `WorkMode = StationWorkMode.Enkel`;
  `StationSetup` too, and `Config` passes it on.
- `FileStation` gains `string? WorkMode`; `Deserialize` parses it with a fallback to `Enkel`;
  `Serialize` writes the name. Version stays 1 (an added field with a default).
- `Normalize`: `Pakning` stays as it is (a newer app's file must round-trip); only an unknown text
  falls back.
- `SetupRules.Hints(StationSettings)`: the `Session med Maks 1` hint. `SetupRules.ModeChanges(old,
  new, pausedPerStation)`: the warnings of §4. Neither stops a save.

### 7.3 `StationState.cs` and a new `StationWorkflow.cs`

- `ScanKind` gains `Mark`. `ScanResult` gains `Event` (`ScanEventKind`, default `Scan`).
- `ActiveElement` gains `Before` (time worked earlier in this session, `TimeSpan.Zero` by default);
  `Elapsed(now) = Before + (now - Since)`.
- `StationState` gains `Session` (`Idle`, `Running`, `Paused`), `Paused` (the paused set, with each
  element's `Before`), `PausedSince`, and `Start(now)`, `Pause(now)`, `Hold(now)`, `EndPaused(raw,
  now)`. Each returns a `StationOutcome`.
- `StationOutcome(OutcomeKind Kind, IReadOnlyList<ScanResult> Records)`: what the tile flashes and the
  rows to record, in order. `OutcomeKind`: `In`, `Out`, `Switched`, `Started`, `Paused`, `Resumed`,
  `Held`, `NoChange`, `Rejected` (with a reason code the view model turns into Danish).
- `IStationWorkflow { StationOutcome Handle(ScanCode code, DateTimeOffset now); }` with
  `EnkelWorkflow` (today's `Scan`, commands refused) and `SessionWorkflow` (§5).
  `StationWorkflow.For(StationState)` picks by `WorkMode`. Feature #2 routes `Pakning` to its own
  engine (`PackingStation`, which also holds the open pallet) in `MainViewModel.Scan`; it refuses the
  words it does not use with the shared message of §3.1. Why an interface: three modes in one switch
  would grow into one long method.
- `Restore(active, paused, pausedSince)`: as today, plus the paused set.

### 7.4 `Cloud/ScanEvent.cs`, `Cloud/ScanJson.cs`, `Cloud/ScanTable.cs`

- `ScanDirection` gains `Mark`. New `ScanEventKind { Scan, Pause, Resume, Hold, CheckedOut, Undo,
  ShiftEnd }` (§6.1; #2 adds `CheckedOut` and `Undo` with its own step, `plan-shift-end.md` adds
  `ShiftEnd`). `ScanEvent` gains `Event` (last, default `Scan`).
- `Columns` gains `new("Event", "Hændelse", ColumnType.String)`; the table gets it on connect.
- `From(ScanResult)` maps `ScanKind.Mark` to a `Mark` row and copies `Event`. `ToValues` leaves out
  `Event` when it is `Scan`. `TryFromValues` reads it, case-insensitive; an unknown text reads as
  `Scan` and is logged once (a newer app may add values).
- `ScanJson.FileScan` gains `Event` (string, nullable). Unknown properties are already ignored.

### 7.5 `Cloud/ScanReplay.cs` and `DayReport.cs`

- Pairing stays as it is for In and Out. On top:
  - **Paused**: per station, the elements whose last row anywhere is an Out with `Event = Pause` at
    that station, not closed by a later `Mark` row, inside the window. `PausedSince` is the latest
    such Out. `ReplayResult` gains `Paused` (per station number: elements with `Before`, and since).
  - **Before**: for an element in progress or paused, the sum of the segments of its chain at that
    station: passes joined where an Out with `Pause` is followed by an In with `Resume`.
  - **Done**: a chain counts as one `WorkRecord`. `WorkRecord` gains `Active` (sum of its segments);
    `Start` is the chain's first In, `End` its last Out. `DayReport` uses `Active` for time and counts
    the record once.
- `MainViewModel.Apply` passes the paused sets to the stations.

### 7.6 `Ventisol.Station` (UI)

- `MainViewModel.Scan`: `ScanCodes.Classify`, then `station.Workflow.Handle`, then `Recorded` for each
  record in order, then `Scanned` once. The `_lastOrder` and `RepeatScans` handling stays; `RepeatScans`
  also keys commands by their payload.
- `MainViewModel.Stop` on a paused row calls `EndPaused` (a `Mark` row).
- `StationViewModel`: flashes and texts of §2. New `IsPaused`, `PauseText` (`Pause 0:12:40`),
  `IsSessionReady` (`Klar – scan elementer`), `IsWaiting` (elements ready, §12). `Unreadable` gains the `Ukendt kort` text for a
  `VS-` payload.
- `ActiveRowViewModel`: the timer shows `Elapsed` (with `Before`), frozen and grey while paused. The
  "Marker efter" amber goes by active time.
- `MainWindow.xaml` tile template: the grey `PAUSE` band, the ready text, and a small `Session` label in
  the tile header so a Session station is told from an Enkel one.
- `SetupView`: the Arbejdsform drop-down per station row (only `Enkel` and `Session` offered; #2 adds
  `Pakning` in its own setup step), the hint and the warning of §4.
- `DemoScanner`: with a station's number, `Alt` + number cycles START, PAUSE, HOLD at that station.
- Viewer mode: state comes from `ScanReplay` (in progress and paused, from the rows), whatever the
  viewer's own Arbejdsform. A viewer never sees Running with 0 elements (not stored).

### 7.7 `Cloud/MachineOrders.cs` (OptiPeople)

- The rule stays: a machine's order is the element in progress scanned in last, else none.
- That gives: PAUSE clears the machine's order after the 3 s settle (OptiPeople's order time leaves the
  break out); START sets the element scanned in last again; HOLD clears it.
- A paused station is a station with nothing in progress, so a restart while paused clears only our own
  element, as today.
- No code change is expected; tests prove it (§10 step 8). The 1 ms stamps of §5.2 keep "scanned in
  last" stable across a restart.

## 8. Web portal and read model

### 8.1 Raw scans

- Migration: `raw.scans` gains `event text`; the direction check becomes `in ('In', 'Out', 'Mark')`.
- `lib/sync/scans.ts` `toRawScan`: keep `Mark`, copy `Event` (empty means `Scan`).
- `lib/scans.ts`: `Scan` gains `event: "Scan" | "Pause" | "Resume" | "Hold" | "CheckedOut" | "Undo" |
  "ShiftEnd"`;
  `Direction` gains `"Mark"`. #2 builds its pairing of `CheckedOut` and `Undo` on this.
  `parseScanRow` keeps `Mark` rows. `lib/report.ts` (the old pairing) ignores `Mark`.

### 8.2 Pairing (`lib/derive/pairing.ts`)

- `PairedInterval` gains `startEvent` and `endEvent`. `core.station_intervals` gains `start_event` and
  `end_event` (text, null on old rows, read as `scan`).
- New status **`paused`**: an element whose last row is an Out with `Pause` at a station, not closed by a
  `Mark` and not scanned anywhere since, and paused at most `staleOpenSeconds` ago. One row,
  `start_at` = the pause, `end_at` null. It counts in no time and no count, like `missing_out`. After 36
  hours it is not written at all: the pause simply ended. Migration: the status check gains `paused`.
- **Visits**: a pass that starts with `Resume` always continues the visit before it (`numberVisits`
  gets a "continues" test besides the 60 minute gap). Why: a long break is not rework.
- `inProgress` and "Max i gang": paused elements are Out, so they take no place. Unchanged.

### 8.3 Times

- **Active time**: every time that sums passes (touch time, split time, wall-clock pass time) already
  leaves the pause out, because the element was Out. Nothing to change.
- **Split time**: a paused element has no open pass, so it takes no share while paused. Unchanged.
- **Hold**: just the end of a pass (`end_event = 'hold'`). No own figure: Hold has no reasons for now
  (§2.4).
- **Pieces by visit** (its own step, §10 step 11): `count_through` counts visits that ended that day
  (a visit ends with its last pass), and time per piece (median and mean) is the sum of a visit's split
  time. **Decision:** count by visit for every pass, also today's heuristic pauses (60 minutes). Why:
  with PAUSE one element becomes several passes, and counting passes would count it several times
  and halve its piece time. It moves past figures a little where the 60 minute rule already joined
  passes, so it ships with one full rebuild and a line in the changelog to Ventisol.
- **Station day**: `station_day_facts` gains `paused_seconds`: shift time where the station had paused
  elements and none in progress. Such time is not a gap, so a registered break is never "Stod stille".
  Busy time and utilisation leave it out (the station was not working).
- **Orders**: paused time is waiting, not work (`work_seconds` is time with an element at a station
  with a pass open). `current_station_nos` includes a station where an element of the order is paused;
  `currentLabel` says `Station 30 (pause)`.

### 8.4 Pages

- Ordre detail: passes show `Pause` / `Fortsat` / `Hold` at their ends; a paused element shows
  `På pause siden 11:30`.
- Stationer: a station with paused elements shows `Pause` and the count; the day row shows pause time.
- Chat: the `station_timeline` tool and the order tools report paused and held, and the prompt
  explains that a pause is not work.
- **Command cards page**: `/indstillinger/kommandokort`, a print page (A4, three cards per sheet, or
  one sheet per station with its name). Each card: the word in large type (`START`, `PAUSE`, `HOLD`),
  its colour (green, amber, red), the Code 128 barcode and the payload under it. **Decision:** print
  from the portal, with a small Code 128 encoder of our own (`lib/barcode/code128.ts`, tested against
  known patterns). Why: an office browser prints anywhere, the station PC may have no printer, no
  dependency, and feature #2 adds the packing cards (`VS-UNDO`, `VS-PRINT`, `VS-REPRINT`, `VS-CLEAR`)
  to the same page.

## 9. Open questions

Decided with Ventisol on 2026-11-25:

- Hold needs no reason for now. `VS-HOLD-<WORD>` stays reserved and reads as Unknown (§2.4, §3.1).
- Which stations run Session is a setting, so it does not change what we build. It is decided on the
  rollout day (§10 step 14).
- A session still running or paused at the station's shift end is handled by
  [`plan-shift-end.md`](plan-shift-end.md) (§5.3). So no auto-pause setting, and no pause is left
  open over a night or a weekend.

For Ventisol:

1. An element scanned during a pause is refused. Would you rather it resumed the session? (Built as
   the plan's default: refused.)
2. Should the break time per station show in the reports (pause minutes per day)?
3. Cards: one set per station, laminated, A6? Fixed to the table?

For the OptiCloud backend owner:

1. Adding a column (`Event`) to `VentisolScans` with tens of thousands of rows: any cost or limit?
2. A new text value in an existing column (`Direction = Mark`): anything in OptiCloud's own reports
   on this table that filters on it?
3. Is there an API to register a stop on a machine with a reason (downtime "Pause" or "Hold") instead
   of clearing its order? It would show the break in OptiPeople's own OEE.

## 10. Build steps

Each step is one commit with its tests, in this order. Steps 1 to 8 are the station app, 9 to 13 the
portal. The station app may ship before the portal (§6.2).

Status: steps 1 to 4 built 2026-11-25, step 10 with the shift end; steps 5 to 9 and 11 to 13 built 2026-11-30; step 14 open (the README
and the docs were brought up to date on 2026-11-30, the release and the rollout with Ventisol are
still to come). Steps 5 to 8 reached the floor PCs: the last station release before the workflow was
disabled on 2026-11-30 was built from 5d8169f (PackingList and PackingChecklist). Every station is
still `Enkel` until someone sets Session in Opsætning.

1. **Rules and vectors.** *Built 2026-11-25.* `opticloud-scans.md`: the Event column, `Mark`, the Session rules.
   `scan-rules-vectors.json`: events gain `event`; expected outputs gain `paused` per station and
   `activeSec` on done records; new cases tagged `"needs": "events"` (pause and resume, pause over the
   window, Mark closing a pause, resume across a restart, paused element scanned at another station,
   1 ms resume order). Both test suites skip tagged cases until their step lifts it.
2. **Barcode classification.** *Built 2026-11-25.* `ScanCodes.Classify` and the records in `Barcode.cs`. Tests: every
   payload in §3.1, `VS+START`, lower case, spaces, `VS-PL-2611251007` and `vs+pl+2611251007` as
   PalletCode, `VS-PL-0042` as Unknown, `VS-XYZ`, `VS-SHIPPED` and `VS-HOLD-GLAS` as Unknown, digits
   unchanged (all existing `Barcode` tests pass as they are).
3. **Arbejdsform setting.** *Built 2026-11-25.* Enum, `StationConfig`, `StationSetup`, JSON with fallback, `SetupRules`
   hint and warning. Opsætning drop-down. Tests: old file reads `Enkel`, unknown text reads `Enkel`,
   `Pakning` round-trips, hint and warning texts.
4. **Rows.** *Built 2026-11-25.* `ScanEvent.Event` (with `Scan`, `Pause`, `Resume`, `Hold`; #2 step 1 adds
   `CheckedOut` and `Undo`, `plan-shift-end.md` adds `ShiftEnd`), `ScanDirection.Mark`, the `Event` column, `ToValues`,
   `TryFromValues`, `ScanJson`. Tests: Enkel rows identical to today's, round trips, old row reads
   `Scan`, unknown event reads `Scan`, `Mark` row round trip, the column is created on connect against
   `FakeOptiCloud`.
5. **Session engine.** *Built 2026-11-30.* `StationOutcome`, `IStationWorkflow`, `EnkelWorkflow` (today's behaviour,
   today's tests moved over unchanged), `SessionWorkflow`, `ActiveElement.Before`. Tests: every cell of
   §5.2 and every row of §5.3 that is in the engine.
6. **Replay.** *Built 2026-11-30.* `ScanReplay` paused sets, `Before`, chained `WorkRecord`, `DayReport` by chain. Lift the
   vector tag in the station tests. Tests: restart while paused and while running, journal only, cloud
   only, both.
7. **Screen.** *Built 2026-11-30.* `MainViewModel` dispatch, `StationViewModel` texts and states, frozen rows, tile
   template, paused-row stop, `DemoScanner`. Tests: view model texts per outcome, the flash order.
8. **OptiPeople.** *Built 2026-11-30.* Tests only, unless they fail: PAUSE clears after the settle, START sets the latest,
   HOLD clears, a restart while paused sets nothing, the resume order survives a restart.
9. **Command cards.** *Built 2026-11-30.* `lib/barcode/code128.ts` and `/indstillinger/kommandokort`. Tests: the encoder
   against known Code 128 patterns and check digits; a scan of the printed page with a real LI3678
   before the floor test.
10. **Raw scans.** *Built with the shift end (plan-shift-end.md), 2026-11-25.* Migration (`event`, direction check), `toRawScan`, `Scan.event`, `parseScanRow`,
    `lib/report.ts` ignores `Mark`. Tests: mapping of every row kind of §6.1, old rows.
11. **Pairing.** *Built 2026-11-30.* `start_event`, `end_event`, status `paused`, Resume continues the visit. Migration of
    `core.station_intervals`. Lift the vector tag in `pairing.test.ts`. Tests: the vectors, a 2 hour
    pause is visit 1, Mark closes a pause, a stale pause writes nothing.
12. **Counting by visit and pause time.** *Built 2026-11-30.* `count_through` and time per piece by visit,
    `paused_seconds`, gaps without pause, `currentLabel` with `(pause)`. Full rebuild on deploy. Tests:
    station day with a pause, an order paused now, split time with a paused element.
13. **Pages and chat.** *Built 2026-11-30.* Ordre detail, Stationer, chat tools and prompt. Tests: the tools' output with a
    paused element.
14. **Docs and rollout.** *Open.* `apps/station/README.md` (Arbejdsform, cards), `read-model.md` (§8),
    `opticloud-scans.md` final. Release, then set one station to Session with Ventisol and watch a day.
    Which stations get Session (and cards) is decided with Ventisol on the day; it is only a setting.

## 11. Test plan

- **Unit, station app**: steps 2 to 8. The existing 558 tests stay green with every station `Enkel`;
  that is the proof Enkel is unchanged.
- **Unit, portal**: steps 9 to 13. The existing tests stay green on rows without `Event`.
- **Shared vectors**: the same new cases in both suites (step 1), so the station screen and the portal
  agree on in progress, paused and done.
- **Against FakeOptiCloud**: one scan PC and one viewer. Session station: START, three elements, PAUSE,
  wait, START, one element out, HOLD. Check the rows in `/fake/state`, the viewer's tiles at each step,
  the machine's order (cleared during the pause), and a restart of the scan PC while paused.
- **Old readers**: the last released station app as a viewer against the same FakeOptiCloud data: it
  must start, show the right times and skip the `Mark` row. The portal before step 10 synced against
  it: no error, times right.
- **Rollback**: install the new version, pause a station, roll back with `StartupGuard`'s path: nothing
  lost, the `Mark` file comes back on the next new version.
- **Scanners**: print the cards; scan each with an LI3678 in COM port mode and in keyboard mode on a
  Danish layout (`VS+START`), at the distance the cards will hang.
- **Floor**: one station in Session for a day with Ventisol. Compare the portal's active time per order
  with the operator's own account of the breaks.

## 12. As built (2026-11-30)

Where steps 5 to 13 differ from the plan, or settle what it left open:

Station app:

- `ActiveElement.Earlier` holds the passes before the latest In; `Before` is their sum. A chain ends
  as one `WorkRecord` made with `WorkRecord.Chain`: `Passes` (null for a one-pass record, so Enkel
  records compare as before) and `Active`, the sum of the passes.
- A station's utilisation on the screen leaves pauses out.
- The tile texts live in Core (`OutcomeTexts`, tested there); `Format` moved to Core with them.
- HOLD on a session with nothing in progress or paused says `Intet i gang` and closes the session.
- START resumes the paused elements also when some elements are running beside them.
- The stop on a paused tile row ends that element with a `Mark` / `Hold` row; the tile says
  `Stoppet manuelt`.
- Changing the Arbejdsform ends the station's paused elements with `Mark` / `Hold` on Gem (as §4);
  so does removing the station in Opsætning.
- A paused element scanned at another station on the same PC leaves the paused set at once, no row,
  its record done at its pause, as the replay has it (§5.2, `StationState.LeavePause`).
- An element scanned during a pause is refused (§9, question 1: the plan's default).
- Demo in a dev build: Alt and a station number scans that station's next card, START, PAUSE, HOLD
  in turn.
- 2026-12-01: START starts the clock (§2.2, §2.5, §5). An element scanned with no session goes on
  an in-memory ready list (`StationState.Ready`, `SessionState.Ready`): no row, no journal line.
  START scans them in (ordinary Ins, 1 ms apart in scan order); scanning one again takes it off;
  "Max i gang" counts ready + in progress; HOLD clears the list (`ReadyCleared`); the shift end
  (`StationState.ReadyOutlivedShift`, on the shift-end tick) and a restart clear it too. Why
  (Ventisol/Morten): operators scan the elements they will produce, then START when they begin; the
  old rule started each clock at its own scan. The tile shows ready elements greyed, `klar` for a
  timer, no stop button; with "Max i gang" 1 the one ready element shows big under `Klar`. Enkel
  and Pakning unchanged. The rows are the same kinds as before, so the portal needs nothing.
- Releases: `station-release.yml` publishes every station push to main to the floor PCs. It was
  disabled on 2026-11-30 while #13 and #14 were built, after the release of 5d8169f (Session
  included). Turning it back on is Morten's call.

Portal:

- Step 10 had already landed with the shift end (`plan-shift-end.md`): `raw.scans.event` and `Mark`.
- A paused element has one extra row in `core.station_intervals`, status `paused`, id
  `<pause scan id>:pause`, start the pause, no end, no visit. New fields: `start_event`,
  status `paused`, `paused_seconds` (station day), `paused_station_nos` (order), `paused_count`
  (`rpt.station_day`).
- `count_through` and time per piece count by visit. A pass stopped at shift end and continued the
  next day is now one piece, on the day it ends. `rpt.station_type_distribution` still counts single
  passes.
- Pause time runs from the Pause Out to the Resume In, or to now. A pause ended by HOLD or by a scan
  at another station adds nothing to `paused_seconds`. Pausetid is shown only on a day.
- `DERIVE_VERSION` in `lib/readmodel/index.ts` forces a full rebuild on the next sync run after a
  change of the derive rules (read-model.md §9).

## 13. Hold one element (2026-12-17)

Ventisol (Glas, "Max i gang" 6): one element must wait (a missing part) while the others go on.
Hold is per element; the portal does not need to tell it from a break.

| Action | Rows | State |
|---|---|---|
| `Hold` on a running row | Out, `Event = Pause` (its ScanId fixed in the app and marked in `held.json`) | on hold: row grey, timer frozen, `på hold siden HH:mm`, button `Fortsæt` |
| `Fortsæt`, or scan of the element | In, `Event = Resume` (the chain goes on, one record) | running. Refused while the station is on PAUSE (`Pause – scan Start først`), while elements scanned ready wait for START (`Scan Start først`), and beyond "Max i gang" |
| START | none for held | held stay held; only elements paused by PAUSE resume |
| PAUSE | Out/Pause for the running ones only | held stay held; START after it leaves them |
| HOLD card | none for held | held stay held (marks kept); the rest ends, the station is Idle. Only held left: `Intet i gang`. Decided "no for now" (2026-12-17), one switch: `StationState.HoldEndsHeld` |
| Row stop on a held row | Mark/Hold | ends it, record done at its hold |
| Shift end | none for held | held stay on the station; the rest is ended as before; the session closes |
| Restart | replay | held vs paused restored (below) |

- State: `PausedElement.Held` (and `PauseScanId`). `SessionState.Paused`, the PAUSE band and
  `PausedSince` look only at elements paused by PAUSE: holding every element leaves the station
  Running (new scans start at once). Held elements do not count toward "Max i gang".
- No new row kinds or Event values: the portal already handles one paused element among running
  ones (no split time while paused).
- Replay (`ScanReplay.Replay`, `held`): a paused element is held when its Pause Out's ScanId is in
  this PC's `held.json` (kept 60 h, past the 36 h read window), or, without a mark, when another
  element the station kept (its newest "Max i gang") was in progress at that Pause Out and still after it (PAUSE stops all at
  once, so only a hold leaves one running). Otherwise it is taken as paused by PAUSE: the old
  behaviour, and the safe side (START or the shift end ends it; no time is counted either way).
- Limitation: viewers and other PCs have no marks. A hold of the only running element shows there
  as a PAUSE (grey band) until it is resumed. A held element older than the 36 h window is gone
  after a restart, as any row older than the window.
- Enkel and Pakning: unchanged, no hold button (Enkel has no Resume chains; a hold there would be
  a scan-out). Session with "Max i gang" 1: no rows, so no button; PAUSE does the job.
