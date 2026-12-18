// The week plan from the portal's production lists: the opening functions 3E
// prints, an order from its list, the 3E file on top, the week in the URL, and
// the route logic with rpt.week_plan_documents.

import { readSheet } from "read-excel-file/node";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Claims } from "@/lib/db";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import { DEFAULT_ELEMENT_TYPE_RULES } from "@/lib/orderdoc/element-types";
import { IN_PROGRESS_ORDERS, NOW, seedConfig, seedOctober } from "@/lib/reports/test-support";
import { documentFrameType, isFoilColour, PRODUCTION_GROUPS } from "./classify";
import { handleWeekPlan } from "./handler";
import { readWeekPlanTables } from "./mdb";
import { dayLabel, proposalBasis, weekPlanProposal } from "./batches";
import {
  initialsOf,
  listLooksIncomplete,
  mergeOrder,
  mergeWeekPlans,
  orderFromDocument,
  portalWeekPlan,
  positionNumberOf,
  weekPlanFor,
} from "./portal";
import { tables } from "./test-support";
import { weekPlanOrderSchema, type WeekPlan } from "./types";
import {
  defaultPlanWeek,
  mondayOf,
  parseWeekParam,
  shiftWeek,
  weekChoiceLabel,
  weekChoices,
  weekParam,
  weekRange,
  weekRangeWithYear,
} from "./week";

/** A production list of week 48 as the parser leaves it: a two-leaf stable door, two top hung windows, a rail. */
function productionList(orderNo: number) {
  return {
    header: {
      orderNumber: orderNo,
      customer: ["Kongerslev Trælast Aps", "Syrenvej 6"],
      deliveryWeek: 48,
      date: "2026-10-22",
      caseHandler: "Flemming B. Vilhelmsen",
      packageInfo: " Lavt pakket på palle ",
    },
    positions: [
      {
        number: 1,
        quantity: 1,
        system: "70 mm Industri",
        frameColour: "Hvid",
        sashColour: "Hvid",
        notes: ["Kogreb knop 2 sider"],
        fields: [
          { opening: "Industridør stående", frameSize: "800,0 * 2000,0" },
          { opening: "Industridør H.U. falle m/galv.trin", frameSize: "800,0 * 2000,0" },
        ],
      },
      {
        number: 2,
        quantity: 2,
        system: "DANLINE",
        frameColour: "Lightgrau/hvid",
        sashColour: "Lightgrau/hvid",
        notes: [],
        fields: [{ opening: "Topstyret ud", frameSize: "1000,0 * 900,0" }],
      },
      { number: 3, quantity: 1, system: "SOFTLINE", notes: [], fields: [{ opening: "Montageskinne", frameSize: null }] },
    ],
  };
}

describe("from the production lists", () => {
  it("types the openings 3E prints", () => {
    const t = (openings: string[], system: string) =>
      documentFrameType(openings.map((opening) => ({ opening })), system)?.type ?? null;
    expect(t(["Bundhængt SV"], "70 mm SV & SJV")).toBe("SV");
    expect(t(["Bundhængt SV"], "70 mm SV & SJ")).toBe("SV");
    // "SV" on the opening decides in any system, however it is spaced or cased.
    for (const o of ["Bundhængt SV", "Bundhængt  SV", "Bundhængt-SV", "bundhængt sv", " BUNDHÆNGT SV "]) {
      expect(t([o], "SOFTLINE"), o).toBe("SV");
      expect(t(["Fast karm", o], "SOFTLINE"), o).toBe("SV");
    }
    // Order 58962: a plain bottom hung sash in Softline is a normal D/K window.
    expect(t(["Fast karm", "Bundhængt"], "SOFTLINE")).toBe("DK");
    expect(t(["Fast karm"], "70 mm SV & SJV")).toBe("FK S");
    expect(t(["Industridør H.U. falle m/galv.trin"], "70 mm Industri")).toBe("SD");
    expect(t(["Industridør stående", "Industridør H.U. falle m/alu.trin"], "70 mm Industri")).toBe("DB FD/ID");
    expect(t(["Industri dør V.I. falle m/galv.trin"], "70 mm Industri")).toBe("SD");
    expect(t(["Drej Kip V.I."], "SOFTLINE")).toBe("DK");
    expect(t(["Dreje/kip højre"], "SOFTLINE")).toBe("DK");
    expect(t(["Dreje venstre", "Fast karm", "Dreje højre"], "SOFTLINE")).toBe("DB DK");
    expect(t(["Fast karm", "Drej Kip H.I.", "Fast karm"], "SOFTLINE")).toBe("DK");
    expect(t(["Topstyret ud"], "DANLINE")).toBe("TS");
    // Bente, 18-12-2026 (order 59079, week 1 2027): "DK er vinduer med en ramme, drej-kip, topstyret, sidehængt og kip
    // i System: Softline eller 70 mm Industri." 40 top hung windows in 70 mm Industri went to TS; they are DK.
    expect(t(["Topstyret ud"], "70 mm Industri")).toBe("DK");
    expect(t(["Topstyret ud"], "SOFTLINE")).toBe("DK");
    expect(t(["Topstyret ud", "Topstyret ud"], "70 mm Industri")).toBe("DB DK");
    expect(t(["Topvende"], "SOFTLINE")).toBe("DK");
    expect(t(["Topvende"], "70 mm Industri")).toBe("DK");
    // In the stable window system a sash is a stable window.
    expect(t(["Topstyret ud"], "70 mm SV & SJV")).toBe("SV");
    expect(t(["Sidehængt højre ud"], "70 mm SV & SJV")).toBe("SV");
    expect(t(["Terrassedør d/k H.I."], "SOFTLINE")).toBe("DK TD");
    expect(t(["Terrassedør V.U. m/iso. trin"], "SOFTLINE")).toBe("TD");
    expect(t(["Terrassedør drej/kip"], "SOFTLINE")).toBe("DK TD");
    expect(t(["Terrassedør h.i."], "SOFTLINE")).toBe("DK TD");
    expect(t(["Industridør H.U. med alutrin"], "70 mm Industri")).toBe("FD/ID");
    expect(t(["Fast karm", "Facadedør V.I. falle/rigle med alutrin", "Fast karm"], "SOFTLINE")).toBe("FD/ID");
    expect(t(["Sidehængt V.U. med anverfer", "Sidehængt H.U. med anverfer"], "DANLINE")).toBe("DB SH");
    expect(t(["Sidehængt højre ud"], "70 mm Industri")).toBe("DK");
    expect(t(["Fast karm"], "DANLINE")).toBe("FK DL");
    // Bente, 27-11-2026: orders 58830, 59000 and 58774.
    expect(t(["Topvende"], "DANLINE")).toBe("TV");
    expect(t(["Fast karm", "Kip / skydedør mod højre (indefra)", "Fast karm"], "SOFTLINE")).toBe("KS dør");
    expect(t(["Kip / skydedør mod venstre (indefra)"], "SOFTLINE")).toBe("KS dør");
    // Orders 58859 and 58579: counted as SD for now.
    expect(t(["Indv. dør venstre wc"], "70 mm Industri")).toBe("SD");
    expect(t(["Indv. dør venstre hængt"], "70 mm Industri")).toBe("SD");
    // Order 58725. Bente, 27-11-2026: a horse box is a window, not a door. In the stable window system a stable window.
    expect(t(["Hesteboks greb udv VU"], "70 mm Industri")).toBe("DK");
    expect(t(["Hesteboks greb udv VU"], "70 mm SV & SJV")).toBe("SV");
    expect(t(["Montageskinne"], "SOFTLINE")).toBeNull();
  });

  it("puts an opening that names a Scan type in that type's column", () => {
    const t = (openings: string[], system: string) =>
      documentFrameType(openings.map((opening) => ({ opening })), system)?.type ?? null;
    // Order 59079: these went to Dr/ki before.
    expect(t(["Bundhængt Kip T26"], "70 mm Industri")).toBe("T26");
    expect(t(["Drej Kip H.I. T10"], "70 mm Industri")).toBe("T10");
    expect(t(["Fast karm", "Drej Kip T41"], "70 mm Industri")).toBe("T41");
    expect(PRODUCTION_GROUPS.scan).toContain(t(["Drej Kip H.I. T10"], "70 mm Industri"));
    // Two Scan types: the first one named wins.
    expect(t(["Drej Kip T16", "Drej Kip T20"], "70 mm Industri")).toBe("T16");
    // A T-code with no column, or a T inside a word, changes nothing.
    expect(t(["Drej Kip T12"], "70 mm Industri")).toBe("DK");
    expect(t(["Drej Kip KT10"], "70 mm Industri")).toBe("DK");
  });

  it("takes initials from the case handler's name", () => {
    expect(initialsOf("Flemming B. Vilhelmsen")).toBe("fbv");
    expect(initialsOf("Mai-Britt Undall-Behrend")).toBe("mub");
    expect(initialsOf("Vibeke Lyberth Nielsen")).toBe("vln");
    expect(initialsOf("Vibeke")).toBe("Vibeke");
    expect(initialsOf(null)).toBe("");
  });

  it("reads an order from its list, with hours from the calculated times", () => {
    const seconds = new Map([
      ["doer", 3600],
      ["vindue-1-fag", 1800],
    ]);
    const o = orderFromDocument({ order_no: 58781, ...productionList(58781) }, seconds, DEFAULT_ELEMENT_TYPE_RULES, 2648);
    expect(o).toMatchObject({
      customer: "Kongerslev Trælast Aps",
      responsible: "fbv",
      amount: null,
      remark: "Kogreb knop 2 sider",
      // The door 1 h, two windows 0.5 h each, and the rail a 1-light window to the portal's rules.
      hours: 2.5,
      // The rail has no element type but is an element of the list.
      elements: 4,
      welds: 3 + 2 * 2 + 1,
      // Two Lightgrau/hvid windows, a white door and a rail without colours.
      foil: "delvis",
      freeFields: {},
      packageInfo: "Lavt pakket på palle",
      source: "portal",
    });
    expect(o.types).toEqual([
      { type: "DB SD", base: "ID", count: 1 },
      { type: "TS", base: "TS", count: 2 },
    ]);
    expect(o.unknown).toEqual(["Pos. 3: Montageskinne"]);
    expect(orderFromDocument({ order_no: 1, ...productionList(1) }, null, DEFAULT_ELEMENT_TYPE_RULES, 2648).hours).toBeNull();
  });

  it("counts the BS list's positions as bue/skrå and reads påklæbet sprosse (Bente, 18-12-2026)", () => {
    const list = productionList(59046);
    const [door, windows, rail] = list.positions;
    // The two windows are on the order's BS list (rpt.week_plan_documents marks them), with påklæbet sprosse.
    const doc = {
      order_no: 59046,
      header: list.header,
      positions: [door, { ...windows, bs: true, notes: ["Påklæbet sprosse monteret fra fabrik", "Glasset kan ikke udtages ved montage"] }, rail],
    };
    const o = orderFromDocument(doc, null, DEFAULT_ELEMENT_TYPE_RULES, 2701);
    // The type is kept (Kontor counts it there); the mark moves it in BKS and Kim.
    expect(o.types).toEqual([
      { type: "DB SD", base: "ID", count: 1 },
      { type: "TS", base: "TS", count: 2, bs: true },
    ]);
    expect(o.elements).toBe(4);
    expect(o.gluedBars).toBe(true);
    // The same type with and without the mark are two entries.
    const mixed = orderFromDocument(
      { order_no: 58986, header: list.header, positions: [windows, { ...windows, number: 4, quantity: 1, bs: true }] },
      null,
      DEFAULT_ELEMENT_TYPE_RULES,
      2701
    );
    expect(mixed.types).toEqual([
      { type: "TS", base: "TS", count: 2 },
      { type: "TS", base: "TS", count: 1, bs: true },
    ]);
    expect(mixed.gluedBars).toBe(false);
    const glued = { order_no: 59068, header: list.header, positions: [{ ...door, notes: ["påklæbet sprosse udv. & indv."] }] };
    expect(orderFromDocument(glued, null, DEFAULT_ELEMENT_TYPE_RULES, 2702).gluedBars).toBe(true);
    // The note wraps between "påklæbet" and "sprosse": the position's lines are read as one text.
    const wrapped = {
      order_no: 59068,
      header: list.header,
      positions: [{ ...door, notes: ["Hvid pvc 116 mm karm med 55 mm påklæbet", "sprosse udv. & indv."] }],
    };
    expect(orderFromDocument(wrapped, null, DEFAULT_ELEMENT_TYPE_RULES, 2702).gluedBars).toBe(true);
    // Not across two positions, and "Sprosseflugt" alone is no mark.
    const apart = {
      order_no: 59068,
      header: list.header,
      positions: [{ ...door, notes: ["Folie påklæbet"] }, { ...windows, notes: ["Sprosseflugt 500 mm"] }],
    };
    expect(orderFromDocument(apart, null, DEFAULT_ELEMENT_TYPE_RULES, 2702).gluedBars).toBe(false);
  });

  it("lets the production list decide what is counted on the positions of an order in both", () => {
    // The list's order 58781: a double door and two bue/skrå TS windows with påklæbet sprosse. 3E's: four TS and a TD.
    const list = productionList(58781);
    const [door, windows] = list.positions;
    const fromList = orderFromDocument(
      { order_no: 58781, header: list.header, positions: [door, { ...windows, bs: true, notes: ["Påklæbet sprosse"] }] },
      null,
      DEFAULT_ELEMENT_TYPE_RULES,
      2648
    );
    const portal: WeekPlan = { year: 2026, week: 48, fileName: null, orders: [fromList] };
    const mdb = readWeekPlanTables(tables(), "Uge 48.MDB");
    const fromMdb = mdb.orders[0];
    const merged = mergeWeekPlans(portal, mdb).orders[0];
    expect(merged).toMatchObject({ orderNo: 58781, source: "begge", gluedBars: true });
    // From the list: types with the bue/skrå mark, elements, welds, foil, unknown positions and batch lines.
    expect(merged.types).toEqual([
      { type: "DB SD", base: "ID", count: 1 },
      { type: "TS", base: "TS", count: 2, bs: true },
    ]);
    expect(merged.elements).toBe(3);
    expect(merged.welds).toBe(fromList.welds);
    expect(merged.unknown).toEqual(fromList.unknown);
    expect(merged.lines).toEqual(fromList.lines);
    expect(merged.foil).toBe(fromList.foil);
    // 3E counted 5 frames: kept for "Om udtrækket", not used.
    expect(fromMdb.elements).toBe(5);
    expect(merged.elements3e).toBe(5);
    // From 3E: what the lists do not print, and its own hours.
    expect(merged).toMatchObject({
      amount: 21528,
      hours: 7.9,
      batches: [260825, 260827],
      remark: "Kogreb knop begge sider",
      foilApproved: true,
      freight: fromMdb.freight,
      freeFields: fromMdb.freeFields,
      htm: fromMdb.htm,
      week: 2648,
      responsible: "fbv",
    });
    // The list's package info and, without a 3E remark, its notes.
    expect(merged.packageInfo).toBe("Lavt pakket på palle");
    expect(mergeOrder(fromList, { ...fromMdb, remark: null }).remark).toBe(fromList.remark);

    // The planner's error (59079): "Topstyret" in 70 mm Industri. A 3E position without FSystem is typed TS; the list says DK.
    const industri = orderFromDocument(
      { order_no: 58781, header: list.header, positions: [door, { ...windows, quantity: 40, system: "70 mm Industri" }] },
      null,
      DEFAULT_ELEMENT_TYPE_RULES,
      2648
    );
    const noSystem = tables();
    noSystem.P_Technik = noSystem.P_Technik.map((t) => ({ ...t, FSystem: null }));
    const typedBy3e = readWeekPlanTables(noSystem, "Uge 48.MDB").orders[0];
    expect(typedBy3e.types).toContainEqual({ type: "TS", base: "TS", count: 4 });
    expect(mergeOrder(industri, typedBy3e).types).toEqual([
      { type: "DB SD", base: "ID", count: 1 },
      { type: "DK", base: "DK", count: 40 },
    ]);

    // A bue/skrå position whose Stück was raised in 3E after the list was printed: one frame on the list, two in 3E.
    // The list's one is counted, the difference kept.
    const changed = mergeOrder(
      { ...fromList, types: [{ type: "DB DK", base: "DK", count: 1, bs: true }], elements: 1, welds: 3 },
      { ...fromMdb, types: [{ type: "DK", base: "DK", count: 2 }], elements: 2, welds: 4 }
    );
    expect(changed).toMatchObject({ types: [{ type: "DB DK", base: "DK", count: 1, bs: true }], elements: 1, welds: 3, elements3e: 2 });

    // A list with no countable position (not parsed yet) decides nothing: 3E's figures, as for an order without a list.
    const empty = orderFromDocument({ order_no: 58781, header: list.header, positions: [] }, null, DEFAULT_ELEMENT_TYPE_RULES, 2648);
    const fallback = mergeOrder(empty, fromMdb);
    expect(fallback).toMatchObject({ types: fromMdb.types, elements: 5, welds: fromMdb.welds, lines: fromMdb.lines, source: "begge" });
    expect(fallback.elements3e).toBeUndefined();
    expect(fallback.countedBy3e).toEqual({ listPositions: 0, positions3e: 2 });
    expect(merged.countedBy3e).toBeUndefined();

    // An order only the 3E file has is kept whole.
    const only3e = mergeWeekPlans(portal, mdb).orders[1];
    expect(only3e).toEqual({ ...mdb.orders[1], source: "3e" });
  });

  it("does not let a list with fewer positions than 3E decide", () => {
    const list = productionList(58781);
    const [door, windows] = list.positions;
    const fromMdb = readWeekPlanTables(tables(), "Uge 48.MDB").orders[0];
    // Both count the positions that hold elements, the list by position number; a complete list has as many as 3E.
    expect(fromMdb.positions).toBe(2);
    const whole = orderFromDocument({ order_no: 58781, header: list.header, positions: [door, windows] }, null, DEFAULT_ELEMENT_TYPE_RULES, 2648);
    expect(whole.positions).toBe(2);
    expect(listLooksIncomplete(whole, fromMdb)).toBe(false);

    // Only the BS list is parsed so far: position 2 of the order's two.
    const bsOnly = orderFromDocument(
      { order_no: 58781, header: list.header, positions: [{ ...windows, bs: true }] },
      null,
      DEFAULT_ELEMENT_TYPE_RULES,
      2648
    );
    expect(bsOnly).toMatchObject({ positions: 1, elements: 2 });
    expect(listLooksIncomplete(bsOnly, fromMdb)).toBe(true);
    const partial = mergeOrder(bsOnly, fromMdb);
    // 3E's position figures, as for an order without a list, and the two counts for "Om udtrækket".
    expect(partial).toMatchObject({
      types: fromMdb.types,
      elements: 5,
      welds: fromMdb.welds,
      lines: fromMdb.lines,
      foil: "delvis",
      positions: 2,
      source: "begge",
      countedBy3e: { listPositions: 1, positions3e: 2 },
    });
    expect(partial.elements3e).toBeUndefined();

    // An order whose every position is bue/skrå (59046, 59052) has a BS list alone: as many positions as 3E, so it decides.
    const allBs = mergeOrder(bsOnly, { ...fromMdb, positions: 1 });
    expect(allBs.types).toEqual([{ type: "TS", base: "TS", count: 2, bs: true }]);
    expect(allBs.countedBy3e).toBeUndefined();
    // The Stück of the position was raised in 3E after the list was printed: more frames, not more positions.
    const changed = mergeOrder(bsOnly, { ...fromMdb, positions: 1, elements: 4 });
    expect(changed).toMatchObject({ elements: 2, elements3e: 4 });
    // A coupled element (59087: "Koblet element, delt i 3."): one 3E position with three frames, on the list a
    // sub-position per frame, each with Antal 1. One position number against one 3E position, the same three frames:
    // the list decides.
    const coupled = orderFromDocument(
      {
        order_no: 58781,
        header: list.header,
        positions: [1, 2, 3].map((subNumber) => ({ ...windows, number: 1, subNumber, label: `1.${subNumber}`, quantity: 1 })),
      },
      null,
      DEFAULT_ELEMENT_TYPE_RULES,
      2648
    );
    expect(coupled).toMatchObject({ positions: 1, elements: 3 });
    const coupled3e = { ...fromMdb, positions: 1, elements: 3 };
    expect(listLooksIncomplete(coupled, coupled3e)).toBe(false);
    const coupledMerged = mergeOrder(coupled, coupled3e);
    expect(coupledMerged).toMatchObject({ types: coupled.types, positions: 1, elements: 3, elements3e: 3 });
    expect(coupledMerged.countedBy3e).toBeUndefined();

    const fromList = (positions: unknown[]) =>
      orderFromDocument({ order_no: 58781, header: list.header, positions }, null, DEFAULT_ELEMENT_TYPE_RULES, 2648);
    const split = (number: number) =>
      [1, 2, 3].map((subNumber) => ({ ...windows, number, subNumber, label: `${number}.${subNumber}`, quantity: 1 }));
    // 59087 as it is: 1.1 to 1.3 and 2.1 to 2.3, six frames on two position numbers, two positions in 3E. The list decides.
    const twoCoupled = fromList([...split(1), ...split(2)]);
    expect(twoCoupled).toMatchObject({ positions: 2, elements: 6 });
    const twoCoupledMerged = mergeOrder(twoCoupled, { ...fromMdb, positions: 2, elements: 6 });
    expect(twoCoupledMerged).toMatchObject({ types: twoCoupled.types, positions: 2, elements: 6, elements3e: 6 });
    expect(twoCoupledMerged.countedBy3e).toBeUndefined();
    // The same list with a third position not read, three in 3E: six sub-positions do not make up for it.
    const threeIn3e = { ...fromMdb, positions: 3, elements: 7 };
    expect(listLooksIncomplete(twoCoupled, threeIn3e)).toBe(true);
    expect(mergeOrder(twoCoupled, threeIn3e)).toMatchObject({
      types: fromMdb.types,
      elements: 7,
      positions: 3,
      countedBy3e: { listPositions: 2, positions3e: 3 },
    });
    // Positions coupled to each other (58986: "1.1" with "Kobles med pos. 2" and "2.2"): two numbers, two in 3E.
    const across = fromList([
      { ...windows, number: 1, subNumber: 1, label: "1.1", quantity: 1 },
      { ...windows, number: 2, subNumber: 2, label: "2.2", quantity: 1 },
    ]);
    expect(across).toMatchObject({ positions: 2, elements: 2 });
    expect(listLooksIncomplete(across, { ...fromMdb, positions: 2 })).toBe(false);
    // A position that holds no element (no Antal, or no fields) is not counted, whatever its number.
    expect(fromList([door, { ...windows, number: 7, quantity: 0 }, { ...windows, number: 8, fields: [] }]).positions).toBe(1);
    // A number that cannot be read: the label's leading digits, else a position of its own, never merged into another.
    expect(positionNumberOf({ number: 3 })).toBe(3);
    expect(positionNumberOf({ number: "3" })).toBe(3);
    expect(positionNumberOf({ label: "2.3" })).toBe(2);
    expect(positionNumberOf({ number: null, label: "?" })).toBeNull();
    expect(positionNumberOf({ number: 0 })).toBeNull();
    const byLabel = fromList([
      { ...windows, number: undefined, label: "1.1", quantity: 1 },
      { ...windows, number: undefined, label: "1.2", quantity: 1 },
    ]);
    expect(byLabel).toMatchObject({ positions: 1, elements: 2 });
    const unreadable = fromList([door, { ...windows, number: undefined }, { ...windows, number: null, label: "" }]);
    expect(unreadable).toMatchObject({ positions: 3, elements: 5 });
    // More positions on the list than in 3E (one taken out of 3E after the print) is no sign of a missing one.
    expect(mergeOrder(whole, { ...fromMdb, positions: 1 }).countedBy3e).toBeUndefined();
    // A 3E plan posted without position counts (an older page): the rule as before.
    const older = { ...fromMdb, positions: undefined };
    expect(mergeOrder(bsOnly, older).types).toEqual(bsOnly.types);
    // The posted plan carries the count, and none of the server's marks.
    const posted = weekPlanOrderSchema.parse({ ...partial, source: undefined });
    expect(posted.positions).toBe(2);
    expect(posted).not.toHaveProperty("countedBy3e");
    expect(posted).not.toHaveProperty("elements3e");
  });

  it("keeps the list's foil answer when the list read colours, also when it is none", () => {
    const list = productionList(58781);
    const [door, windows] = list.positions;
    const fromMdb = readWeekPlanTables(tables(), "Uge 48.MDB").orders[0];
    expect(fromMdb.foil).toBe("delvis");
    // Every colour on the list is "Hvid": no foil, whatever 3E's colours say.
    const white = orderFromDocument(
      { order_no: 58781, header: list.header, positions: [door, { ...windows, frameColour: "Hvid", sashColour: "Hvid" }] },
      null,
      DEFAULT_ELEMENT_TYPE_RULES,
      2648
    );
    expect(white.foil).toBeNull();
    const merged = mergeOrder(white, fromMdb);
    expect(merged.foil).toBeNull();
    expect(merged.lines?.some((l) => isFoilColour(l.colour))).toBe(false);
    // A list without colours cannot say: 3E's.
    const bareDoor = { ...door, frameColour: undefined, sashColour: undefined };
    const bareWindows = { ...windows, frameColour: undefined, sashColour: undefined };
    const colourless = orderFromDocument(
      { order_no: 58781, header: list.header, positions: [bareDoor, bareWindows] },
      null,
      DEFAULT_ELEMENT_TYPE_RULES,
      2648
    );
    expect(colourless.foil).toBeNull();
    expect(mergeOrder(colourless, fromMdb).foil).toBe("delvis");
    // The list's foil when it has some.
    const foiled = orderFromDocument({ order_no: 58781, header: list.header, positions: [windows] }, null, DEFAULT_ELEMENT_TYPE_RULES, 2648);
    expect(mergeOrder(foiled, { ...fromMdb, positions: 1, foil: null }).foil).toBe("folie");
  });

  it("falls back to the list's handler and hours when 3E has none", () => {
    const list = productionList(58781);
    const fromList = { ...orderFromDocument({ order_no: 58781, ...list }, null, DEFAULT_ELEMENT_TYPE_RULES, 2648), hours: 6.5 };
    const fromMdb = readWeekPlanTables(tables(), "Uge 48.MDB").orders[0];
    // 3E's win when it has them.
    expect(mergeOrder({ ...fromList, responsible: "mub" }, fromMdb)).toMatchObject({ responsible: "fbv", hours: 7.9 });
    // A blank handler in 3E, and an export without PosZeit (hours 0).
    expect(mergeOrder(fromList, { ...fromMdb, responsible: "", hours: 0 })).toMatchObject({ responsible: "fbv", hours: 6.5 });
    expect(mergeOrder(fromList, { ...fromMdb, hours: null }).hours).toBe(6.5);
    // A viewer's list has no hours: 3E's 0 stays.
    expect(mergeOrder({ ...fromList, hours: null }, { ...fromMdb, hours: 0 }).hours).toBe(0);
  });

  it("puts the 3E file on top of the lists", () => {
    const portal: WeekPlan = {
      year: 2026,
      week: 48,
      fileName: null,
      orders: [
        orderFromDocument({ order_no: 58700, ...productionList(58700) }, null, DEFAULT_ELEMENT_TYPE_RULES, 2648),
        orderFromDocument({ order_no: 58781, ...productionList(58781) }, null, DEFAULT_ELEMENT_TYPE_RULES, 2648),
      ],
    };
    const merged = mergeWeekPlans(portal, readWeekPlanTables(tables(), "Uge 48.MDB"));
    expect(merged.fileName).toBe("Uge 48.MDB");
    expect(merged.orders.map((o) => [o.orderNo, o.source])).toEqual([
      [58700, "portal"],
      [58781, "begge"],
      [58790, "3e"],
    ]);
    expect(merged.orders[1]).toMatchObject({ amount: 21528, hours: 7.9, batches: [260825, 260827], remark: "Kogreb knop begge sider" });
    // The list's counts: a double door, two TS windows and a rail (3E has four TS and a TD).
    expect(merged.orders[1]).toMatchObject({ elements: 4, elements3e: 5, types: portal.orders[1].types });
    // 3E has no package info: the list's is kept.
    expect(merged.orders[1].packageInfo).toBe("Lavt pakket på palle");
    expect(mergeWeekPlans(portal, null)).toBe(portal);
  });

  it("reads and moves the week in the URL", () => {
    expect(parseWeekParam("2026-48")).toEqual({ year: 2026, week: 48 });
    expect(parseWeekParam("2026-53")).toEqual({ year: 2026, week: 53 });
    expect(parseWeekParam("2027-53")).toBeNull();
    expect(parseWeekParam("2026-5")).toEqual({ year: 2026, week: 5 });
    expect(parseWeekParam("48")).toBeNull();
    expect(weekParam({ year: 2026, week: 5 })).toBe("2026-05");
    expect(shiftWeek({ year: 2026, week: 53 }, 1)).toEqual({ year: 2027, week: 1 });
    expect(shiftWeek({ year: 2027, week: 1 }, -1)).toEqual({ year: 2026, week: 53 });
    expect(mondayOf({ year: 2026, week: 48 })).toBe("2026-11-23");
    expect(defaultPlanWeek(NOW)).toEqual({ year: 2026, week: 48 });
  });

  it("labels weeks with their dates, also across New Year", () => {
    expect(weekRange({ year: 2026, week: 48 })).toBe("23/11–29/11");
    expect(weekRangeWithYear({ year: 2026, week: 48 })).toBe("23/11–29/11 2026");
    expect(weekRangeWithYear({ year: 2026, week: 53 })).toBe("28/12 2026–03/01 2027");
    expect(weekRangeWithYear({ year: 2026, week: 1 })).toBe("29/12 2025–04/01 2026");
    expect(weekChoiceLabel({ year: 2026, week: 48 }, 2026)).toBe("Uge 48 (23/11–29/11)");
    expect(weekChoiceLabel({ year: 2027, week: 1 }, 2026)).toBe("Uge 1, 2027 (04/01–10/01)");
    expect(weekChoiceLabel({ year: 2026, week: 53 }, 2026)).toBe("Uge 53 (28/12–03/01)");

    const around = { year: 2026, week: 52 };
    const near = weekChoices(around, { year: 2026, week: 52 }, 1, 2).map(weekParam);
    expect(near).toEqual(["2026-51", "2026-52", "2026-53", "2027-01"]);
    // A week outside the list is added in its place.
    const far = weekChoices(around, { year: 2026, week: 10 }, 1, 1).map(weekParam);
    expect(far).toEqual(["2026-10", "2026-51", "2026-52", "2026-53"]);
  });
});

describe("handleWeekPlan", () => {
  let db: TestDb;
  let packed: number;
  let otherPacked: number;
  const admin = testClaims("admin");
  const viewer = testClaims("viewer");
  const as = (claims: Claims | null, allow = true) => ({
    getAccess: async () => (claims ? { claims } : null),
    now: () => NOW,
    allow: async () => allow,
  });
  const get = (week = "2026-48") =>
    new Request(`http://localhost/api/ugeplan?uge=${week}`, { headers: { "x-real-ip": "10.0.0.1" } });
  const post = (body: unknown, week: string | null = "2026-48") =>
    new Request(`http://localhost/api/ugeplan${week ? `?uge=${week}` : ""}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": "10.0.0.1" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  beforeAll(async () => {
    db = await createTestDb();
  });
  beforeEach(async () => {
    await db.reset();
    await seedConfig(db);
    await seedOctober(db, IN_PROGRESS_ORDERS);
    [{ order_no: packed }] = await db.withService((tx) =>
      tx.query<{ order_no: number }>("select order_no from core.orders where status = 'packed' order by order_no limit 1")
    );
    // Week 48 lists of a packed order and of one not scanned yet, and a week 48 list a year older.
    const docs: { file_name: string; order_no: number; print_date: string | null; parsed: unknown }[] = [
      { file_name: "a.pdf", order_no: packed, print_date: "2026-11-18", parsed: productionList(packed) },
      { file_name: "b.pdf", order_no: 58999, print_date: "2026-11-17", parsed: productionList(58999) },
      { file_name: "c.pdf", order_no: 40001, print_date: "2025-11-17", parsed: productionList(40001) },
      // Moved: the newer list says week 50, so the order leaves week 48.
      { file_name: "d1.pdf", order_no: 58998, print_date: "2026-10-22", parsed: productionList(58998) },
      {
        file_name: "d2.pdf",
        order_no: 58998,
        print_date: "2026-11-10",
        parsed: { ...productionList(58998), header: { ...productionList(58998).header, deliveryWeek: 50 } },
      },
      // Odd parsed values must not break the call.
      {
        file_name: "e.pdf",
        order_no: 58997,
        print_date: null,
        parsed: { ...productionList(58997), header: { deliveryWeek: 48.5, date: "2026-02-30" } },
      },
    ];
    // derive takes the week from the list; the seed gave the order another. The second packed order keeps
    // its seeded week although a list says 48: the week core.orders gives an order wins.
    await db.withService((tx) =>
      tx.query("update core.orders set delivery_year = 2026, delivery_week = 48 where order_no = $1", [packed])
    );
    [{ order_no: otherPacked }] = await db.withService((tx) =>
      tx.query<{ order_no: number }>(
        "select order_no from core.orders where status = 'packed' and order_no <> $1 order by order_no limit 1",
        [packed]
      )
    );
    docs.push({ file_name: "f.pdf", order_no: otherPacked, print_date: "2026-11-18", parsed: productionList(otherPacked) });
    await db.withService((tx) =>
      tx.query(
        `insert into raw.order_documents (file_name, order_no, print_date, parsed)
         select file_name, order_no, print_date, parsed
           from jsonb_to_recordset($1::jsonb) as d(file_name text, order_no integer, print_date date, parsed jsonb)`,
        [JSON.stringify(docs)]
      )
    );
  });
  afterAll(() => db.close());

  it("builds the week from the production lists, without a file", async () => {
    const res = await handleWeekPlan(get(), as(viewer));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain('filename="ugeplan-uge-48-2026.xlsx"');
    const buffer = Buffer.from(await res.arrayBuffer());
    const bks = await readSheet(buffer, "BKS");
    const head = bks[7];
    const orderRows = bks.filter((r) => typeof r[1] === "number");
    expect(orderRows.map((r) => r[1])).toEqual([packed, 58999].sort((a, b) => a - b));
    const row = orderRows.find((r) => r[1] === packed)!;
    expect(String(row[head.indexOf("Prod.")])).toMatch(/^Pakket/);
    expect(row[head.indexOf("DB SD")]).toBe(1);
    expect(row[head.indexOf("TS")]).toBe(2);
    // The colours come through rpt.week_plan_documents.
    expect(row[head.indexOf("Folie")]).toBe("Delvis folie");
    expect(orderRows.find((r) => r[1] === 58999)![head.indexOf("Prod.")]).toBe("Ikke startet");
    // A viewer may not see the calculated times.
    const info = (await readSheet(buffer, "Om udtrækket")).map((r) => r[0]);
    expect(info).toContain("Timer er tomme: der er ingen kalkulerede tider, eller din rolle må ikke se dem (kun planlægger, ledelse og admin).");

    const log = await db.withService((tx) =>
      tx.query<{ action: string; subject: string }>("select action, subject from app.audit_log")
    );
    expect(log).toEqual([{ action: "export.weekplan", subject: "ugeplan-uge-48-2026.xlsx" }]);
  });

  it("gives the plain download the page's plan and batch proposal, whatever the role", async () => {
    // The page: loadPortalWeekPlan is weekPlanFor as the user, then weekPlanProposal.
    const pagePlan = await db.withUser(admin, (tx) => weekPlanFor(tx, 2026, 48));
    const { proposal, monday } = weekPlanProposal(pagePlan);
    expect(proposal.batches.length).toBeGreaterThan(1);
    // The download's input without a 3E file is the same plan, for a viewer too (hours aside, which the proposal does not read).
    const downloadPlan = await db.withUser(viewer, (tx) => weekPlanFor(tx, 2026, 48, null));
    const noHours = (p: WeekPlan) => ({ ...p, orders: p.orders.map((o) => ({ ...o, hours: null })) });
    expect(noHours(downloadPlan)).toEqual(noHours(pagePlan));
    expect(weekPlanProposal(downloadPlan)).toEqual({ proposal, monday });

    const res = await handleWeekPlan(get(), as(viewer));
    const sheet = await readSheet(Buffer.from(await res.arrayBuffer()), "Batchforslag");
    expect(sheet[1][0]).toContain(proposalBasis(pagePlan));
    const head = sheet[2];
    const col = (name: string) => head.indexOf(name);
    const rows = sheet.slice(3, 3 + proposal.batches.length);
    const cells = (r: unknown[]) => ({
      no: r[col("Forslag nr.")],
      day: r[col("Dag")],
      category: r[col("Kategori")],
      orders: r[col("Ordrer")],
      doors: r[col("Døre")] ?? 0,
      windows: r[col("Vinduer")] ?? 0,
      units: r[col("Enheder")] ?? 0,
      welds: r[col("Svejs. (ca.)")] ?? 0,
    });
    expect(rows.map(cells)).toEqual(
      proposal.batches.map((b) => ({
        no: b.no,
        day: dayLabel(b.day, monday),
        category: b.category,
        orders: b.orders.map((o) => String(o.orderNo)).join(", "),
        doors: b.doors,
        windows: b.windows,
        units: b.units,
        welds: b.welds,
      }))
    );
    expect(sheet[3 + proposal.batches.length][0]).toBe("I alt");
    const perDay = sheet.filter((r) => typeof r[1] === "string" && r[1].includes(" batches, ")).map((r) => [r[0], r[1]]);
    expect(perDay).toEqual(
      proposal.days.map((d) => [
        dayLabel(d.day, monday),
        `${d.batches.length} batches, ${d.doors} døre, ${d.units} enheder, ca. ${d.welds} svejsninger`,
      ])
    );
  });

  it("puts the 3E file on top, and takes its week when the URL has none", async () => {
    const plan: WeekPlan = readWeekPlanTables(tables(), "Uge 48.MDB");
    plan.orders[0].orderNo = packed;
    const res = await handleWeekPlan(post(plan, null), as(admin));
    expect(res.status).toBe(200);
    const kontor = await readSheet(Buffer.from(await res.arrayBuffer()), "Kontor");
    expect(kontor.find((r) => r[1] === packed)![3]).toBe(21528);
    expect(kontor.some((r) => r[1] === 58999)).toBe(true);
    expect(kontor.some((r) => r[1] === 58790)).toBe(true);
  });

  it("counts the positions only the BS list has, and an order with a BS list alone", async () => {
    const list = productionList(58931);
    const [door, windows, rail] = list.positions;
    const drawings = (orderNo: number) => ({ header: { orderNumber: orderNo }, positions: [] });
    const rows: { file_name: string; order_no: number; prefix: string; print_date: string | null; parsed: unknown }[] = [
      // 58931: the list has the door and the rail, the BS list the two windows (and the door again, with another count).
      { file_name: "58931_20261120.pdf", order_no: 58931, prefix: "", print_date: "2026-11-20", parsed: { ...list, positions: [door, rail] } },
      {
        file_name: "58931_20261120BS.pdf",
        order_no: 58931,
        prefix: "BS",
        print_date: null,
        parsed: { ...list, positions: [windows, { ...door, quantity: 9 }] },
      },
      // An older BS list and the drawings do not count.
      {
        file_name: "B S 58931_20261112.pdf",
        order_no: 58931,
        prefix: "BS",
        print_date: null,
        parsed: { ...list, positions: [{ ...windows, quantity: 7 }] },
      },
      { file_name: "58931_20261120BS tegninger.pdf", order_no: 58931, prefix: "BS tegninger", print_date: null, parsed: drawings(58931) },
      // 8931, four digits: a BS list and its drawings, no list.
      {
        file_name: "B S 8931_20261112.pdf",
        order_no: 8931,
        prefix: "BS",
        print_date: null,
        parsed: { ...productionList(8931), positions: [windows] },
      },
      { file_name: "B S tegninger 8931_20261112.pdf", order_no: 8931, prefix: "BS tegninger", print_date: null, parsed: drawings(8931) },
    ];
    await db.withService((tx) =>
      tx.query(
        `insert into raw.order_documents (file_name, order_no, prefix, print_date, synced_at, parsed)
         select file_name, order_no, prefix, print_date, timestamptz '2026-11-20 08:00:00+01', parsed
           from jsonb_to_recordset($1::jsonb)
                as d(file_name text, order_no integer, prefix text, print_date date, parsed jsonb)`,
        [JSON.stringify(rows)]
      )
    );
    const plan = await db.withUser(viewer, (tx) => portalWeekPlan(tx, 2026, 48));
    const both = plan.orders.find((o) => o.orderNo === 58931)!;
    // The list's door and rail, and the two windows of the BS list. The door is counted once, with the
    // list's count. Every position the BS list has is bue/skrå (the door is on it too).
    expect(both.elements).toBe(4);
    expect(both.types).toEqual(
      expect.arrayContaining([
        { type: "TS", base: "TS", count: 2, bs: true },
        { type: "DB SD", base: "ID", count: 1, bs: true },
      ])
    );
    const alone = plan.orders.find((o) => o.orderNo === 8931)!;
    expect(alone).toMatchObject({ elements: 2, customer: "Kongerslev Trælast Aps" });
    expect(alone.types).toEqual([{ type: "TS", base: "TS", count: 2, bs: true }]);
    // An ordinary order carries no mark.
    const ordinary = plan.orders.filter((o) => o.orderNo !== 58931 && o.orderNo !== 8931);
    expect(ordinary.length).toBeGreaterThan(0);
    expect(ordinary.every((o) => o.types.every((t) => !t.bs))).toBe(true);
  });

  it("refuses: 401 signed out, 429 over the limit, 400 for no plan or no week, 413 too big", async () => {
    const plan = readWeekPlanTables(tables(), null);
    expect((await handleWeekPlan(get(), as(null))).status).toBe(401);
    expect((await handleWeekPlan(get(), as(admin, false))).status).toBe(429);
    expect((await handleWeekPlan(get("2026-60"), as(admin))).status).toBe(400);
    expect((await handleWeekPlan(post("not json"), as(admin))).status).toBe(400);
    expect((await handleWeekPlan(post({ ...plan, orders: [{ orderNo: "x" }] }), as(admin))).status).toBe(400);
    expect((await handleWeekPlan(post({ ...plan, year: null, week: null }, null), as(admin))).status).toBe(400);
    // A 3E file of another week than the one asked for.
    const otherWeek = await handleWeekPlan(post(plan, "2026-47"), as(admin));
    expect(otherWeek.status).toBe(400);
    expect(await otherWeek.text()).toContain("uge 48 2026, ikke uge 47 2026");
    expect((await handleWeekPlan(post("x".repeat(2_000_001)), as(admin))).status).toBe(413);
  });
});
