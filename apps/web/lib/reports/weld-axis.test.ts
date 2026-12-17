import { describe, expect, it } from "vitest";
import { axisHeight, weldAxis } from "./weld-axis";

describe("weldAxis", () => {
  it("is 1.5 × a full week's max capacity on a round step, whatever the data", () => {
    expect(weldAxis(120, 90)).toEqual({ max: 900, ticks: [0, 150, 300, 450, 600, 750, 900] });
    expect(weldAxis(100, 90)).toEqual({ max: 750, ticks: [0, 150, 300, 450, 600, 750] });
    expect(weldAxis(125, 90).max).toBe(1000);
    expect(weldAxis(125, 90).ticks).toEqual([0, 200, 400, 600, 800, 1000]);
  });

  it("falls back to the planned rate, then to 0 to 900", () => {
    expect(weldAxis(null, 90).max).toBe(750);
    expect(weldAxis(null, null)).toEqual({ max: 900, ticks: [0, 150, 300, 450, 600, 750, 900] });
    expect(weldAxis(0, null).max).toBe(900);
  });
});

describe("axisHeight", () => {
  const axis = weldAxis(120, 90);

  it("gives the same value the same height, and cuts what is above the axis", () => {
    expect(axisHeight(450, axis)).toEqual({ percent: 50, cut: false });
    expect(axisHeight(900, axis)).toEqual({ percent: 100, cut: false });
    expect(axisHeight(1200, axis)).toEqual({ percent: 100, cut: true });
    expect(axisHeight(0, axis)).toEqual({ percent: 0, cut: false });
  });
});
