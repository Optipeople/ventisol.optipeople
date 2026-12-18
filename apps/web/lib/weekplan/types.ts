// The week plan: the orders of one production week as read from the week's
// 3E database (the "Uge 48.MDB" file the office exports), in the shape the
// three office sheets need. Docs: docs/ugeplan.md.
//
// The browser reads the MDB (lib/weekplan/mdb.ts) and posts this object to
// /api/ugeplan, which adds the portal's own production status and returns the
// workbook (lib/weekplan/workbook.ts). The file itself never leaves the PC:
// it is 25 MB and more, and only these few fields are needed.

import { z } from "zod";

/**
 * The element types of the BKS sheet, in its column order. "FK S" is a fixed
 * frame in the SV & SJV system, "FK DL" one in Danline, "DB" a frame with two
 * or more sashes. T26 to T41 are the Scan types.
 */
export const ELEMENT_TYPES = [
  "SV",
  "FK S",
  "SD",
  "DB SD",
  "FD/ID",
  "DB FD/ID",
  "TD",
  "DB TD",
  "DK TD",
  "DB DK TD",
  "FK",
  "DK",
  "DB DK",
  "KS dør",
  "TS",
  "DB TS",
  "FK DL",
  "SH",
  "DB SH",
  "TV",
  "T26",
  "T10",
  "T16",
  "T20",
  "T41",
] as const;

export type ElementType = (typeof ELEMENT_TYPES)[number];

/** What the frame's leading part is, for the code that groups finer than the type (batches, ID and FD). */
export const FRAME_BASES = ["SV", "FK", "ID", "FD", "TD", "DK", "TS", "SH", "T"] as const;
export type FrameBase = (typeof FRAME_BASES)[number];

/** Frames of one type in one order. */
export interface TypeCount {
  type: ElementType;
  base: FrameBase;
  count: number;
  /**
   * Arched or sloped frames ("bue/skrå"): the position is on the order's BS
   * list. BKS counts them in "Bue/Skrå/TAG" and Kim in "Spec." instead of the
   * type's column; Kontor counts them under the type as before. Left out when
   * false.
   */
  bs?: boolean;
}

export interface WeekPlanOrder {
  orderNo: number;
  customer: string;
  /** Initials of the case handler ("fbv"), else the name as 3E has it. */
  responsible: string;
  /** Order sum before VAT, DKK. */
  amount: number | null;
  /** Free field 6 of the order: special hardware and such. */
  remark: string | null;
  /** Free field 2 or 3 is "ja" (3E file only). */
  foilApproved: boolean;
  /**
   * Foiled profiles, read from the colours: a foiled colour is two-sided,
   * outside/inside ("Lightgrau/hvid"). "folie" when every element is foiled,
   * "delvis" when some are, null when none (or no colours were read).
   */
  foil: Foil;
  /** "HTM" when the order has HTM articles, with free field 4 ("HTM bestilt") (3E file only). */
  htm: string | null;
  /**
   * Every free field of the order in 3E ("Frie felter") that holds something,
   * by field number: { 2: "ja", 4: "Bestilt" }. 3E file only; the file holds
   * the values, not the fields' names.
   */
  freeFields: Record<string, string>;
  /**
   * Hours: 3E's Σ Stück × PosZeit, or from the portal the calculated time of
   * the elements. Null when the role may not see calculated times. An order
   * in both has 3E's, and the list's when 3E has none (0).
   */
  hours: number | null;
  /** The series (batch) numbers of the positions, ascending. */
  batches: number[];
  /** The text of the order's freight position: "Fragt / forsendelse", "Afhentning lavt pakket på palle". */
  freight: string | null;
  /** "Pakke info." from the production list's header (lists only; the 3E file has none). */
  packageInfo?: string | null;
  /** A position's remark says "påklæbet sprosse" (glued-on glazing bars): Kim's "Påklæ" gets an x. */
  gluedBars?: boolean;
  /**
   * The 3E file's own element count (Σ Stück × frames), on an order in both
   * sources whose list decides the counts (`mergeOrder`). Both count every
   * frame of a coupled element, so they differ only when the order changed
   * after the list was printed or the list is not read completely; "Om
   * udtrækket" lists where they do. Set on the server, never posted.
   */
  elements3e?: number;
  /**
   * The positions that hold elements: on a list the distinct position
   * numbers of those with an Antal and fields, in the 3E file those with a
   * Stück and frames. The sub-positions of a coupled element ("1.1", "1.2")
   * share a number and count once, as the one 3E position they are. A list
   * position without a readable number counts as one of its own. So a
   * complete list has as many as 3E, and a 3E count above the list's means
   * the list lacks positions (`listLooksIncomplete`). Missing on a plan made
   * before it was counted.
   */
  positions?: number;
  /**
   * On an order in both sources whose list did not decide (`mergeOrder`): it
   * has no countable position, or 3E has more positions than it. The position
   * figures are then 3E's. Holds the two position counts for "Om udtrækket";
   * `positions3e` is null when the file was posted without them. Set on the
   * server, never posted.
   */
  countedBy3e?: { listPositions: number; positions3e: number | null };
  /** Frames counted by type. The list's when it decides (`mergeOrder`), else 3E's. */
  types: TypeCount[];
  /** The list: Σ Antal (one frame per position; a coupled element has a sub-position per frame). 3E alone: Σ Stück × frames. */
  elements: number;
  /** One weld per frame and per sash. The list: Σ Antal × (1 + fields with a sash size). 3E alone: Σ Stück × (frames + sashes). */
  welds: number;
  /** "Lev. uge" of the order as 3E has it, yyww: 2648. */
  week: number | null;
  /** Positions the classifier could not place: their first text line. */
  unknown: string[];
  /** Loose panels and the like: positions that are no element. */
  looseParts: number;
  /** Where the order came from: the production lists, the 3E file, or both. Set on the server. */
  source?: OrderSource;
  /**
   * The order's elements by system, colour and door or window, for the batch
   * proposal (lib/weekplan/batches.ts). Missing on a plan made before they were read.
   */
  lines?: PlanLine[];
}

/** Elements of one order that share system, colour and door or window. */
/** The batch proposal's system group (lib/weekplan/batches.ts, rules 1 and 2). */
export type SystemGroup = "danline" | "sv" | "softline-industri" | "andet";

export interface PlanLine {
  /** As printed: "SOFTLINE", "70 mm Industri", "DANLINE", "70 mm SV & SJV". */
  system: string | null;
  /**
   * The system group when it is known without reading `system` by the
   * editable rules: set only by orderLines' fallback from element types.
   */
  group?: SystemGroup;
  /** The profile colour as printed: "Hvid", "Grå", "Lightgrau/hvid". */
  colour: string | null;
  door: boolean;
  /** Frames: Σ Stück × frames. */
  units: number;
  /** One per frame and one per sash, as `welds` of the order. */
  welds: number;
}

export type OrderSource = "portal" | "3e" | "begge";

export const FOIL_VALUES = ["folie", "delvis"] as const;
export type Foil = (typeof FOIL_VALUES)[number] | null;

/** 3E has free fields 1 to 36 on an order. */
export const FREE_FIELD_COUNT = 36;

export interface WeekPlan {
  /** The production week most orders are planned in. */
  year: number | null;
  week: number | null;
  /** The MDB's file name, for the info sheet. */
  fileName: string | null;
  orders: WeekPlanOrder[];
}

const typeCount = z.object({
  type: z.enum(ELEMENT_TYPES),
  base: z.enum(FRAME_BASES),
  count: z.number().int().min(0).max(100_000),
  bs: z.boolean().optional(),
});

const text = (max: number) => z.string().max(max);

export const weekPlanOrderSchema = z.object({
  orderNo: z.number().int().min(1).max(99_999_999),
  customer: text(200),
  responsible: text(100),
  amount: z.number().finite().nullable(),
  remark: text(2000).nullable(),
  foilApproved: z.boolean(),
  foil: z.enum(FOIL_VALUES).nullable().default(null),
  htm: text(200).nullable(),
  freeFields: z
    .record(z.string().regex(/^([1-9]|[1-2][0-9]|3[0-6])$/), text(2000))
    .refine((r) => Object.keys(r).length <= FREE_FIELD_COUNT)
    .default({}),
  hours: z.number().finite().min(0).nullable(),
  batches: z.array(z.number().int()).max(100),
  freight: text(500).nullable(),
  packageInfo: text(500).nullable().default(null),
  gluedBars: z.boolean().optional(),
  // One entry per type and base, and one more each for the bue/skrå frames.
  types: z.array(typeCount).max(ELEMENT_TYPES.length * FRAME_BASES.length * 2),
  elements: z.number().int().min(0),
  welds: z.number().int().min(0),
  week: z.number().int().nullable(),
  unknown: z.array(text(200)).max(500),
  looseParts: z.number().int().min(0),
  positions: z.number().int().min(0).max(100_000).optional(),
  lines: z
    .array(
      z.object({
        system: text(100).nullable(),
        colour: text(100).nullable(),
        door: z.boolean(),
        units: z.number().int().min(0).max(100_000),
        welds: z.number().int().min(0).max(1_000_000),
      })
    )
    .max(500)
    .optional(),
});

export const weekPlanSchema = z.object({
  year: z.number().int().min(2000).max(2100).nullable(),
  week: z.number().int().min(1).max(53).nullable(),
  fileName: text(260).nullable(),
  orders: z.array(weekPlanOrderSchema).max(2000),
});
