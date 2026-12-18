import { describe, expect, it } from "vitest";
import { elementBarcode, getValue, parseBarcode, parseScanEvent, parseScanRow, parseScanTime, positionLabel, toEndEvent } from "@/lib/scans";
import { toRawScan } from "@/lib/sync/scans";

describe("positionLabel", () => {
  it("treats sub-position 01 as the position itself", () => {
    expect(positionLabel(5, 1)).toBe("Pos. 5");
    expect(positionLabel(4, null)).toBe("Pos. 4");
  });
  it("prints a sub-position above 01 as the list's sub-number", () => {
    expect(positionLabel(5, 2)).toBe("Pos. 5.2");
    expect(positionLabel(5, 3)).toBe("Pos. 5.3");
  });
});

describe("elementBarcode", () => {
  it("turns the first 12 digits of a position-first Schirmer label to order first (order 58986)", () => {
    for (const [code, pos] of [["250589860101", "25"], ["240589860101", "24"], ["120589860101", "12"], ["230589860101", "23"]]) {
      expect(elementBarcode(code, 58986)).toBe(`058986${pos}0101`);
      expect(elementBarcode(code)).toBe(`058986${pos}0101`);
      expect(parseBarcode(elementBarcode(code, 58986))).toEqual({ orderNo: 58986, position: Number(pos), subPosition: 1, piece: 1 });
    }
  });
  it("settles a position below 10 by the order of the row", () => {
    expect(elementBarcode("030588300101", 58830)).toBe("058830030101");
    expect(elementBarcode("030588300101", 30588)).toBe("030588300101");
    expect(elementBarcode("030588300101")).toBe("030588300101");
  });
  it("leaves an order-first code and anything else as it is", () => {
    expect(elementBarcode("058986250101", 58986)).toBe("058986250101");
    expect(elementBarcode("058986250101")).toBe("058986250101");
    expect(elementBarcode("002634010301", 2634)).toBe("002634010301");
    expect(elementBarcode("ABC", 58986)).toBe("ABC");
    expect(elementBarcode(null, 58986)).toBeNull();
  });
});

describe("parseBarcode", () => {
  it("splits the 12-digit label", () => {
    expect(parseBarcode("058556050103")).toEqual({ orderNo: 58556, position: 5, subPosition: 1, piece: 3 });
  });
  it("reads the start of the 14-digit form the same way", () => {
    expect(parseBarcode("05866002010301")?.orderNo).toBe(58660);
  });
  it("reads a short order padded with 0s (order 2634)", () => {
    expect(parseBarcode("002634010301")).toEqual({ orderNo: 2634, position: 1, subPosition: 3, piece: 1 });
    expect(parseBarcode("00263401030102")?.orderNo).toBe(2634);
  });
  it("rejects anything else", () => {
    expect(parseBarcode("12345")).toBeNull();
    expect(parseBarcode("05855605010X")).toBeNull();
  });
});

describe("parseScanTime", () => {
  it("reads ISO with and without a zone as UTC", () => {
    expect(parseScanTime("2026-10-21T05:00:00Z")).toBe(Date.UTC(2026, 9, 21, 5));
    expect(parseScanTime("2026-10-21T05:00:00")).toBe(Date.UTC(2026, 9, 21, 5));
    expect(parseScanTime("2026-10-21T07:00:00+02:00")).toBe(Date.UTC(2026, 9, 21, 5));
  });
  it("returns null for junk", () => {
    expect(parseScanTime("")).toBeNull();
    expect(parseScanTime(null)).toBeNull();
    expect(parseScanTime("not a date")).toBeNull();
  });
});

describe("getValue", () => {
  it("matches column names case-insensitively", () => {
    expect(getValue({ scanTime: "x" }, "ScanTime")).toBe("x");
    expect(getValue({ ScanTime: "y" }, "ScanTime")).toBe("y");
    expect(getValue({}, "ScanTime")).toBeUndefined();
  });
});

describe("parseScanRow", () => {
  const values = {
    scanId: "abc",
    barcode: "058556050103",
    orderNo: 58556,
    position: 5,
    subPosition: 1,
    piece: 3,
    station: "Pakning",
    stationNo: 7,
    stationKind: "Packing",
    machineId: "",
    direction: "Out",
    scanTime: "2026-10-21T05:00:00Z",
    durationSec: 90,
    device: "PC01",
  };

  it("reads a camelCased row", () => {
    expect(parseScanRow({ id: "row1", values })).toEqual({
      id: "abc",
      barcode: "058556050103",
      orderNo: 58556,
      position: 5,
      subPosition: 1,
      piece: 3,
      station: "Pakning",
      stationNo: 7,
      stationKind: "Packing",
      direction: "Out",
      time: Date.UTC(2026, 9, 21, 5),
      durationSec: 90,
      device: "PC01",
    });
  });

  it("reads PascalCase columns and string numbers", () => {
    const s = parseScanRow({
      id: "row2",
      values: { Barcode: "058556050103", Station: "Station 10", Direction: "in", ScanTime: "2026-10-21T05:00:00Z", OrderNo: "58556", DurationSec: "" },
    });
    expect(s?.direction).toBe("In");
    expect(s?.orderNo).toBe(58556);
    expect(s?.durationSec).toBeNull();
    expect(s?.id).toBe("row2");
  });

  it("falls back to the barcode for order and position", () => {
    const s = parseScanRow({
      id: "row3",
      values: { barcode: "058556050203", station: "Station 10", direction: "In", scanTime: "2026-10-21T05:00:00Z" },
    });
    expect([s?.orderNo, s?.position, s?.subPosition, s?.piece]).toEqual([58556, 5, 2, 3]);
    expect(s?.stationKind).toBe("Assembly");
  });

  it("keeps the Event and Mark rows; an ordinary row has no event", () => {
    expect(parseScanRow({ id: "row1", values })).not.toHaveProperty("event");
    expect(parseScanRow({ id: "a", values: { ...values, event: "" } })).not.toHaveProperty("event");
    expect(parseScanRow({ id: "b", values: { ...values, Event: "ShiftEnd" } })).toMatchObject({ direction: "Out", event: "ShiftEnd" });
    expect(parseScanRow({ id: "c", values: { ...values, direction: "Mark", event: "shiftend" } })).toMatchObject({
      direction: "Mark",
      event: "ShiftEnd",
    });
    // An unknown event reads as Scan, as in the station app.
    expect(parseScanRow({ id: "d", values: { ...values, event: "Teleport" } })).not.toHaveProperty("event");
  });

  it("names every event, and how it ends a pass", () => {
    expect(["Scan", "Pause", "Resume", "Hold", "CheckedOut", "Undo", "ShiftEnd", "", null].map(parseScanEvent)).toEqual([
      "Scan", "Pause", "Resume", "Hold", "CheckedOut", "Undo", "ShiftEnd", "Scan", "Scan",
    ]);
    expect([undefined, "Scan", "Hold", "CheckedOut", "ShiftEnd"].map((e) => toEndEvent(e as never))).toEqual([
      null, null, "hold", "checked_out", "shift_end",
    ]);
  });

  it("mirrors Event and Mark into raw.scans", () => {
    expect(toRawScan({ id: "r", values })).toMatchObject({ direction: "Out", event: null });
    expect(toRawScan({ id: "r", values: { ...values, Event: "ShiftEnd" } })).toMatchObject({ direction: "Out", event: "ShiftEnd" });
    expect(toRawScan({ id: "r", values: { ...values, direction: "mark", event: "Hold" } })).toMatchObject({
      direction: "Mark",
      event: "Hold",
    });
    expect(toRawScan({ id: "r", values: { ...values, direction: "Sideways" } })?.direction).toBeNull();
  });

  // Every row kind of docs/plan-scan-commands.md §6.1: Direction and Event as
  // OptiCloud holds them, and what the portal makes of them.
  it.each([
    ["In", undefined, "In", null, undefined],
    ["Out", undefined, "Out", null, undefined],
    ["Out", "Pause", "Out", "Pause", "Pause"],
    ["In", "Resume", "In", "Resume", "Resume"],
    ["Out", "Hold", "Out", "Hold", "Hold"],
    ["Mark", "Hold", "Mark", "Hold", "Hold"],
    ["Out", "CheckedOut", "Out", "CheckedOut", "CheckedOut"],
    ["Mark", "Undo", "Mark", "Undo", "Undo"],
    ["Out", "ShiftEnd", "Out", "ShiftEnd", "ShiftEnd"],
    ["Mark", "ShiftEnd", "Mark", "ShiftEnd", "ShiftEnd"],
  ] as const)("maps a %s row with Event %s", (direction, event, rawDirection, rawEvent, scanEvent) => {
    const row = { id: "r", values: event === undefined ? { ...values, direction } : { ...values, direction, Event: event } };
    expect(toRawScan(row)).toMatchObject({ direction: rawDirection, event: rawEvent });
    const scan = parseScanRow(row);
    expect(scan?.direction).toBe(direction);
    expect(scan?.event).toBe(scanEvent);
    // A row without the column reads exactly as before it existed.
    if (event === undefined) expect(scan).not.toHaveProperty("event");
  });

  it("rejects a row without direction, time or station", () => {
    expect(parseScanRow({ id: "a", values: { ...values, direction: "Sideways" } })).toBeNull();
    expect(parseScanRow({ id: "b", values: { ...values, scanTime: null } })).toBeNull();
    expect(parseScanRow({ id: "c", values: { ...values, station: "" } })).toBeNull();
  });
});
