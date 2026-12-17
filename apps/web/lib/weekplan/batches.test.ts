// The batch proposal (batches.ts): Bente's batch rules one by one, the order
// of the week, the days, and the lines the production lists and the 3E file
// give it.

import { readSheet } from "read-excel-file/node";
import { describe, expect, it } from "vitest";
import { DEFAULT_ELEMENT_TYPE_RULES } from "@/lib/orderdoc/element-types";
import {
  BATCH_RULES,
  batchAssumptions,
  bigCustomer,
  colourClass,
  dayLabel,
  lineGroup,
  orderLines,
  proposeBatches,
  sequence,
  systemGroup,
  type BatchCategory,
  type ProposedBatch,
} from "./batches";
import { readWeekPlanTables } from "./mdb";
import { DEFAULT_BATCH_RULES_CONFIG, toBatchRules } from "./rules-config";
import { orderFromDocument } from "./portal";
import { tables } from "./test-support";
import type { PlanLine, WeekPlanOrder } from "./types";
import { weekPlanWorkbook } from "./workbook";

type LineSpec = Partial<PlanLine> & { units: number };

/** An order with `lines`; a door or window is two welds unless said. */
function order(orderNo: number, customer: string, lines: LineSpec[]): WeekPlanOrder {
  const full = lines.map((l) => ({
    system: "SOFTLINE",
    colour: "Hvid",
    door: false,
    welds: l.units * 2,
    ...l,
  }));
  return {
    orderNo,
    customer,
    responsible: "fbv",
    amount: null,
    remark: null,
    foilApproved: false,
    foil: null,
    htm: null,
    freeFields: {},
    hours: null,
    batches: [],
    freight: null,
    types: [],
    elements: full.reduce((n, l) => n + l.units, 0),
    welds: full.reduce((n, l) => n + l.welds, 0),
    week: 2648,
    unknown: [],
    looseParts: 0,
    lines: full,
  };
}

const doors = (units: number, extra: Partial<PlanLine> = {}): LineSpec => ({ units, door: true, ...extra });
const windows = (units: number, extra: Partial<PlanLine> = {}): LineSpec => ({ units, door: false, ...extra });

/** The batch holding `orderNo`, and that there is only one. */
function batchesOf(batches: ProposedBatch[], orderNo: number): ProposedBatch[] {
  return batches.filter((b) => b.orders.some((o) => o.orderNo === orderNo));
}

const together = (batches: ProposedBatch[], a: number, b: number) =>
  batchesOf(batches, a).some((x) => x.orders.some((o) => o.orderNo === b));

describe("reading system, colour and customer", () => {
  it("groups the systems", () => {
    expect(systemGroup("DANLINE")).toBe("danline");
    expect(systemGroup("70 mm DANLINE")).toBe("danline");
    expect(systemGroup("70 mm SV & SJV")).toBe("sv");
    expect(systemGroup("70 mm SV & SJ")).toBe("sv");
    expect(systemGroup("70 mm SV")).toBe("sv");
    expect(systemGroup("Staldvindue")).toBe("sv");
    expect(systemGroup("SOFTLINE")).toBe("softline-industri");
    expect(systemGroup("70 mm softline")).toBe("softline-industri");
    expect(systemGroup("70 mm Industri")).toBe("softline-industri");
    expect(systemGroup("Profil 82 AD")).toBe("andet");
    expect(systemGroup(null)).toBe("andet");
  });

  it("tells white, grey and foil on one or both sides apart", () => {
    expect(colourClass("Hvid").kind).toBe("hvid");
    expect(colourClass("Grå").kind).toBe("grå");
    expect(colourClass("Lightgrau/hvid")).toMatchObject({ kind: "folie1", base: "lightgrau" });
    expect(colourClass("Sort fin struktur/hvid")).toMatchObject({ kind: "folie1", base: "sort fin struktur" });
    expect(colourClass("Sort fin struktur")).toMatchObject({ kind: "folie2", base: "sort fin struktur" });
    expect(colourClass("Sort fin struktur/Sort fin struktur")).toMatchObject({ kind: "folie2", base: "sort fin struktur" });
    // 3E's short form.
    expect(colourClass("FAnthrazitgrå/h")).toMatchObject({ kind: "folie1", base: "anthrazitgrå" });
    expect(colourClass(null).kind).toBe("ukendt");
  });

  it("knows the big customers by name", () => {
    expect(bigCustomer("Link Betong AS")).toBe("Link Betong");
    expect(bigCustomer("Bygma Balslev")).toBe("Bygma Balslev");
    expect(bigCustomer("Bygma Baslev")).toBe("Bygma Balslev");
    expect(bigCustomer("JS Service ApS")).toBe("JS Service");
    expect(bigCustomer("Bygma Vejle A/S")).toBeNull();
    expect(bigCustomer("Jens Andersen")).toBeNull();
  });
});

describe("batch rules", () => {
  it("1: Danline and SV & SJV get batches of their own", () => {
    const { batches } = proposeBatches([
      order(1, "A", [windows(3, { system: "DANLINE" })]),
      order(2, "B", [windows(3, { system: "70 mm SV & SJV" })]),
      order(3, "C", [windows(3, { system: "SOFTLINE" })]),
      order(4, "D", [windows(2, { system: "DANLINE" })]),
    ]);
    expect(together(batches, 1, 2)).toBe(false);
    expect(together(batches, 1, 3)).toBe(false);
    expect(together(batches, 2, 3)).toBe(false);
    // Danline with Danline is fine.
    expect(together(batches, 1, 4)).toBe(true);
    for (const b of batches) expect(new Set(b.orders.map((o) => o.orderNo)).size).toBeGreaterThan(0);
    expect(batchesOf(batches, 1)[0].reasons).toContain("DANLINE for sig selv (regel 1)");
  });

  it("2: Softline and 70 mm Industri may share a batch", () => {
    const { batches } = proposeBatches([
      order(1, "A", [windows(4, { system: "SOFTLINE" })]),
      order(2, "B", [windows(4, { system: "70 mm Industri" })]),
    ]);
    expect(batches).toHaveLength(1);
    expect(batches[0].system).toBe("Softline + 70 mm Industri");
    expect(batches[0].reasons).toContain("Softline og 70 mm Industri blandet (regel 2)");
  });

  it("3: foil on one side and on both share a batch only below 3 foil units, and only in one colour", () => {
    const small = proposeBatches([
      order(1, "A", [windows(1, { colour: "Sort fin struktur/hvid" })]),
      order(2, "B", [windows(1, { colour: "Sort fin struktur" })]),
    ]).batches;
    expect(small).toHaveLength(1);
    expect(small[0].foil).toBe("1 og 2 sider");

    const three = proposeBatches([
      order(1, "A", [windows(2, { colour: "Sort fin struktur/hvid" })]),
      order(2, "B", [windows(1, { colour: "Sort fin struktur" })]),
    ]).batches;
    expect(together(three, 1, 2)).toBe(false);

    const otherColour = proposeBatches([
      order(1, "A", [windows(1, { colour: "Sort fin struktur/hvid" })]),
      order(2, "B", [windows(1, { colour: "Lightgrau" })]),
    ]).batches;
    expect(together(otherColour, 1, 2)).toBe(false);

    // The same foil is one group, whatever the count.
    const same = proposeBatches([
      order(1, "A", [windows(4, { colour: "Lightgrau/hvid" })]),
      order(2, "B", [windows(4, { colour: "Lightgrau/hvid" })]),
    ]).batches;
    expect(together(same, 1, 2)).toBe(true);

    // Foil never with white.
    const white = proposeBatches([
      order(1, "A", [windows(1, { colour: "Lightgrau/hvid" })]),
      order(2, "B", [windows(1, { colour: "Hvid" })]),
    ]).batches;
    expect(together(white, 1, 2)).toBe(false);

    // Within one order too: 4 on one side and 1 on both are 5 foil units.
    const oneOrder = proposeBatches([order(1, "A", [windows(4, { colour: "Lightgrau/hvid" }), windows(1, { colour: "Lightgrau" })])]).batches;
    expect(oneOrder).toHaveLength(2);
  });

  it("4: at most 12 units a batch, but an order of 14 doors stays one batch", () => {
    const { batches } = proposeBatches([
      order(1, "A", [doors(7)]),
      order(2, "B", [doors(7)]),
      order(3, "C", [doors(14)]),
    ]);
    for (const b of batches) if (b.orders.length > 1) expect(b.units).toBeLessThanOrEqual(BATCH_RULES.maxUnits);
    expect(together(batches, 1, 2)).toBe(false);
    const big = batchesOf(batches, 3);
    expect(big).toHaveLength(1);
    expect(big[0].units).toBe(14);
    expect(big[0].orders).toHaveLength(1);
  });

  it("5: an order stays together over 12, except Danline and SV & SJV", () => {
    const { batches } = proposeBatches([
      order(1, "A", [doors(8), windows(7, { system: "70 mm Industri" })]),
      order(2, "B", [windows(20, { system: "DANLINE" })]),
      order(3, "C", [windows(25, { system: "70 mm SV & SJV" })]),
    ]);
    const kept = batchesOf(batches, 1);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ units: 15, doors: 8, windows: 7 });
    expect(batchesOf(batches, 2).map((b) => b.units)).toEqual([10, 10]);
    expect(batchesOf(batches, 3).map((b) => b.units).sort()).toEqual([8, 8, 9]);
    expect(batchesOf(batches, 2)[0].reasons.join(" ")).toContain("delt i 2 batches");
  });

  it("6: doors with doors and windows with windows when the quantities allow", () => {
    const { batches } = proposeBatches([
      order(1, "A", [doors(6)]),
      order(2, "B", [windows(6)]),
      order(3, "C", [doors(6)]),
      order(4, "D", [windows(6)]),
    ]);
    expect(batches).toHaveLength(2);
    for (const b of batches) expect(b.doors === 0 || b.windows === 0).toBe(true);
    expect(batches.map((b) => b.category).sort()).toEqual(["Døre", "Vinduer"]);

    // Too few for pure batches: mixed.
    const few = proposeBatches([order(1, "A", [doors(2)]), order(2, "B", [windows(2)])]).batches;
    expect(few).toHaveLength(1);
    expect(few[0].reasons).toContain("Døre og vinduer blandet: for få til rene batches (regel 6)");
  });

  it("7: grey and white only together within one order, below 4 of the smaller colour", () => {
    const small = proposeBatches([order(1, "A", [windows(10), windows(2, { colour: "Grå" })])]).batches;
    expect(small).toHaveLength(1);
    expect(small[0].colour).toBe("Hvid + Grå (samme ordre)");

    const large = proposeBatches([order(1, "A", [windows(6), windows(5, { colour: "Grå" })])]).batches;
    expect(large).toHaveLength(2);

    const twoOrders = proposeBatches([order(1, "A", [windows(2)]), order(2, "B", [windows(2, { colour: "Grå" })])]).batches;
    expect(together(twoOrders, 1, 2)).toBe(false);

    // The mixed order takes no other order's units.
    const mixedAndOther = proposeBatches([
      order(1, "A", [windows(3), windows(1, { colour: "Grå" })]),
      order(2, "B", [windows(3)]),
    ]).batches;
    expect(together(mixedAndOther, 1, 2)).toBe(false);
  });

  it("8: the big customers are batched together", () => {
    const { batches } = proposeBatches([
      order(1, "Jens Andersen", [windows(4)]),
      order(2, "Link Betong AS", [windows(4)]),
      order(3, "Stark Ribe", [windows(4)]),
      order(4, "Bygma Balslev", [windows(4)]),
      order(5, "JS Service", [windows(4)]),
      order(6, "Davidsen", [windows(4)]),
    ]);
    const big = batchesOf(batches, 2)[0];
    expect(big.orders.map((o) => o.orderNo).sort()).toEqual([2, 4, 5]);
    expect(big.big).toBe(true);
    expect(big.reasons).toContain("Storkunder samlet (regel 8)");
    // And come first in the week.
    expect(batches[0]).toBe(big);
  });

  it("9: a customer's orders go in one batch where the mix allows", () => {
    const { batches } = proposeBatches([
      order(1, "Stark Ribe", [windows(5)]),
      order(2, "Davidsen", [windows(5)]),
      order(3, "Stark Ribe", [windows(5)]),
    ]);
    expect(together(batches, 1, 3)).toBe(true);
    expect(batchesOf(batches, 1)[0].reasons).toContain("Kundens ordrer samlet (regel 9)");
  });

  it("guesses the lines from the element types for an order without them", () => {
    const o = {
      ...order(1, "A", []),
      lines: undefined,
      types: [
        { type: "TS" as const, base: "TS" as const, count: 3 },
        { type: "SD" as const, base: "ID" as const, count: 2 },
      ],
    };
    const { lines, fromTypes } = orderLines(o);
    expect(fromTypes).toBe(true);
    expect(lines).toEqual([
      { system: "DANLINE", group: "danline", colour: null, door: false, units: 3, welds: 6 },
      { system: null, colour: null, door: true, units: 2, welds: 4 },
    ]);
    const proposal = proposeBatches([o]);
    expect(proposal.batches).toHaveLength(2);
    expect(proposal.notes.join(" ")).toContain("Uden system og farve pr. position");
  });

  it("keeps the guessed system group when the planner edits the system lists", () => {
    const o = {
      ...order(1, "A", []),
      lines: undefined,
      types: [
        { type: "TS" as const, base: "TS" as const, count: 3 },
        { type: "FK S" as const, base: "FK" as const, count: 2 },
      ],
    };
    const edited = toBatchRules({
      ...DEFAULT_BATCH_RULES_CONFIG,
      systems: { danline: ["^DL$"], sv: ["^Stald$"], softlineIndustri: ["SOFTLINE"] },
    });
    expect(orderLines(o).lines.map((l) => lineGroup(l, edited))).toEqual(["danline", "sv"]);
    const groups = proposeBatches([o], edited).batches.map((b) => b.systemGroup).sort();
    expect(groups).toEqual(["danline", "sv"]);
  });
});

describe("the week", () => {
  const cats = (xs: { category: BatchCategory }[]) => xs.map((x) => x.category);

  it("alternates doors, Danline, windows and SV & SJV, big customers first", () => {
    const b = (category: BatchCategory, big = false) => ({ category, big });
    const out = sequence([b("Døre"), b("Døre"), b("Vinduer"), b("SV & SJV", true), b("SV & SJV", true), b("Danline")]);
    expect(out[0]).toMatchObject({ category: "SV & SJV", big: true });
    // Never the same twice running while another category is left.
    for (let i = 1; i < out.length; i++) expect(out[i].category).not.toBe(out[i - 1].category);
    expect(cats(out)).toEqual(["SV & SJV", "Døre", "SV & SJV", "Døre", "Danline", "Vinduer"]);
    expect(cats(sequence([b("Danline"), b("Vinduer"), b("Døre"), b("SV & SJV")]))).toEqual(["Døre", "Danline", "Vinduer", "SV & SJV"]);
  });

  it("fills Monday to Friday by doors and welds a day, and says what does not fit", () => {
    // 10 door orders of 6 doors (12 welds each) and 10 window orders of 12 (24 welds each).
    const orders = [
      ...Array.from({ length: 10 }, (_, i) => order(100 + i, `Dør ${i}`, [doors(6)])),
      ...Array.from({ length: 10 }, (_, i) => order(200 + i, `Vindue ${i}`, [windows(12)])),
    ];
    const p = proposeBatches(orders);
    expect(p.days).toHaveLength(5);
    for (const d of p.days) {
      expect(d.doors).toBeLessThanOrEqual(BATCH_RULES.doorsPerDay);
      expect(d.welds).toBeLessThanOrEqual(BATCH_RULES.weldsPerDay);
      d.batches.forEach((b, i) => expect(b.sequence).toBe(i + 1));
    }
    expect(p.batches.map((b) => b.no)).toEqual(p.batches.map((_, i) => i + 1));
    expect(p.batches.filter((b) => b.day !== null).length + p.overflow.length).toBe(p.batches.length);

    const tooMuch = proposeBatches(Array.from({ length: 30 }, (_, i) => order(300 + i, `K${i}`, [windows(12)])));
    expect(tooMuch.overflow.length).toBeGreaterThan(0);
    expect(tooMuch.overflow.every((b) => b.day === null)).toBe(true);
    expect(tooMuch.notes.join(" ")).toContain("passer ikke i ugen");
  });

  it("puts a batch over the day's limits on a day of its own", () => {
    const p = proposeBatches([order(1, "A", [doors(20)]), order(2, "B", [doors(4)])]);
    expect(p.days[0].batches).toHaveLength(1);
    expect(p.days[0].doors).toBe(20);
    expect(p.notes.join(" ")).toContain("Mandag har 20 døre");
  });

  it("names the days", () => {
    expect(dayLabel(0, "2026-11-23")).toBe("Mandag 23/11 · uge 48");
    expect(dayLabel(6, "2026-11-23")).toBe("Søndag 29/11 · uge 48");
    // Week 53 of 2026 runs into 2027; week 1 of 2026 began in 2025.
    expect(dayLabel(4, "2026-12-28")).toBe("Fredag 01/01 · uge 53");
    expect(dayLabel(0, "2025-12-29")).toBe("Mandag 29/12 · uge 1");
    expect(dayLabel(2, null)).toBe("Onsdag");
    expect(dayLabel(null, "2026-11-23")).toBe("Ikke plads i ugen");
    // No en or em dashes in any text (docs/portal-architecture.md).
    expect(batchAssumptions().join("\n")).not.toMatch(new RegExp("[\\u2013\\u2014]"));
  });

  it("proposes nothing for an empty week", () => {
    const p = proposeBatches([]);
    expect(p.batches).toEqual([]);
    expect(p.days.every((d) => d.batches.length === 0)).toBe(true);
  });
});

describe("on many random weeks", () => {
  // A small deterministic generator, so a failure can be replayed.
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }
  const SYSTEMS = ["SOFTLINE", "70 mm Industri", "DANLINE", "70 mm SV & SJV", "Profil 82 AD", null];
  const COLOURS = ["Hvid", "Grå", "Lightgrau/hvid", "Lightgrau", "Sort fin struktur/hvid", "Sort fin struktur", null];
  const CUSTOMERS = ["Link Betong AS", "JS Service", "Bygma Balslev", "Stark Ribe", "Davidsen", "Jens Andersen"];

  function week(seed: number): WeekPlanOrder[] {
    const r = rng(seed);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
    return Array.from({ length: Math.floor(r() * 30) }, (_, i) => {
      const lines = Array.from({ length: Math.floor(r() * 4) }, () => ({
        system: pick(SYSTEMS),
        colour: pick(COLOURS),
        door: r() < 0.4,
        units: r() < 0.1 ? 13 + Math.floor(r() * 30) : Math.floor(r() * 9),
      }));
      return order(1000 + i, pick(CUSTOMERS), lines);
    });
  }

  it("places every unit exactly once and keeps the rules", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const orders = week(seed);
      const p = proposeBatches(orders);
      // Every unit once: per order, doors and windows in equal out.
      for (const o of orders) {
        const inDoors = sum(o.lines!.filter((l) => l.door && l.units > 0), (l) => l.units);
        const inWindows = sum(o.lines!.filter((l) => !l.door && l.units > 0), (l) => l.units);
        const outs = p.batches.flatMap((b) => b.orders.filter((x) => x.orderNo === o.orderNo));
        expect([sum(outs, (x) => x.doors), sum(outs, (x) => x.windows)], `seed ${seed} order ${o.orderNo}`).toEqual([inDoors, inWindows]);
      }
      // Batches, days and overflow agree.
      expect(sum(p.days, (d) => d.batches.length) + p.overflow.length).toBe(p.batches.length);
      for (const d of p.days) expect(d.doors).toBe(sum(d.batches, (b) => b.doors));
      for (const b of p.batches) {
        expect(b.units).toBe(b.doors + b.windows);
        // Rule 4: more than one order only within maxUnits.
        if (b.orders.length > 1) expect(b.units, `seed ${seed} batch ${b.no}`).toBeLessThanOrEqual(BATCH_RULES.maxUnits);
        // Rule 5: Danline and SV & SJV never over maxUnits.
        if (b.systemGroup === "danline" || b.systemGroup === "sv") expect(b.units).toBeLessThanOrEqual(BATCH_RULES.maxUnits);
        // Rule 7: grey with white only within one order.
        if (b.colour.includes("Hvid + Grå")) expect(b.orders).toHaveLength(1);
        // Rule 3: one side and both sides below foilMixBelow.
        if (b.foil === "1 og 2 sider") expect(b.units).toBeLessThan(BATCH_RULES.foilMixBelow);
      }
    }
  });
});

const sum = <T,>(xs: readonly T[], f: (x: T) => number) => xs.reduce((n, x) => n + f(x), 0);

describe("the lines from the sources", () => {
  it("reads system, colour, doors and welds from a production list", () => {
    const o = orderFromDocument(
      {
        order_no: 58999,
        header: { customer: ["Link Betong AS"] },
        positions: [
          {
            number: 1,
            quantity: 2,
            system: "70 mm Industri",
            frameColour: "Hvid",
            sashColour: "Hvid",
            fields: [
              { opening: "Industridør stående", frameSize: "800,0 * 2000,0" },
              { opening: "Industridør H.U. falle m/galv.trin", frameSize: "800,0 * 2000,0" },
            ],
          },
          { number: 2, quantity: 3, system: "DANLINE", frameColour: "Lightgrau/hvid", sashColour: "Lightgrau/hvid", fields: [{ opening: "Topstyret ud", frameSize: "500,0 * 500,0" }] },
          { number: 3, quantity: 1, system: "DANLINE", frameColour: "Lightgrau/hvid", fields: [{ opening: "Topstyret ud", frameSize: "500,0 * 500,0" }] },
        ],
      },
      null,
      DEFAULT_ELEMENT_TYPE_RULES,
      2648
    );
    expect(o.lines).toEqual([
      { system: "70 mm Industri", colour: "Hvid", door: true, units: 2, welds: 6 },
      { system: "DANLINE", colour: "Lightgrau/hvid", door: false, units: 4, welds: 8 },
    ]);
  });

  it("reads them from the 3E file", () => {
    const plan = readWeekPlanTables(tables(), "Uge 48.MDB");
    expect(plan.orders[0].lines).toEqual([
      { system: "70 mm DANLINE", colour: "FAnthrazitgrå/h", door: false, units: 4, welds: 8 },
      { system: "70 mm softline", colour: "Hvid", door: true, units: 1, welds: 2 },
    ]);
  });

  it("counts a list position as a door the way the type columns do: by its leading opening", () => {
    const o = orderFromDocument(
      {
        order_no: 58998,
        header: { customer: ["A"] },
        positions: [
          // A turn and tilt window coupled with a terrace door: typed DB DK, a window.
          {
            number: 1,
            quantity: 1,
            system: "SOFTLINE",
            frameColour: "Hvid",
            fields: [
              { opening: "Drej Kip højre", frameSize: "500,0 * 1200,0" },
              { opening: "Terrassedør H.U.", frameSize: "900,0 * 2100,0" },
            ],
          },
          { number: 2, quantity: 2, system: "SOFTLINE", frameColour: "Hvid", fields: [{ opening: "Terrassedør H.U.", frameSize: "900,0 * 2100,0" }] },
        ],
      },
      null,
      DEFAULT_ELEMENT_TYPE_RULES,
      2648
    );
    expect(o.types.map((t) => t.base).sort()).toEqual(["DK", "TD"]);
    expect(o.lines).toEqual([
      { system: "SOFTLINE", colour: "Hvid", door: false, units: 1, welds: 3 },
      { system: "SOFTLINE", colour: "Hvid", door: true, units: 2, welds: 4 },
    ]);
  });

  it("shares a 3E position's welds over its doors and windows without losing or adding one", () => {
    const t = tables();
    t.P_Allgemein.push({ ID_A_Kopf: "K1", Position: 4, Positionstext: "TD HU / TS\r\nTD HU 105T alu" });
    t.P_Technik.push({ ID_A_Kopf: "K1", Position: 4, Stueck: 1, SerieNr: 0, PosZeit: 0, AnzFlg: 1, FSystem: "70 mm softline", Typnummer: null, P_Art: 0 });
    t.P_Element.push({ ID_A_Kopf: "K1", Position: 4, Ez: 1, Feldnummer: "00~00" }, { ID_A_Kopf: "K1", Position: 4, Ez: 2, Feldnummer: "01~00" });
    const o = readWeekPlanTables(t, "Uge 48.MDB").orders[0];
    // Two frames and one sash: 3 welds, 2 on the door and 1 on the window (not 2 and 2).
    expect(o.lines!.reduce((n, l) => n + l.welds, 0)).toBe(o.welds);
    expect(o.lines!.reduce((n, l) => n + l.units, 0)).toBe(o.elements);
  });

  it("writes the sheet Batchforslag", async () => {
    const plan = readWeekPlanTables(tables(), "Uge 48.MDB");
    const buffer = await weekPlanWorkbook({ plan, status: new Map(), generated: "Dannet" });
    const sheet = await readSheet(buffer, "Batchforslag");
    expect(sheet[0][0]).toBe("Batchforslag, uge 48 2026 (forslag)");
    const head = sheet[2];
    expect(head.slice(0, 5)).toEqual(["Forslag nr.", "Dag", "Rækkefølge", "Kategori", "Ordrer"]);
    // Order 58781: a foiled Danline batch and a white Softline door, order 58790 has no elements.
    const rows = sheet.slice(3, 5);
    expect(rows.map((r) => r[head.indexOf("Kategori")])).toEqual(["Døre", "Danline"]);
    expect(rows.map((r) => r[head.indexOf("Dag")])).toEqual(["Mandag 23/11 · uge 48", "Tirsdag 24/11 · uge 48"]);
    expect(sheet.flat()).toContain("Mandag 23/11 · uge 48");
    expect(sheet.flat()).toContain("Sådan er forslaget lavet");
  });
});
