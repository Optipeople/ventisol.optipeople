# Meeting notes: Værdimøde. Hjælp til data i 3 måneder (2026-12-18)

- **When:** Friday 18 December 2026, 10:00 to 10:43, Teams.
- **Who:** Kim Jørgensen (Ventisol), Rasmus, Morten Pradsgaard.
- **Source:** Read AI transcript (Danish, no recording), report
  https://app.read.ai/analytics/meetings/01MA45JBCA0QVM1XPVFF4DNHH1.
  Notes written by Claude from the full transcript; times are [mm:ss] into the meeting.

## Holidays and next plan

- Kim and Rasmus are back 4 January. Morten is back in week 2.
- Morten suggested a joint plan with Kim in week 2 for the following months [5:04].
- Planning is its own point after the holidays [42:00].

## Freight automation [6:05 to 20:00]

The big ask. Full plan: `docs/plan-freight.md`.

- **Today:** the office types every shipment by hand into the carrier's system (Danske Fragtmænd)
  on the Wednesday the week before: addresses, number of pallets, order number. Weight and size are
  worked out from the order papers.
- On the day Kim fetches the delivery note, checks which pallet size each order went on, goes to the
  PC, finds the booking on the carrier's site, corrects pallet size and count, presses OK, prints
  labels and walks them out to the pallets.
- **Wanted:** everything at the packing scanner. Scan the pallet size (half, full, 180, 240 from a
  barcode sheet), scan the elements onto the pallet so the weight adds up, scan the carrier
  (Danske Fragtmænd, Johannes Andersen or other), press done. A file goes to the carrier and the
  labels print.
- Carriers need pallet size and weight to plan space on their trucks. Delivery address is in our
  data already.
- Weight: 3E has a calculated weight per element (e.g. "ca. 57,6 kg per element"). Kim: the
  calculated weight is what they use [9:06]. A floor scale was mentioned but not needed.
- Kim estimates **2 hours a day** saved for him, plus about half of the office's freight work.
- Production delays do not matter: booking happens when the pallet is scanned done.
- Johannes Andersen is at a different price, so the carrier choice saves money too [17:13].
- Morten: everything done by hand can be automated, it is not big [19:14].
- **Action (Morten):** find out what data and format the carriers accept [19:48].

## Kim's widget screen and the Schirmer counter [20:06 to 26:40]

- Built with Kim at the visit on 17 Dec: a screen with four widgets.
  1. Orders in progress this week, % done, orders still missing.
  2. Orders stuck in the system (criterion: more than two days). Kim walks out and asks why.
  3. Schirmer: how efficiently it runs.
  4. The welder.
- The welder showed **7 welds all morning**. Morten found two data points: "welded" and "released"
  both read 7, while "welds" reads 56 and counts up. The status is right, the display is wrong.
- **Action (Morten):** switch the widget to "welds" [25:48] and find out what "welded" means
  [25:55]. Kim wonders if it relates to tool changes (about five that day).
- Kim: say "elementer" instead of "rammer" [22:57].
- Overview page: the first column now shows 49 orders in progress, 3 late or at risk.

## Week plan [26:43 to 31:20]

- The week plan is now generated from Bente's rules (rule 1, 6, 8 and so on). Bente can change the
  batch plan logic herself, and has spent the last weeks checking it does what she would have done.
- Kim's "Kim Produktion" tab: he still copies it by hand into a sheet on SharePoint. Used to take him
  about two hours.
- Morten: an integration is better than importing a file; the manual field can then go.
- The real problem now is printing: A3 is only at the other end of the building. A tablet or screen
  on the wall was floated.

## Operators and Niels [31:20 to 33:20]

- Operators are doing fine with scanning in and out; one is not trained yet. Daniel is good, Niels
  gives good feedback.
- At the visit everything was already scanned out, so filming a scan-out was hard.
- **Action (Kim):** ask Niels if yesterday's fix works as he wanted [32:48].
- **Action (Morten):** check this afternoon whether scanning out one element at a time and putting
  them up works as wanted [33:14].

## Order time against calculated time [33:31 to 42:00]

- Kim wants to compare each finished order's real time with the calculated time.
- Finished orders show lead time and waiting time; Kim wants the total in the list column, not only
  inside the order.
- **Action (Kim):** add the calculated total time from his sheet (it is also in 3E) [38:03].
- Example order **59070** (one door): 35 h 40 min from first check-in to last check-out, of which
  30 h 40 min waiting and 5 h 26 min working. It shows 4 h 40 min at the Schirmer, where Kim expects
  about 4 minutes. Kim had calculated about 2 hours.
- Rasmus suspects it is about how the barcode is split when time in and out of the Schirmer (and
  the next machine) is counted [41:27].
- **Action (Morten):** dig into the data for order 59070 [41:21].

## Action items

| Who | What |
| --- | --- |
| Morten | Find out what data and format the carriers accept (freight automation) |
| Morten | Switch the Schirmer widget to "welds", find out what "welded" means |
| Morten | Check that scanning out one element at a time works as wanted |
| Morten | Dig into order 59070's timings (Schirmer 4 h 40 min) |
| Kim | Ask Niels if yesterday's fix works |
| Kim | Add calculated total time per order so it can be compared |
| All | Joint plan for the coming months in week 2 |
