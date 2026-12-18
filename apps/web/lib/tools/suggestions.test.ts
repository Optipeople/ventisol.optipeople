// The chat's suggestions: the order-number questions first, editable before sending.

import { describe, expect, it } from "vitest";
import { editRange, ORDER_PLACEHOLDER, suggestions } from "./suggestions";

describe("suggestions", () => {
  it("puts the three order questions first, about the order in progress", () => {
    const list = suggestions(50006);
    expect(list).toHaveLength(8);
    expect(list[0]).toBe("Hvor er ordrenummer 50006, og hvornår er den klar til afsendelse?");
    expect(list.slice(0, 3).every((q) => q.includes("ordrenummer 50006"))).toBe(true);
    expect(list.slice(3).join(" ")).not.toMatch(/ordrenummer/);
  });

  it("holds the placeholder with no order in progress", () => {
    const list = suggestions(null);
    expect(list).toHaveLength(8);
    expect(list.slice(0, 3).every((q) => q.includes(`ordrenummer ${ORDER_PLACEHOLDER}`))).toBe(true);
    expect(list.join(" ")).not.toMatch(/\d/);
  });

  it("has no dashes as punctuation", () => {
    expect([...suggestions(50006), ...suggestions(null)].join(" ")).not.toMatch(/[\u2013\u2014]|--/);
  });
});

describe("editRange", () => {
  it("selects the order number", () => {
    const q = suggestions(50006)[1];
    const [start, end] = editRange(q);
    expect(q.slice(start, end)).toBe("50006");
  });

  it("selects the placeholder", () => {
    const q = suggestions(null)[2];
    const [start, end] = editRange(q);
    expect(q.slice(start, end)).toBe(ORDER_PLACEHOLDER);
  });

  it("puts the cursor at the end with nothing to replace", () => {
    const q = "Hvad skal ledelsen vide i dag?";
    expect(editRange(q)).toEqual([q.length, q.length]);
  });
});
