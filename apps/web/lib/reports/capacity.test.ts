import { describe, expect, it } from "vitest";
import { capacityLevel, producedHint } from "./capacity";

describe("capacityLevel", () => {
  const lines = { maxWelds: 600, plannedWelds: 450 };

  it("warns over the planned line and is over capacity over the max", () => {
    expect(capacityLevel(450, lines)).toBe("ok");
    expect(capacityLevel(451, lines)).toBe("over_planned");
    expect(capacityLevel(600, lines)).toBe("over_planned");
    expect(capacityLevel(601, lines)).toBe("over_max");
    expect(capacityLevel(null, lines)).toBe("ok");
  });

  it("never passes a line that is not set", () => {
    expect(capacityLevel(9999, { maxWelds: null, plannedWelds: null })).toBe("ok");
    expect(capacityLevel(500, { maxWelds: null, plannedWelds: 450 })).toBe("over_planned");
    expect(capacityLevel(500, { maxWelds: 600, plannedWelds: null })).toBe("ok");
  });

  it("is over capacity above the max also when planned is stored above it", () => {
    const inverted = { maxWelds: 450, plannedWelds: 600 };
    expect(capacityLevel(450, inverted)).toBe("ok");
    expect(capacityLevel(500, inverted)).toBe("over_max");
    expect(capacityLevel(700, inverted)).toBe("over_max");
  });

  it("puts any load over a week without working days", () => {
    const closed = { maxWelds: 0, plannedWelds: 0 };
    expect(capacityLevel(0, closed)).toBe("ok");
    expect(capacityLevel(1, closed)).toBe("over_max");
  });
});

describe("producedHint", () => {
  it("marks the week the KMW data starts in and the week still running", () => {
    const current = "2026-12-14";
    expect(producedHint({ weekStart: "2026-11-30", partial: true }, current, "2026-12-01")).toBe("data fra 1. dec.");
    expect(producedHint({ weekStart: "2026-12-07", partial: false }, current, "2026-12-01")).toBeUndefined();
    expect(producedHint({ weekStart: "2026-12-14", partial: false }, current, "2026-12-01")).toBe("indtil nu");
    expect(producedHint({ weekStart: "2026-12-14", partial: true }, current, "2026-12-15")).toBe(
      "data fra 15. dec., indtil nu"
    );
    expect(producedHint({ weekStart: "2026-11-30", partial: true }, current, null)).toBe("ikke hele ugen");
  });
});
