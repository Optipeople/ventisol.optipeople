# Plan: freight automation (feature #16)

A plan, not built yet. Written 2026-12-18 from the value meeting with Kim Jørgensen and Rasmus the
same day (Read AI transcript "Værdimøde. Hjælp til data i 3 måneder.", 6:05 to 20:00). It stands on
feature #3, pallet labels (`plan-pallet-labels.md`), and on the packing station of feature #2
(`plan-packing-checklist.md`). Neither is built yet, so this plan starts by building the part of #3
it needs.

Each judgment call is marked **Decided** with one line of why. Open questions are in §8.

## 1. What Kim asked for

Today, per shipment:

1. The week before (Wednesday), the office types every expected shipment into the carrier's web
   portal by hand: address, number of pallets, order number. She works out weight and size from the
   order papers.
2. On the day, Kim fetches the delivery note, walks out and checks which pallet size each order
   actually went on, goes back to the PC, finds the booking in the carrier portal, corrects pallet
   size and count, presses OK, prints labels, walks back and puts the labels on the pallets.

Kim says this costs him about **2 hours a day**, plus about half of the office person's freight
work.

What he wants: all of it at the packing scanner, nobody at a PC.

- Start a pallet by scanning a **pallet-size card**: half, full (EUR), 180 or 240.
- Scan the elements onto it. The pallet's **weight adds up** from the elements' calculated weight.
- An order on more than one pallet: scan pallet 2 the same way.
- Scan which **carrier** (Danske Fragtmænd, Johannes Andersen, or pickup).
- Press done. The system sends the booking to the carrier and the **labels print** at the station.

Production delays do not matter: the booking is made when the pallet is done, not the week before.

## 2. What we have and what we lack

Have (from the code map, 2026-12-18):

- Packing station flow: one scan checks a piece out (`PackingStation.cs`), checklist per order.
- Command cards `VS-...` with a registry (`ScanCodes.cs`, `plan-scan-commands.md` §3.1) and the
  pallet id `VS-PL-<10 digits>` already classified.
- Per element weight "Ca. 84,5 kg pr.element" parsed from the 3E PDF (`OrderPosition.WeightKg`,
  `OrderDocumentParser.cs:165`), but only inside `raw.order_documents.parsed`. It can be missing.
- Delivery address and customer in `core.orders`.
- Sync path station → OptiCloud → portal cron → `raw` → `core` → `rpt`.
- The 3E MDB's "Fragt" text per order (`weekplan/mdb.ts`), uploaded by hand for the Ugeplan.

Lack:

- Pallets at packing (#3 is planned, not built: `PackingStation.cs:31`).
- Pallet size, carrier, shipment: no concept anywhere.
- Printing: no printer code at all in the station app.
- Any carrier integration.

## 3. Carrier integration route

From research on 2026-12-18 (sources in the research note, summarised here):

- **Danske Fragtmænd** has no public booking API. Their own channels are the WebFragt portal and
  nShift (their long time partner; nShift moved DF bookings from EDI to DF's API in March 2026).
  **Shipmondo** also supports DF pallets ("Palle/Enhedsforsendelse") on the customer's own
  agreement, with a REST API that returns labels as PDF (A4 or 10x19 cm) or ZPL.
  Half pallet 80x60, EUR 80x120. Long pallets (180, 240) are not documented: likely load metre or
  pallet space pricing.
- **Johannes Andersen**: not identified for certain (likely Johannes Andersen Transport, Vildbjerg,
  Herning). No portal, API or platform listing found.

**Decided:** talk to a booking platform, not to each carrier. Our code then has one integration,
and a third carrier is a setting. First choice Shipmondo (cheap, open REST API, DF pallets on own
agreement); nShift if DF insists. Final pick after §8 Q1 to Q3.

**Decided:** Johannes Andersen starts on a fallback: we print our own pallet labels and send a
booking list (e-mail with PDF or CSV) when Kim presses done. We move it onto the platform if it
turns out to be supported there.

## 4. Floor flow

At the packing station (Arbejdsform `Pakning`):

1. Scan a pallet-size card: `VS-PALLET-HALF`, `VS-PALLET-EUR`, `VS-PALLET-180`, `VS-PALLET-240`.
   This opens a new pallet with that size. (#3 opens a pallet on the first piece; with freight on,
   a piece scanned with no open pallet asks for a size card first.)
2. Scan the elements. Each scan checks the piece out (as today) and puts it on the open pallet.
   The screen shows the pallet: size, pieces, weight so far, order(s), address.
3. Scan a carrier card: `VS-CARRIER-DF`, `VS-CARRIER-JA`, `VS-CARRIER-PICKUP`. Optional when the
   order already has a default carrier (§5.3).
4. Scan `VS-PRINT` (done). The pallet closes, the booking is made, the labels print: our pallet
   sheet (#3) and the carrier's label.
5. A second pallet for the same order: back to step 1.

**Decided:** the carrier is chosen per pallet on the floor, with a default per order. Kim decides
on the day today, so the floor needs the last word.

**Decided:** booking happens per pallet when it closes, not per order when the order is done.
An order can be spread over days, and Kim wants each pallet gone as it is ready. If DF wants one
booking per order with several colli, the portal groups pallets of the same order and day (§5.4).

Undo, clear and reprint follow #2/#3 (`VS-UNDO`, `VS-CLEAR`, `VS-REPRINT`). Reprint of a booked
pallet reprints the same carrier label; it never books again.

## 5. Build steps

### 5.1 Pallets at packing (#3, the part we need)

Build `plan-pallet-labels.md` steps for: the pallet id, `VentisolPalletEvents` (Add, Remove, Clear,
Print) with the generic outbox, `PalletBook` replay on the station, and the portal tables
`raw.pallet_events`, `core.pallets`, `core.pallet_elements`.

Additions for freight:

- Pallet events get `Size` (Half, Eur, L180, L240) and `Carrier` (DF, JA, Pickup, none).
- The `Print` event is the close and carries both.
- New command words in `ScanCodes.cs` and `plan-scan-commands.md` §3.1. `ScanCommand` needs a
  value carrying form (`<WORD>-<value>`), or one word per size and carrier. **Decided:** one word per
  value (`PALLET-HALF` etc. as fixed words). Simpler, and the registry stays a flat list.
- Command card page `/indstillinger/kommandokort` gets the size and carrier cards.

### 5.2 Weight

- Store per position weight in `core` (a column on the order position read model) when the order
  document is derived, so the portal does not dig in jsonb.
- Pallet weight = sum of its pieces' `WeightKg` + a tare per pallet size (setting).
- Missing weight: the station shows "Vægt mangler" on the pallet and the portal marks the booking
  for a manual weight before it is sent. Never send 0 kg.

**Decided:** we send the calculated weight. Kim said this is what they use today ("det er også den,
vi behøver"). A floor scale is a later option, not in scope.

### 5.3 Carrier default per order

- From the 3E MDB "Fragt" text (e.g. "Afhentning lavt pakket på palle" → Pickup), and a per customer
  default in Opsætning.
- The station shows the default on the pallet; a carrier card overrides it.

### 5.4 Booking service (portal)

The station does not talk to the carrier. **Decided:** the portal books, because it holds the
secrets, the address data and the retry logic, and a station can be offline.

- New tables: `core.shipments` (one per booking: carrier, status, platform id, tracking no, label
  url, error) and the link from `core.pallets`.
- Commands (`lib/freight/commands.ts`): `createShipmentForPallet`, `retryShipment`,
  `cancelShipment`. Queries (`lib/freight/queries.ts`) for the screens. Carrier calls behind one
  small adapter (`lib/freight/carriers/shipmondo.ts`, `.../email-list.ts`) so business rules do not
  import the HTTP client.
- Trigger: the sync cron derives a closed pallet → creates the shipment → calls the platform.
  Idempotent on pallet id, so a re-sync never books twice.
- Platform key and agreement numbers in Vercel env vars.
- Johannes Andersen: the adapter e-mails the booking list (and/or makes a CSV) instead.

Latency: the cron runs every few minutes. If that is too slow at the pallet, the station can call a
new `app/api/station/pallet-closed` route directly after the event is written, and the cron is the
safety net.

### 5.5 Label printing (station)

- Station asks the portal for the pallet's labels (`app/api/station/pallet-labels/<id>`) and polls
  until the shipment is booked or failed.
- Prints our pallet sheet (#3) and the carrier label to the station's printer(s).
- Printer: the open #3 question (`plan-pallet-labels.md` §9 Q1). For carrier labels a label printer
  (Zebra, 10x19 cm or 4x6 in) is the natural fit: the platform returns ZPL. Until then, PDF to a
  normal printer.
- On failure the screen says so in Danish, and the portal shows the shipment with a retry button.

### 5.6 Portal views

- Order page: pallets, their size, weight, carrier, booking status, tracking link.
- A "Forsendelser i dag" list for Kim and the office: booked, failed, waiting for weight.
- Chat tool: "er ordre X sendt?" answers from `core.shipments`.

## 6. Order of work

1. Ask the carriers and pick the platform (§8). Can start now; it waits on no code.
2. 5.1 Pallets at packing, without freight. Useful on its own (#3).
3. 5.2 Weight in `core`, and pallet weight on the station screen.
4. Size and carrier cards (5.1 additions), carrier default (5.3).
5. 5.4 Booking service against the platform's test mode.
6. 5.5 Printing; needs the printer.
7. Pilot with Kim on DF for one week, booking for real, office still checks in the DF portal.
8. Turn off the Wednesday manual typing. Then Johannes Andersen.

## 7. Risks

- **Long pallets** (180, 240) may be priced by load metre or pallet space; the platform may not
  have a product for them. Needs DF's answer (§8 Q2).
- **Calculated weight** can be off; DF may re-weigh and charge the difference. Same as today.
- **Stacking**: Kim mentioned two units can sometimes share a pallet slot. The floor flow handles it
  (one pallet, many pieces); the booking just sees one pallet.
- **Office's Wednesday pre-booking** may be needed by DF for capacity planning. If so, we send a
  forecast from the week plan and correct it at close, instead of booking at close.
- Weight missing on old order documents: handled by the manual weight step.

## 8. Open questions

For Kim / the office:

1. Which carrier portal and agreement do you use for each carrier (URL, customer numbers)?
   This also tells us which "Johannes Andersen" it is.
2. Does DF need the booking the week before (capacity), or is booking on the day fine?
3. What exactly goes into a booking today: delivery date, contact phone, "carry in" or other
   services, pallet exchange?
4. Label printer: which, and where at packing?

For Danske Fragtmænd:

1. Can we book via Shipmondo (or nShift) on our own agreement? Any direct API for customers?
2. Product codes for half, EUR, 180 and 240 pallets. Load metre pricing?
3. Label spec: size, ZPL, SSCC or their own colli number.

For Johannes Andersen:

1. Which booking system; can it take a file, e-mail list, EDI or API?
2. Will you accept our own pallet labels (with an SSCC barcode)?
3. Are you on nShift, Shipmondo or Cargoson?
