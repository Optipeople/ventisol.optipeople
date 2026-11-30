import { describe, expect, it } from "vitest";
import { checkValue, code128Bars, encodeModules, encodeValues, PATTERNS, QUIET_ZONE, START_B, START_C, STOP } from "./code128";

const bits = (value: number) =>
  [...PATTERNS[value]].map((w, k) => (k % 2 === 0 ? "1" : "0").repeat(Number(w))).join("");

describe("Code 128 symbol table", () => {
  it("has 107 distinct symbols, 11 modules each (the stop 13), bars an even number of modules", () => {
    expect(PATTERNS).toHaveLength(107);
    expect(new Set(PATTERNS).size).toBe(107);
    PATTERNS.forEach((p, v) => {
      const widths = [...p].map(Number);
      expect(widths.reduce((a, b) => a + b, 0), `value ${v}`).toBe(v === STOP ? 13 : 11);
      expect(widths.filter((_, k) => k % 2 === 0).reduce((a, b) => a + b, 0) % 2, `value ${v}`).toBe(0);
      expect(Math.max(...widths), `value ${v}`).toBeLessThanOrEqual(4);
    });
  });

  it("matches the published module patterns", () => {
    expect(bits(0)).toBe("11011001100"); // space (B), 00 (C)
    expect(bits(33)).toBe("10100011000"); // "A"
    expect(bits(103)).toBe("11010000100"); // Start A
    expect(bits(104)).toBe("11010010000"); // Start B
    expect(bits(105)).toBe("11010011100"); // Start C
    expect(bits(106)).toBe("1100011101011"); // Stop
  });
});

describe("encodeValues", () => {
  it("encodes the command cards in code set B with the right check symbol", () => {
    // V=54 S=51 -=13 S=51 T=52 A=33 R=50 T=52: (104 + 54 + 2*51 + 3*13 + 4*51 + 5*52 + 6*33 + 7*50 + 8*52) % 103 = 79
    expect(encodeValues("VS-START")).toEqual([START_B, 54, 51, 13, 51, 52, 33, 50, 52, 79, STOP]);
    expect(checkValue("VS-PAUSE")).toBe(82);
    expect(checkValue("VS-HOLD")).toBe(77);
  });

  it("uses code set C for digits", () => {
    // (105 + 12 + 2*34 + 3*56) % 103 = 44
    expect(encodeValues("123456")).toEqual([START_C, 12, 34, 56, 44, STOP]);
    // Too short a run stays in B.
    expect(encodeValues("VS-12")).toEqual([START_B, 54, 51, 13, 17, 18, expect.any(Number), STOP]);
    // A pallet label: text, then the ten digits in C.
    const pallet = encodeValues("VS-PL-2611251007");
    expect(pallet.slice(0, 7)).toEqual([START_B, 54, 51, 13, 48, 44, 13]);
    expect(pallet.slice(7, 13)).toEqual([99, 26, 11, 25, 10, 7]);
    // An odd run at the start: pairs in C, the last digit back in B.
    expect(encodeValues("12345").slice(0, 5)).toEqual([START_C, 12, 34, 100, 21]);
  });

  it("refuses what Code 128 B cannot carry", () => {
    expect(() => encodeValues("")).toThrow();
    expect(() => encodeValues("Æ")).toThrow();
  });
});

describe("drawing", () => {
  it("starts with Start B and ends with the stop, framed by the quiet zones", () => {
    const modules = encodeModules("VS-START");
    expect(modules.startsWith("11010010000")).toBe(true);
    expect(modules.endsWith("1100011101011")).toBe(true);
    expect(modules).toHaveLength(11 * 10 + 13);

    const { bars, width } = code128Bars("VS-START");
    expect(width).toBe(modules.length + 2 * QUIET_ZONE);
    expect(bars[0]).toEqual({ x: QUIET_ZONE, width: 2 });
    const drawn = bars.reduce((n, b) => n + b.width, 0);
    expect(drawn).toBe([...modules].filter((m) => m === "1").length);
  });
});
