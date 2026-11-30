import { describe, expect, it } from "vitest";
import { encodeValues } from "./code128";
import { cardSheets, SESSION_CARDS, sheetLayout } from "./command-cards";

const station = (stationNo: number, name: string, sortOrder: number, active = true) => ({ stationNo, name, sortOrder, active });

describe("command cards", () => {
  it("are START, PAUSE and HOLD in green, amber and red, each a VS- payload Code 128 can carry", () => {
    expect(SESSION_CARDS.map((c) => [c.word, c.payload, c.tone])).toEqual([
      ["START", "VS-START", "green"],
      ["PAUSE", "VS-PAUSE", "amber"],
      ["HOLD", "VS-HOLD", "red"],
    ]);
    for (const card of SESSION_CARDS) {
      expect(card.payload).toMatch(/^VS-[A-Z]{1,12}$/);
      expect(() => encodeValues(card.payload)).not.toThrow();
    }
  });

  it("prints one set, or one sheet per active station in floor order", () => {
    expect(sheetLayout(undefined)).toBe("saet");
    expect(sheetLayout("andet")).toBe("saet");
    expect(sheetLayout("station")).toBe("station");

    const stations = [station(3, "Station 30", 30), station(1, "Station 10", 10), station(2, "Station 20", 20, false)];
    expect(cardSheets("saet", stations)).toEqual([{ station: null, cards: SESSION_CARDS }]);
    expect(cardSheets("station", stations).map((s) => s.station)).toEqual(["Station 10", "Station 30"]);
    expect(cardSheets("station", [])).toEqual([]);
  });
});
