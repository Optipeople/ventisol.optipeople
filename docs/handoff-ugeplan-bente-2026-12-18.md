# Handoff: ugeplan, Bente's corrections of 18-12-2026

For whoever continues on branch `bot/ventisol-week-plan-ugeplan-fix-how`
(written by the bot on 2026-12-18; delete this file when the branch is
merged, the lasting text is in docs/ugeplan.md).

## The task

Bente Sørensen (planner, Ventisol) mailed Morten "Rettelser til uge 1 og 2"
on 18-12-2026 09:49 with the portal's week 1 and week 2 2027 workbooks marked
in red on the BKS and Kim_Produktion sheets. Her words:

- "Det er Buet og Skrå der svigter." Arched and sloped frames were counted in
  their type column; she moves them by hand to BKS "Bue/Skrå/TAG" and Kim
  "Spec.". Week 1: 59046 (8 "Buer", FK S in SV & SJV), 58986 (2 "Skrå" of 21
  Danline, FK DL). Week 2: 59047 (1 "Med bue", FK S), 59052 (3 "Med Bue", SV).
  Kontor she left as it was.
- "Uge 1 der der 10 Topstyret i 70 mm Industri der går ind under TS Danline,
  de skal ind under DK." (Order 59079: 40 TS in the sheet.) "DK er vinduer
  med en ramme, drej-kip, topstyret, sidehængt og kip i System: Softline eller
  70 mm Industri."
- "Jeg har også markeret hvilke ordrer, der har påklæbet sprosser." x in
  Kim's Påklæ on 59046, 59061 (week 1) and 59068 (week 2).
- "Uge 1 fik jeg svar via Chat, det kom ikke med den til uge 2?" Open: not
  guessed at. Ask her what the chat answered for week 1.

Her header notes on the BKS sheet (row 7) label the column blocks by system:
SV, FK S "System: SJV & SV"; SD to KS dør "System: 70 mm Industri og
Softline"; TS to TV "System: Danline"; T26 to T41 "System: 70 mm Industri".

## What the two commits do

`d0d6bd8` and `3e6671b` (the second answers a review of the first).

1. `apps/web/lib/weekplan/classify.ts`, `frameType`: TS, SH and TV are
   Danline types only in a DANLINE system; in Softline / 70 mm Industri they
   are DK (DB DK with two sashes); in the SV & SJV system (`SV_SYSTEM`) they
   are SV; with no system at all (older 3E export) TS and TV keep their type
   and SH is DK, as before. `OFFICE_GROUPS` and `PRODUCTION_GROUPS` unchanged.
2. Bue/skrå. Neither the production list nor the 3E file says a frame is
   arched or sloped. The BS list does: 3E prints the ordinary positions on the
   production list and the bue/skrå positions on the BS list
   (docs/order-documents.md, "An order's positions on the web"). New migration
   `supabase/migrations/20261218120000_week_plan_bs_positions.sql`:
   `rpt.merged_positions` marks every position the newest BS list has with
   `"bs": true` (a list position without a number is never marked);
   `rpt.week_plan_documents` passes `bs` on. `orderFromDocument`
   (`portal.ts`) puts those frames in a `TypeCount` of their own with
   `bs: true`, type kept. `workbook.ts`: `countOf(.., "plain")` leaves them out
   of the BKS type columns and Kim's group columns, `bsCount` fills
   Bue/Skrå/TAG and Spec.; Kontor uses `countOf(.., "all")`. Elementer i alt
   and Svejs i alt unchanged. For an order in both lists and 3E file,
   `carryBsCounts` (`portal.ts`) moves the lists' bue/skrå frames in 3E's
   counts (type and base, then type); frames 3E typed otherwise end in
   `order.bsUnplaced`, listed on "Om udtrækket".
3. Påklæ: `hasGluedBars` (`classify.ts`), regex for "påklæbet sprosse" in
   either word order within one sentence, case-insensitive. Set as
   `order.gluedBars` from the lists' position notes (`portal.ts`) and from 3E
   free field 6 and position texts (`mdb.ts`); merge takes either. Kim's
   Påklæ is "x" when true; still a plain cell.
4. `types.ts`: `TypeCount.bs?`, `WeekPlanOrder.gluedBars?`, `bsUnplaced?`,
   zod schema widened (`types` max doubled). `batches.ts`: TV added to the
   Danline fallback list in `orderLines`.
5. Docs: docs/ugeplan.md (type table, groupings, "Bue/skrå" section,
   "Checked against real data"), docs/order-documents.md.
6. Tests: `lib/weekplan/weekplan.test.ts`, `portal.test.ts`,
   `lib/orderdoc/order-lists.test.ts` (SQL parity now expects the `bs` mark).

## Running it locally

```
cd apps/web
npm ci            # needs the GitHub Packages token for @optipeople/ui (README)
npx vitest run lib/weekplan lib/orderdoc/order-lists.test.ts
npx vitest run    # whole suite: 1631 passed on d0d6bd8
```

Tests use PGlite and apply supabase/migrations, so the new migration is
covered without a database. The bot had no Packages token and ran the suite
with `@optipeople/ui` temporarily removed from package.json and the lock
file (both restored; nothing of that is committed).

## What to verify before merging

- Download weeks 1 and 2 2027 from `/ugeplan` on a deploy of this branch and
  compare with Bente's marked sheets (in her mail). Expected: 59079 DK 40 /
  Antal D/K 100 / Kim Dr/ki 40; 59046 Bue/Skrå/TAG 8, Spec. 8, Påklæ x, FK S
  and SV - SJV 0; 58986 FK DL 9, Bue/Skrå/TAG 2, Kim Danline 19, Spec. 2;
  59047 Bue/Skrå/TAG 1, Spec. 1; 59052 Bue/Skrå/TAG 3, Spec. 3; 59061 and
  59068 Påklæ x. Kontor unchanged for all of them.
- The bue/skrå expectation assumes those orders' arched positions are on
  their BS lists in the portal (`raw.order_documents` prefix `BS`). The bot
  could not open the portal (password login). The order page lists BS
  positions marked "BS": check 59046, 58986, 59047, 59052 there.
- 59047's one TV: if its system is Softline or Industri it is now DK (Kim
  Dr/ki), else TV (Kim Danline). Bente did not comment on it either way.
- 3E file: no bue/skrå column is known. If an .MDB export of a week with BS
  orders is at hand, drop it on `/ugeplan` and check Bue/Skrå/TAG, Spec. and
  the "Om udtrækket" line about unplaced frames.

## Open questions for Bente

- The week 1 chat answer that did not carry into week 2 (her words above).
- A Danline Topvende (TV) is counted under Kontor's D/K (as the office's
  week 48 sheet had it) but under Kim's Danline. Should Kontor have it under
  Danline?
- A bottom hung sash ("kip") in Danline: no Danline column for it, counted as
  DK. No case seen yet.
