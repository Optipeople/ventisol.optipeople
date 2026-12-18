import { describe, expect, it } from "vitest";
import { classifyElementType, type ElementTypeRule } from "./element-types";
import { needsElementType, slugifyElementTypeId, suggestElementType, suggestionsForElements, suggestionsForPositions } from "./suggest-element-type";
import type { OrderField } from "./types";

const field = (opening: string | null): OrderField => ({
  number: "1",
  opening,
  frameSize: null,
  frameSizeMm: null,
  glassType: [],
  panes: [],
  seals: [],
});

const pos = (openings: (string | null)[], label = "5") => ({ label, fields: openings.map(field) });

describe("suggestElementType", () => {
  it("names the type after the telling opening and fixes the field count", () => {
    const s = suggestElementType(pos(["Fast karm", "Skydedør", "Fast karm"]));
    expect(s).toMatchObject({
      id: "skydedoer-3-fag",
      name: "Skydedør 3 fag",
      anyOpeningContains: ["Skydedør"],
      minFields: 3,
      maxFields: 3,
    });
    expect(s.basis).toBe("Forslaget er lavet ud fra pos. 5 på produktionslisten: åbning Fast karm, Skydedør, 3 fag.");
  });

  it("keeps fixed openings when there is nothing else", () => {
    const s = suggestElementType(pos(["Fast karm"]));
    expect(s).toMatchObject({ id: "fast-karm", name: "Fast karm", anyOpeningContains: ["Fast karm"], minFields: 1, maxFields: 1 });
  });

  it("lists distinct openings once, compared without case", () => {
    const s = suggestElementType(pos(["Vippe", "vippe ", "Sidehængt"]));
    expect(s.anyOpeningContains).toEqual(["Vippe", "Sidehængt"]);
  });

  it("keeps inner spaces so the rule still matches the opening as printed", () => {
    const element = pos(["Industri  port"]);
    const s = suggestElementType(element);
    expect(s.anyOpeningContains).toEqual(["Industri  port"]);
    expect(classifyElementType(element, [{ type: s.id, anyOpeningContains: s.anyOpeningContains }])).toBe(s.id);
  });

  it("names at most 20 opening texts, as the form allows", () => {
    const s = suggestElementType(pos(Array.from({ length: 25 }, (_, i) => `Åbning ${i}`)));
    expect(s.anyOpeningContains).toHaveLength(20);
  });

  it("falls back on a plain name without openings or fields", () => {
    expect(suggestElementType(pos([null, null]))).toMatchObject({ name: "Element 2 fag", anyOpeningContains: [], minFields: 2 });
    expect(suggestElementType(pos([]))).toMatchObject({
      id: "ny-elementtype",
      name: "Ny elementtype",
      minFields: null,
      maxFields: null,
    });
  });

  it("makes the id unique against existing types", () => {
    expect(suggestElementType(pos(["Port"]), ["port"]).id).toBe("port-2");
    expect(suggestElementType(pos(["Port"]), ["port", "port-2"]).id).toBe("port-3");
  });

  it("gives a rule that classifies the element itself", () => {
    const element = pos(["Fast karm", "Industriport"]);
    const s = suggestElementType(element);
    const rules: ElementTypeRule[] = [
      { type: "doer", anyOpeningContains: ["dør"] },
      { type: s.id, anyOpeningContains: s.anyOpeningContains, minFields: s.minFields ?? undefined, maxFields: s.maxFields ?? undefined },
    ];
    expect(classifyElementType(element, rules)).toBe(s.id);
  });
});

describe("slugifyElementTypeId", () => {
  it("turns Danish letters and spaces into a valid id", () => {
    expect(slugifyElementTypeId("Terrassedør, 2 fag!")).toBe("terrassedoer-2-fag");
    expect(slugifyElementTypeId("Åben gård")).toBe("aaben-gaard");
    expect(slugifyElementTypeId("x".repeat(50))).toHaveLength(40);
  });
});

describe("needsElementType", () => {
  it("is true without a type, for the fallback and for an unnamed type", () => {
    expect(needsElementType(null, null)).toBe(true);
    expect(needsElementType("andet", "Andet")).toBe(true);
    expect(needsElementType("skydedoer", null)).toBe(true);
    expect(needsElementType("doer", "Dør")).toBe(false);
  });
});

describe("suggestionsForElements", () => {
  const positions = [
    { ...pos(["Fast karm", "Port"], "1"), number: 1, subNumber: null },
    { ...pos(["Dreje-kip"], "2"), number: 2, subNumber: null },
  ] as unknown as Parameters<typeof suggestionsForElements>[1];
  const el = (barcode: string, position: number | null, elementTypeId: string | null, elementTypeName: string | null) => ({
    barcode,
    position,
    subPosition: 1,
    elementTypeId,
    elementTypeName,
  });

  it("an element of a coupled position reads the line printed with its sub-position", () => {
    const coupled = [
      { ...pos(["Fast karm", "Port"], "1.1"), number: 1, subNumber: 1 },
      { ...pos(["Dreje-kip"], "1.2"), number: 1, subNumber: 2 },
    ] as unknown as Parameters<typeof suggestionsForElements>[1];
    const map = suggestionsForElements(
      [
        { ...el("a", 1, null, null), subPosition: 1 },
        { ...el("b", 1, null, null), subPosition: 2 },
        // 01.03 is on no line of a position printed with sub-numbers.
        { ...el("c", 1, null, null), subPosition: 3 },
      ],
      coupled,
      ["andet"],
    );
    expect([...map.keys()]).toEqual(["a", "b"]);
    expect(map.get("a")).toEqual(suggestElementType(coupled[0]));
    expect(map.get("b")).toEqual(suggestElementType(coupled[1]));
    expect(map.get("a")).not.toEqual(map.get("b"));
  });

  it("suggests only for elements without a real type and with a position on the list", () => {
    const map = suggestionsForElements(
      [el("a", 1, "andet", "Andet"), el("b", 1, null, null), el("c", 2, "vindue-1-fag", "Vindue 1 fag"), el("d", 9, null, null), el("e", null, null, null)],
      positions,
      ["andet"],
    );
    expect([...map.keys()]).toEqual(["a", "b"]);
    expect(map.get("a")).toBe(map.get("b"));
    expect(map.get("a")?.name).toBe("Port 2 fag");
  });

  it("suggests nothing for a position with neither openings nor fields", () => {
    const bare = [
      { ...pos([], "1"), number: 1, subNumber: null },
      { ...pos([null, null], "2"), number: 2, subNumber: null },
    ] as unknown as Parameters<typeof suggestionsForElements>[1];
    const map = suggestionsForElements([el("a", 1, "andet", "Andet"), el("b", 1, null, null), el("c", 2, null, null)], bare, ["andet"]);
    expect([...map.keys()]).toEqual(["c"]);
    expect(map.get("c")).toMatchObject({ name: "Element 2 fag", anyOpeningContains: [], minFields: 2, maxFields: 2 });
  });
});

describe("suggestionsForPositions", () => {
  type Positions = Parameters<typeof suggestionsForPositions>[0];
  const rules: ElementTypeRule[] = [
    { type: "doer", anyOpeningContains: ["dør"] },
    { type: "vindue-1-fag", noOpeningContains: ["port"], minFields: 1, maxFields: 1 },
  ];

  it("suggests only for the positions no configured rule gives a type", () => {
    const positions = [
      { ...pos(["Facadedør"], "1"), number: 1, subNumber: null },
      { ...pos(["Fast karm", "Port"], "2"), number: 2, subNumber: null },
      { ...pos(["Dreje-kip"], "3"), number: 3, subNumber: null },
      { ...pos([], "4"), number: 4, subNumber: null },
    ] as unknown as Positions;
    const map = suggestionsForPositions(positions, rules, ["doer", "vindue-1-fag"]);
    expect([...map.keys()]).toEqual([positions[1]]);
    expect(map.get(positions[1])).toMatchObject({ id: "port-2-fag", name: "Port 2 fag", minFields: 2, maxFields: 2 });
    expect(map.get(positions[1])?.basis).toContain("pos. 2 på produktionslisten");
  });

  it("still suggests for a position with fields and no usable openings: the field count is a condition", () => {
    const positions = [{ ...pos([null, null], "6"), number: 6, subNumber: null }] as unknown as Positions;
    const map = suggestionsForPositions(positions, rules);
    expect(map.get(positions[0])).toMatchObject({ name: "Element 2 fag", anyOpeningContains: [], minFields: 2, maxFields: 2 });
  });

  it("still suggests for a position with openings and more fields than a rule can name", () => {
    const positions = [{ ...pos(Array.from({ length: 21 }, () => "Port"), "8"), number: 8, subNumber: null }] as unknown as Positions;
    const map = suggestionsForPositions(positions, rules);
    expect(map.get(positions[0])).toMatchObject({ anyOpeningContains: ["Port"], minFields: null, maxFields: null });
  });

  it("gives like positions the same suggestion, with an id not taken", () => {
    const positions = [
      { ...pos(["Port"], "1"), number: 1, subNumber: null },
      { ...pos(["Port"], "2"), number: 2, subNumber: null },
    ] as unknown as Positions;
    const map = suggestionsForPositions(positions, rules, ["port"]);
    expect(map.get(positions[0])?.id).toBe("port-2");
    expect(map.get(positions[1])?.id).toBe("port-2");
  });

  it("suggests nothing for a position without fields: there is nothing to build a rule from", () => {
    const broken = [{ label: "7", number: 7, subNumber: null }, { ...pos([], "8"), number: 8, subNumber: null }] as unknown as Positions;
    expect(suggestionsForPositions(broken, rules).size).toBe(0);
    expect(suggestionsForPositions([], rules).size).toBe(0);
  });
});
