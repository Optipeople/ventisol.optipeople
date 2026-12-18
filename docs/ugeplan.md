# Ugeplan (the week's office workbook)

The office kept three workbooks per production week, typed by hand from 3E:
**Kontor** (turnover, hours and capacity), **BKS** (element types, batches,
welds) and **Kim_Produktion** (the shipping list). The page `/ugeplan` makes
all three, in one file, for one week.

## Sources

1. **The production lists (default).** The 3E production list PDFs the portal
   already reads (docs/order-documents.md). Pick a week (`/ugeplan?uge=2026-48`,
   next week by default; step with Forrige/Næste uge or jump with "Gå til uge",
   ISO weeks with their dates, `lib/weekplan/week.ts`) and download: `GET /api/ugeplan?uge=2026-48`.
   `rpt.week_plan_documents(year, week)` takes each order's newest list,
   adds the positions only its newest BS list has (bue/skrå, see
   docs/order-documents.md, "An order's positions on the web"; an order with
   a BS list alone is read from that), marks every position the BS list has
   with `bs: true` (migration `20261218120000_week_plan_bs_positions.sql`), and
   then keeps the orders of that delivery week, also those not scanned yet
   (they have no row in `core.orders`). An order moved to another week leaves
   its old one. The week is the one `core.orders` gives the order when it has
   a row, else the list's "Lev. uge". "Lev. uge" has no year: the list is of
   the year when it was printed (or synced, without a print date) in the 30
   weeks before that week's Monday or the two weeks after. An odd parsed
   value cannot make the call fail.
2. **The 3E database (optional).** The office exports the week from 3E as an
   Access file ("Uge 48.MDB") and drops it on the page. The browser reads it
   with `mdb-reader` (`lib/weekplan/mdb.ts`); the file never leaves the PC (it
   is 25 MB and more, over what a Vercel function takes). The browser posts
   the plan it read (`WeekPlan`, some 50 KB) to `POST /api/ugeplan?uge=...`.
   A file of another week than `uge` is refused, so its orders cannot land in
   the wrong week.
3. **The scans**, always: Prod. and Klar til afsendt.

The server (`lib/weekplan/handler.ts`) builds the plan from the lists
(`lib/weekplan/portal.ts`), puts the 3E plan on top (`mergeWeekPlans`: see
"Which source decides", an order in only one is kept), adds the production
status and writes the workbook (`lib/weekplan/workbook.ts`). One
`export.weekplan` audit row. Rate limit: the export limits. Role: `reports.view`.

## Which source decides

The production list decides, whenever the order has one that looks complete
(owner's decision, 18-12-2026). `mergeOrder` in `lib/weekplan/portal.ts`:

- **From the list**, everything derived from its positions: the element types
  with their bue/skrå marks, Elementer i alt, Svejs i alt, the foil read from
  the colours, the positions without a known type and the batch lines of
  Batchforslag. Also Pakkeinfo.
- **From 3E**, what the lists do not print: Beløb, Batch nr., Fragt, Folie
  godkendt, HTM, the free fields, the week 3E plans the order in and loose
  panels.
- **3E's first, the list's when 3E's is empty**: Timer (3E's own Σ Stück ×
  PosZeit, which is not made from the type counts; the list's calculated time
  when 3E's is 0 or missing, as from an export without `PosZeit`), Kunde,
  Ansv. (the list's initials when 3E has a blank handler) and the remark (free
  field 6; the list's notes when it is empty).
- **Either**: Påklæ.

**Foil.** The list's answer stands whenever the list decides and read at
least one colour, also when the answer is "no foil". `foil` is null both for
"no colours read" and for "colours read, none foiled", so `mergeOrder` tells
the two apart by the list's batch lines (a line has a colour when one was
read). 3E's colours are used only when the list read none. So the sheets
cannot say "Delvis folie" from 3E while the batch lines, which are the
list's, have no foiled colour.

Why: every live list position carries a system (1,395 of 1,395), a 3E
position may lack `FSystem`, and then "Topstyret" in 70 mm Industri came out
as TS instead of DK (59079, the planner's report). Only the lists know
bue/skrå, and moving their frames into 3E's counts by type and number goes
wrong wherever the two sources differ on a position.

**When the list does not decide.** A list covering part of the order would
give types, elements and welds for that part under 3E's hours and amount for
all of it. So the list does not decide when:

- it has no countable position (not parsed yet), or
- 3E has more element positions than it (`listLooksIncomplete`). Both sides
  count the same thing, the positions that hold elements (`positions` on the
  order): 3E one per position with a Stück and frames, however many frames it
  holds; the list the distinct position numbers of its positions with an
  Antal and fields (`positionNumberOf`). A coupled element is a sub-position
  per frame on the list (see "Coupled elements" below), and its
  sub-positions share a number: "1.1", "1.2" and "1.3" count as one, "1.1"
  and "2.2" coupled to each other as two. So a complete list has as many
  positions as 3E, and coupling does not move either count. More positions in
  3E means the list lacks some: typically only one of the order's two lists
  is parsed so far (the BS list alone, covering position 2 of 3), or the
  order grew after the list was printed. Sub-positions do not make up for a
  missing position: six sub-positions of two coupled elements with a third
  position not read are two against three in 3E, and the list does not
  decide. An order whose every position is bue/skrå (59046, 59052) has a BS
  list alone with as many positions as 3E, and decides. The 3E count comes
  with the plan the browser posts; a plan posted without it (an older page
  still open) is not tested.

  A list position whose number cannot be read: the leading digits of its
  printed label ("2.3" is 2) are used, and without those it counts as a
  position of its own. That can only raise the list's count, so it leans
  towards the list deciding, as before the numbers were compared.

  Not caught: a list that lacks one position and has another 3E does not
  have (the counts are compared, not the numbers themselves). The list side
  is checked against live lists; how 3E stores a coupled element (one
  position with a `P_Element` row per frame) is read from the reader and the
  lists' numbering, not yet checked against a real week's file.

Then the position figures are 3E's, as for an order without a list: no
bue/skrå frames. The merged order carries `countedBy3e` (set on the server,
never posted) with the two position counts, and "Om udtrækket" names it:
"positioner på listen: 1, i 3E-filen: 3".

3E is the whole source for an order without a list. Where the types are 3E's
(`typedBy3e`: only in the 3E file, or in both with a list that did not
decide), a position without a system is typed as before Bente's rule (TS and
TV as themselves, SH as DK): "Om udtrækket" names those orders with their
frames without a system (`unitsWithoutSystem`, read from the batch lines the
browser posts), so their type columns can be checked.

**Coupled elements.** Both sources count every frame of a coupled element
(koblet element). The list prints each frame as its own sub-numbered position
with Antal 1, so its Σ Antal is the frame count, the same thing 3E counts
(Σ Stück × frames). Two forms in the live lists (`raw.order_documents`):

- one position split into frames: "Position: 1.1", "1.2", "1.3", each with
  the note "Koblet element, delt i 3." (59087: 1.1 to 1.3 and 2.1 to 2.3, six
  elements; 59064: 15 positions);
- positions coupled to each other: "1.1" with the note "Kobles med pos. 2"
  and "2.2" with "Kobles med pos. 1" (58986, 59013).

36 of 543 orders with a list have sub-numbered positions. The planner
reviewed the list-only workbooks of weeks 1 and 2 of 2027 on 18-12-2026, with
seven coupled orders (58986, 59013, 59057, 59064, 59087, 59090, 59110), and
left their frame counts untouched. An earlier version of this page said the
list prints a coupled element as one position and one frame; that was wrong.

3E's element count is still kept on the merged order whose list decides
(`elements3e`), and "Om udtrækket" lists the orders where it differs from the
list's: order, the list's count, 3E's count. Coupling is no reason for a
difference: the order was changed after the list was printed, or the list is
not read completely, and the sheet says so.

## Where each column comes from

The table says where each source reads a column. For an order in both, see
"Which source decides".

| Column | Production list | 3E database |
| --- | --- | --- |
| Kunde | first customer line | `A_Adresse.Firma`, address `Nummer` 0 |
| Ordre | order number | `A_Kopf.AuNummer` |
| Ansv. | initials of Sagsbeh.: one letter for the first name, one per later name or part of a hyphenated one ("Mai-Britt Undall-Behrend" is mub) | `A_Kopf.Sachbearb1` as initials: the user who most often created that handler's offers and orders (`A_Vorgang`) |
| Beløb | none | `A_Kopf.A_Summe` (ordresum ekskl. moms) |
| Bemærkning, Info | the positions' notes | free field 6 (`A_KopfFreie.Feld6`) |
| Folie | "Folie" when every element has a foiled colour, "Delvis folie" when some have (Farve karm / Farve ramme) | "Folie godkendt" when free field 2 or 3 is "ja"; else the same colour rule on `P_Werkstoffe.Farbe1`/`Farbe2` |
| HTM | none | "HTM" when an article's supplier (`P_Artikel.Kreditor`) is HTM, with free field 4 (Partas in 3E): "HTM bestilt" |
| Frie felter (sheet) | none | every free field 1 to 36 (`A_KopfFreie.Feld1`..`Feld36`) that holds something, one column per field |
| Timer | Σ Antal × the calculated time of the position's element type over all stations (`config.calculated_times`; empty for a viewer, who may not see it) | Σ `P_Technik.Stueck` × `PosZeit` / 60 |
| Batch nr. | none | the distinct `P_Technik.SerieNr` |
| Elementer i alt | Σ Antal (one frame per position; a coupled element has a sub-position per frame) | Σ Stück × frames (`P_Element` rows) |
| Svejs i alt | Σ Antal × (1 + fields with a sash size) | Σ Stück × (frames + `AnzFlg`) |
| Fragt | none | the text of the freight position (`P_Art` 3) |
| Pakkeinfo (Kim) | "Pakke info." in the header | none (an order in both keeps the list's) |
| Bue/Skrå/TAG (BKS), Spec. (Kim) | the frames of the positions on the order's BS list (`bs`), see "Bue/skrå" below | none: an order read from the 3E file alone has no bue/skrå frames |
| Påklæ (Kim) | "x" when a position's note says "påklæbet sprosse" (`hasGluedBars`, case does not matter; the note's wrapped lines are read as one text, `joinNoteLines`, position by position) | the same on free field 6 and the position texts; an order in both: either |

**Folie** is read from the colours: a foiled profile has a two-sided colour,
outside/inside ("Anthrazitgrå fin struktur/hvid", "Lightgrau/hvid", in the
3E file shortened to "FAnthrazitgrå/h"); a plain one has one colour ("Hvid",
"Grå"). For week 48 2026 this gives exactly the office's four "Folie godkendt"
orders, and 58790, which they noted as "delvis folie", comes out partly
foiled. `rpt.week_plan_documents` returns the colours from migration
`20261118130000_week_plan_colours.sql` on.

**Frie felter**: the 3E file holds the free fields' values but not their
names (those live in 3E's own setup), so the sheet names the columns by
number ("Frit felt 4"). Field 4 is Partas (HTM): it says "Bestilt" on exactly
the orders whose articles come from HTM.

Left empty, filled in as before: budget and capacity (yellow), spec.
elementer (hours), TAG, poste, sprosser, kobling, afsendelse, afsendt and
the carrier. Totals are Excel formulas, so hand edits add up. The "Om
udtrækket" sheet says which orders came from where.

### Bue/skrå

Bente Sørensen, 18-12-2026 ("Rettelser til uge 1 og 2"): arched and sloped
frames ("buet", "skrå") belong in BKS "Bue/Skrå/TAG" and Kim's "Spec.", not
in their type's column; Kontor keeps them under their type (her week 1 and 2
sheets leave Kontor as it was). Week 1 2027: 59046, 8 arched fixed stable
windows ("8 Buer flyttes til Bue/Skrå/TAG"); 58986, 2 sloped of 21 Danline
frames ("21 19 2 skrå flyttes til Spec"). Week 2: 59047, 1 arched; 59052, 3
arched.

Neither the production list nor the 3E file says on the position that it is
arched or sloped. What does say it is the BS list: 3E prints an order's
ordinary positions on the production list and its bue/skrå positions on the
BS list (docs/order-documents.md). So `rpt.merged_positions` marks every
position the newest BS list has with `bs: true`, `rpt.week_plan_documents`
passes it on, and `orderFromDocument` counts those frames in a `TypeCount`
of their own with `bs: true` (the type is kept, so Kontor still counts them).
`countOf(..., "plain")` leaves them out of the type columns of BKS and Kim,
`bsCount` puts them in Bue/Skrå/TAG and Spec. Elementer i alt and Svejs i alt
are unchanged. TAG is still typed by hand. In the BKS row "Svejsninger pr.
type (ca.)" the Bue/Skrå/TAG cell is a plain number: each bue/skrå frame times
the weld factor of its own type (`bsWelds`; 59046: 8 FK S x 1 = 8); the column
has no factor of its own, so its "Antal svejsninger pr. element" cell is empty.

The 3E file has no known column for it, so an order read from the file alone
has no bue/skrå frames. An order in both takes its types from the list, with
the marks (see "Which source decides"), so nothing has to be moved in 3E's
counts. One whose list does not decide (it looks incomplete) is counted by 3E
and has no bue/skrå frames either.

A 3E position without a system (an older 3E export without `FSystem`) is
typed as before the rule: TS and TV as themselves, SH as DK. That only shows
on an order whose types are 3E's: one without a list, or one whose list did
not decide.

## Element types

`lib/weekplan/classify.ts`. A frame is typed by its parts. Its opening parts
are every part but a fixed light (FK): none makes a fixed frame (FK S in SV &
SJ(V), FK DL in Danline, else FK), one makes that part's type, two or more the
DB type.

The parts of a production list position are its fields' opening functions
(`openingPart`): "Fast karm" FK, "Bundhængt ..." BH, "Industridør ..." and
"Industridør stående" ID (so is "Indv. dør ...", a guess until Ventisol says
otherwise), "Facadedør ..." FD, "Terrassedør ..." TD (inwards
with "d/k" or H.I./V.I.), "Drej Kip ..." DK, "Topstyret ..." TS, "Topvende" TV, "Kip / skydedør ..." KS,
"Sidehængt ..." SH (so is "Hesteboks ...": a window, Ventisol 27-11-2026). The list prints each frame of a coupled element as its own
sub-position ("1.1", "1.2") with its own fields and Antal 1, so each is typed
and counted as one frame.

The parts of a 3E position come from the first line of its text ("TS",
"SH V / FR / SH H", "16 * FK / DK HI / DK VI"); each frame (`P_Element`) names
its fields in `Feldnummer` ("00~00~04~00" is fields 0 and 4), so a coupled
element is typed frame by frame. The Scan types come from `Typnummer`.

An SV system (`SV_SYSTEM`) is any system with the word SV, SJ or SJV or
"stald" ("70 mm SV & SJV", "70 mm SV", "Staldvindue"); the batches use the same
rule. A stable window must never count as D/K: it goes in BKS "SV" and "Antal
sv" and in Kim's "SV - SJV".

The system decides for a one-sash window. Bente, 18-12-2026: "DK er vinduer
med en ramme, drej-kip, topstyret, sidehængt og kip i System: Softline eller
70 mm Industri." So a top hung (TS), side hung (SH) or top swing (TV) sash is
a Danline type only in Danline; in Softline and 70 mm Industri it is DK (DB DK
with two sashes). Week 1 2027, order 59079: 40 "Topstyret" windows in 70 mm
Industri went to TS; they are DK. In the SV & SJV system such a sash is a
stable window (SV): Bente's note on the BKS sheet heads the SV columns
"System: SJV & SV", the TS to TV columns "System: Danline" and the door and
D/K columns "System: 70 mm Industri og Softline". A bottom hung sash (BH,
"kip") was DK outside the SV system already; in Danline it stays DK, there
being no Danline column for it (no case seen).

| Part | Type |
| --- | --- |
| BH with "SV" or "stald" on the part ("Bundhængt SV", "BH-SV") or an SV system | SV |
| BH otherwise (a normal bottom hung window) | DK |
| ID, galvanised | SD |
| ID with "alu", FD | FD/ID |
| TD opening out (HU, VU) | TD |
| TD opening in (HI, VI, d/k) | DK TD |
| DK | DK |
| TS in Danline | TS |
| TV ("Topvende") in Danline | TV |
| SH in Danline | SH |
| TS, TV, SH or "Sideh." in the SV system | SV |
| TS, TV, SH or "Sideh." elsewhere (Softline, 70 mm Industri) | DK |
| KS ("Kip / skydedør") | KS dør |
| 3E Typnummer "Scan type 26/10/16/20/41", or T26/T10/T16/T20/T41 in the opening text | T26 ... T41 |

A frame's type says nothing about bue/skrå; that is the `bs` mark on the
count (see "Bue/skrå").

Loose panels (3E Typnummer "Fyldning") and article lines (`P_Art` 3) are no
elements. A position the rules do not know is counted in Elementer i alt and
listed on "Om udtrækket".

Kontor groups the types (`OFFICE_GROUPS`): D.døre (DB doors), døre (SD,
FD/ID, TD, DK TD, KS dør), D/K (DK, DB DK, FK, Scan, TV), Danline (TS, DB TS,
SH, DB SH, FK DL), sv (SV, FK S). Kontor counts bue/skrå frames under their
type. TV is a Danline frame since 18-12-2026 but stays under Kontor's D/K, as
the office's week 48 sheet had it; ask Bente whether it belongs under Danline
there (Kim's sheet has it under Danline).
Kim groups the types too (`PRODUCTION_GROUPS`), each type in exactly one
column: SV - SJV (SV, FK S), Døre (SD, FD/ID, TD, DK TD, KS dør), DB døre
(DB SD, DB FD/ID, DB TD, DB DK TD), Dr/ki (DK, DB DK), Fast (FK), Danline (TS,
DB TS, FK DL, SH, DB SH, TV), Scanvogn (T26, T10, T16, T20, T41). A bue/skrå
frame goes to Spec. instead of its group's column.

## Batchforslag

A proposal for the week's batches and their order, from the planner's rules
("Regler for batch", Bente Sørensen, approved by Kim Jørgensen, 2026-12).
`proposeBatches` in `lib/weekplan/batches.ts` is pure; every number and list
that steers it is in its `BatchRules`. It is shown on `/ugeplan` (from the lists
only) and is the sheet **Batchforslag** in the workbook (lists and 3E file).

Both go through `weekPlanProposal(plan, rules)`, with the rules in force, on the plan of `weekPlanFor` (in
`lib/weekplan/portal.ts`), so the same plan gives the same proposal; a test
in `portal.test.ts` holds the page's proposal against the downloaded sheet.
The sheet is computed when the file is fetched, so it can still differ from
the page when (1) lists came in between (the sync, or in fixture mode the
sample PDFs, which are parsed in the background over the first minute or
so: reload until the order count stops growing before comparing), or (2) a
3E file was dropped that holds orders without a list (an order with a list
keeps the list's lines). Page and sheet both say how many
orders, and whether a 3E file, the proposal was made from (`proposalBasis`).

Its input is each order's `lines`: elements by system, profile colour and
door or window, with their welds (one per frame and one per sash, as BKS).
The lists give them per position (`System`, `Karmfarve`, the frame type);
the 3E file per position (`FSystem`, `P_Werkstoffe.Farbe1`, the frame
types), used only for an order without a list or one whose list did not decide. Either way a door is a frame whose type is a door (base ID, FD or
TD: the leading opening, as the type columns count it), so a turn and tilt
window coupled with a terrace door is a window. An order without lines falls back to its element types:
Danline and SV & SJV types give the system, the colour is unknown, and the
proposal says so.

### Editable rules

The numbers and lists below are the planner's, stored with their history in
`config.batch_rule_versions` (append-only, the newest row is in force; seeded
with the defaults in `DEFAULT_BATCH_RULES_CONFIG`). Admin and planner may
change them (`batchrules.edit`); every save and revert is audited
(`batchrules.update`, `batchrules.revert`). Shape, validation, Danish labels
and `diffBatchRules` are in `lib/weekplan/rules-config.ts`; load, save,
history and revert in `lib/weekplan/rules-store.ts`. Page and sheet read the
same stored rules.

Editable: units per batch (12), foil mix below (3), colour mix below (4),
small batch below (6), doors per day (17), welds per day (90), days (5), the
big customers (name and a case-insensitive regex on the customer name), the
order the four fixed categories take turns in, the system patterns (Danline,
SV & SJV, Softline + Industri: case-insensitive regexes) and the white and
grey colour words. The welds per day here is not `weld_capacity_per_day` of
/kapacitet. Fixed in code: the algorithm, the categories, the "/" foil
convention, the 50% door test, the reason texts, and what a door is (base
ID, FD or TD, decided when the plan is read). The element types (sheet
columns) still read SV & SJV by `SV_SYSTEM` in `classify.ts`.

The rules as implemented, with the default numbers:

1. Danline and 70 mm SV & SJV only with themselves. An unknown system only
   with the same system.
2. SOFTLINE and 70 mm Industri share batches.
3. Colour: "Hvid" and "Grå" are plain; "X/hvid" is foil on one side; "X/X"
   or any other single colour ("Sort fin struktur") is foil on both sides.
   Foil never shares with plain, nor with another foil colour. One side and
   both sides of the same foil share a batch only below 3 foil units in it.
4. At most 12 units (frames) a batch; one order's piece over 12 stays whole.
5. An order's piece (one system group, one colour) is never split, except
   Danline and SV & SJV over 12, split into near equal parts.
6. Doors and windows are packed apart; batches under 6 units are merged
   afterwards when they fit (mixed when the quantities do not allow pure).
7. Grey and white of one order go together when the smaller colour is under
   4 units; then that batch takes no other order.
8. Big customers (JS Service, Link Betong, Bygma Balslev; the lists write
   "Bygma Balslev", not "Baslev") are packed first and among themselves.
9. A customer's pieces are placed as one when they fit in one batch, and
   otherwise join the batch holding the customer's other orders.

Order of the week: the categories Døre, Danline, Vinduer, SV & SJV in turn,
never the same twice running while another has batches; big customers'
batches first. Days Monday to Friday: each takes the next batches up to a
fifth of the week's welds, never past about 17 doors or 90 welds unless the
batch is alone; a batch that does not fit lets a later one go first. What
does not fit in the week is listed as "Ikke plads i ugen".

On the 26 sample lists (week 46) it gives 21 batches, all within the week,
81 to 90 welds a day; Link Betong's 105 SV windows (58786) are 9 batches.

## Checked against real data

- **Production lists, weeks 1 and 2 2027**, Bente's corrections of
  18-12-2026 (mail "Rettelser til uge 1 og 2", the two workbooks marked in
  red): 59079's 40 TS in 70 mm Industri are DK; the arched and sloped frames
  of 59046, 58986, 59047 and 59052 go to Bue/Skrå/TAG and Spec.; 59046, 59061
  and 59068 have påklæbet sprosse. The fixed rules give her figures (tests in
  `weekplan.test.ts` and `portal.test.ts`); the BS mark on those four orders'
  positions is not verified against the portal's files yet. Open: she wrote
  that an answer she got in the app's chat for week 1 was not reflected in
  week 2; what that was is for Morten to ask her.

- **3E database, week 48 2026**, against the office's own sheets: elements,
  welds and the type columns agree for 46 of 48 orders. The two others are
  slips in the hand-typed sheet (6 SV windows not entered on 58854; 58889
  entered as a door in Kontor but TS in BKS). Hours agree where the order is
  unchanged since it was typed (58781: 7.8) and differ by a few tenths where
  it was edited later. Order 58890's Scan windows come out under T10, where
  the sheet had them under DK.
- **Production lists**: the 26 sample lists in `context/orderfiles` are all
  typed, none unknown. They are from other weeks than the sheets, so they
  are not compared column by column.
- The meaning of 3E free fields 2, 3, 4 and 6 is read from one week; confirm
  it with the office.
