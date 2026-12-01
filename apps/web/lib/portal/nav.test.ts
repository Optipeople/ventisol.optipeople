import { describe, expect, it } from "vitest";
import { navItemsFor } from "@/lib/portal/nav";

const labels = (role: Parameters<typeof navItemsFor>[0]) =>
  navItemsFor(role).map((item) => item.label);

describe("navItemsFor", () => {
  it("admin sees every tab, in the agreed order", () => {
    expect(labels("admin")).toEqual([
      "Overblik",
      "Stationer",
      "Buffer",
      "Ordrer",
      "Ugeplan",
      "Ledelse",
      "Chat",
      "Indstillinger",
    ]);
  });

  it("ledelse sees Ledelse but not Indstillinger", () => {
    expect(labels("ledelse")).toEqual(["Overblik", "Stationer", "Buffer", "Ordrer", "Ugeplan", "Ledelse", "Chat"]);
  });

  it("planner sees Indstillinger but not Ledelse", () => {
    expect(labels("planner")).toEqual(["Overblik", "Stationer", "Buffer", "Ordrer", "Ugeplan", "Chat", "Indstillinger"]);
  });

  it("viewer sees neither", () => {
    expect(labels("viewer")).toEqual(["Overblik", "Stationer", "Buffer", "Ordrer", "Ugeplan", "Chat"]);
  });

  it("Ordrer is active on the order lists and on an order page", () => {
    const ordrer = navItemsFor("viewer").find((item) => item.href === "/ordrer");
    expect(ordrer?.match).toEqual(["/ordrer", "/ordre"]);
  });

  it("links to the eight routes", () => {
    expect(navItemsFor("admin").map((item) => item.href)).toEqual([
      "/",
      "/stationer",
      "/buffer",
      "/ordrer",
      "/ugeplan",
      "/ledelse",
      "/chat",
      "/indstillinger",
    ]);
  });
});
