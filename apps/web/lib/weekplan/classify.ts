// What kind of element a 3E position is, from its first text line ("TS",
// "SH V / FR / SH H", "16 * FK / DK HI / DK VI"), its system and its frames.
// Pure. Docs: docs/ugeplan.md ("Elementtyper").
//
// The first line lists the position's fields in order, "n * X" for n of the
// same. Each frame (P_Element) says which fields it holds (Feldnummer
// "00~00~04~00": fields 0 and 4). A frame is typed by its opening parts, that
// is every part but a fixed light (FK): none is a fixed frame, one is that
// part's type, two or more the "DB" (double) type.

import type { ElementType, FrameBase } from "./types";

export type PartCode = "FK" | "FR" | "BH" | "ID" | "FD" | "TD" | "DK" | "TS" | "SH" | "TV" | "KS";

export interface Part {
  code: PartCode | null;
  /** The part as printed: "DK HI". */
  text: string;
}

/** "2 * FK / ID" to FK, FK, ID. */
export function parseParts(line: string): Part[] {
  const parts: Part[] = [];
  for (const raw of line.split("/")) {
    const piece = raw.trim();
    if (!piece) continue;
    const repeat = /^(\d+)\s*\*\s*(.+)$/.exec(piece);
    const count = repeat ? Number(repeat[1]) : 1;
    const body = (repeat ? repeat[2] : piece).trim();
    const part = { code: partCode(body), text: body };
    for (let i = 0; i < Math.min(count, 500); i++) parts.push(part);
  }
  return parts;
}

function partCode(text: string): PartCode | null {
  const t = text.toUpperCase();
  if (/^FK\b/.test(t)) return "FK";
  if (/^FR\b/.test(t)) return "FR";
  if (/^BH\b/.test(t)) return "BH";
  if (/^ID\b/.test(t)) return "ID";
  if (/^FD\b/.test(t)) return "FD";
  if (/^TD\b/.test(t)) return "TD";
  if (/^DK\b/.test(t)) return "DK";
  if (/^TS\b/.test(t)) return "TS";
  if (/^SH\b/.test(t) || /^SIDEH/.test(t)) return "SH";
  if (/^TV\b/.test(t) || /^TOPVENDE/.test(t)) return "TV";
  if (/^KS\b/.test(t) || t.includes("SKYDED")) return "KS";
  return null;
}

/** "00~00~04~00~08~00" to [0, 4, 8]: every other number is a field. */
export function frameFields(feldnummer: string | null | undefined): number[] {
  if (!feldnummer) return [];
  const numbers = feldnummer.split("~").map((s) => Number(s));
  const fields: number[] = [];
  for (let i = 0; i < numbers.length; i += 2) if (Number.isInteger(numbers[i])) fields.push(numbers[i]);
  return fields;
}

export interface PositionFacts {
  /** First line of the position text. */
  firstLine: string;
  /** Second line: "ID F VU alu", "TD HU 105T alu". */
  secondLine: string;
  /** FSystem: "70 mm DANLINE", "70 mm SV & SJV". */
  system: string | null;
  /** Typnummer: "S70Scan type10B". */
  typeNumber: string | null;
}

export interface FrameType {
  type: ElementType;
  base: FrameBase;
}

const SCAN_TYPES = new Set(["26", "10", "16", "20", "41"]);

/**
 * An interior door ("Indv. dør venstre wc") counts as an industrial door, so SD. A guess until
 * Ventisol says otherwise (27-11-2026).
 */
const INTERIOR_DOOR = /^indv\.? ?dør|^indvendig dør/;

/**
 * A horse box window ("Hesteboks greb udv VU"). Ventisol, 27-11-2026: it is a window, not a door.
 * Read as a side hung sash: DK in Softline and 70 mm Industri, SV in the stable window system.
 */
const HORSE_BOX = /^hesteboks/;

/**
 * The stable window system: "70 mm SV & SJV", "70 mm SV & SJ", and to be safe any system with the
 * word SV, SJ or SJV or "stald" ("Staldvindue"). A stable window must never be counted as D/K.
 * Not SOFTLINE, DANLINE, 70 mm Industri.
 */
export const SV_SYSTEM = /\bSV\b|\bSJV?\b|stald/i;

/** A part that says it is a stable window: "Bundhængt SV", "Bundhængt-SV", "BH SV", "Staldvindue". */
const SV_PART = /SV|stald/i;

/** True when `system` is the stable window system (SV & SJV). */
export function isSvSystem(system: string | null | undefined): boolean {
  return SV_SYSTEM.test(system ?? "");
}

/** Opens inwards: HI, VI, H.I., V.I. */
const INWARD = /\b[HV]\.?\s?I\b\.?/i;

/** A Scan type written on a part: "Bundhængt Kip T26", "Drej Kip H.I. T10". */
const SCAN_PART = /\bT\s?(26|10|16|20|41)\b/i;

/** The Scan type named on the first part that names one, else null. A T-code without a column (T12) is ignored. */
function scanTypeOfParts(parts: Part[]): ElementType | null {
  for (const p of parts) {
    const m = SCAN_PART.exec(p.text);
    if (m && SCAN_TYPES.has(m[1])) return `T${m[1]}` as ElementType;
  }
  return null;
}

/**
 * The type of one frame holding `parts`, or null when no part is known.
 * `facts` is the position the frame belongs to. The type says nothing about
 * bue/skrå: that is read from the BS list (lib/weekplan/portal.ts).
 */
export function frameType(parts: Part[], facts: PositionFacts): FrameType | null {
  const system = (facts.system ?? "").toUpperCase();
  const danline = system.includes("DANLINE");
  const svSystem = isSvSystem(system);

  const scan = /scan\s*type\s*(\d+)/i.exec(facts.typeNumber ?? "");
  if (scan && SCAN_TYPES.has(scan[1])) return { type: `T${scan[1]}` as ElementType, base: "T" };
  const scanPart = scanTypeOfParts(parts);
  if (scanPart) return { type: scanPart, base: "T" };

  if (parts.length === 0 || parts.some((p) => p.code === null)) return null;
  const openings = parts.filter((p) => p.code !== "FK");
  if (openings.length === 0) return { type: svSystem ? "FK S" : danline ? "FK DL" : "FK", base: "FK" };

  const lead = openings.find((p) => p.code !== "FR");
  if (!lead) return { type: svSystem ? "FK S" : danline ? "FK DL" : "FK", base: "FK" };
  const double = openings.length >= 2;
  const db = (single: ElementType, two: ElementType) => (double ? two : single);

  switch (lead.code) {
    case "BH":
      // A stable window only with "SV" on the part ("Bundhængt SV") or in the SV & SJ system; else a
      // bottom hung sash in a normal window, counted with the turn and tilt windows.
      return svSystem || SV_PART.test(lead.text) ? { type: "SV", base: "SV" } : { type: db("DK", "DB DK"), base: "DK" };
    case "ID":
      // "alu" on the second line (MDB) or on any leaf (production list: "m/alu.trin", "med alutrin").
      return /\balu/i.test(facts.secondLine) || openings.some((p) => /\balu/i.test(p.text))
        ? { type: db("FD/ID", "DB FD/ID"), base: "ID" }
        : { type: db("SD", "DB SD"), base: "ID" };
    case "FD":
      return { type: db("FD/ID", "DB FD/ID"), base: "FD" };
    case "TD":
      return INWARD.test(lead.text) || INWARD.test(facts.secondLine)
        ? { type: db("DK TD", "DB DK TD"), base: "TD" }
        : { type: db("TD", "DB TD"), base: "TD" };
    case "DK":
      return { type: db("DK", "DB DK"), base: "DK" };
    // Bente, 18-12-2026: "DK er vinduer med en ramme, drej-kip, topstyret, sidehængt og kip i System:
    // Softline eller 70 mm Industri." A top hung, side hung or top swing sash is a Danline type only in
    // Danline; in the stable window system it is a stable window (BKS's SV columns are that system,
    // Bente's note on the sheet); elsewhere (Softline, 70 mm Industri) it is DK. A position without a
    // system (an older 3E export) is typed as before the rule: TS and TV as themselves, SH as DK.
    case "TS":
      if (danline || !system) return { type: db("TS", "DB TS"), base: "TS" };
      return svSystem ? { type: "SV", base: "SV" } : { type: db("DK", "DB DK"), base: "DK" };
    case "SH":
      if (danline) return { type: db("SH", "DB SH"), base: "SH" };
      return svSystem ? { type: "SV", base: "SV" } : { type: db("DK", "DB DK"), base: "DK" };
    case "TV":
      // A top swing window ("Topvende": the sash turns right round).
      if (danline || !system) return { type: "TV", base: "DK" };
      return svSystem ? { type: "SV", base: "SV" } : { type: db("DK", "DB DK"), base: "DK" };
    case "KS":
      // A tilt and slide door ("Kip / skydedør": the sash slides over the fixed light beside it).
      return { type: "KS dør", base: "TD" };
    default:
      return null;
  }
}

/**
 * The types of a position's frames, one entry per frame (`frames` is each
 * frame's Feldnummer). When the fields do not add up to the parts, every
 * frame is typed on all of them.
 */
export function positionFrameTypes(facts: PositionFacts, frames: string[]): (FrameType | null)[] {
  const parts = parseParts(facts.firstLine);
  const fieldsPerFrame = frames.map(frameFields);
  const total = fieldsPerFrame.reduce((n, f) => n + f.length, 0);
  const fits = frames.length > 1 && total === parts.length && fieldsPerFrame.every((f) => f.every((i) => i < parts.length));
  return fieldsPerFrame.map((fields) => frameType(fits ? fields.map((i) => parts[i]) : parts, facts));
}

/**
 * Kontor's count columns, from the element types. Kontor counts bue/skrå
 * frames under their type too (`TypeCount.bs`); only BKS and Kim move them.
 * TV (a Danline top swing window since 18-12-2026) stays under D/K here, as
 * the office's week 48 sheet had it; Bente has not said otherwise.
 */
export const OFFICE_GROUPS = {
  doubleDoors: ["DB SD", "DB FD/ID", "DB TD", "DB DK TD"],
  doors: ["SD", "FD/ID", "TD", "DK TD", "KS dør"],
  turnTilt: ["DK", "DB DK", "FK", "T26", "T10", "T16", "T20", "T41", "TV"],
  danline: ["TS", "DB TS", "FK DL", "SH", "DB SH"],
  sv: ["SV", "FK S"],
} as const satisfies Record<string, readonly ElementType[]>;

/**
 * Kim's count columns, from the element types (Bente, 12-2026). Every type is
 * in exactly one. A bue/skrå frame (`TypeCount.bs`) goes to "Spec." instead.
 */
export const PRODUCTION_GROUPS = {
  sv: OFFICE_GROUPS.sv,
  doors: OFFICE_GROUPS.doors,
  doubleDoors: OFFICE_GROUPS.doubleDoors,
  // A turn and tilt window is never a fixed one (Bente, 12-2026).
  turnTilt: ["DK", "DB DK"],
  fixed: ["FK"],
  danline: ["TS", "DB TS", "FK DL", "SH", "DB SH", "TV"],
  scan: ["T26", "T10", "T16", "T20", "T41"],
} as const satisfies Record<string, readonly ElementType[]>;

export type ProductionGroup = keyof typeof PRODUCTION_GROUPS;

/** Welds per element of a type: one per frame and one per sash. The BKS sheet's "Antal svejsninger" row. */
export const WELDS_PER_TYPE: Record<ElementType, number> = {
  SV: 2,
  "FK S": 1,
  SD: 2,
  "DB SD": 3,
  "FD/ID": 2,
  "DB FD/ID": 3,
  TD: 2,
  "DB TD": 3,
  "DK TD": 2,
  "DB DK TD": 3,
  FK: 1,
  DK: 2,
  "DB DK": 3,
  "KS dør": 2,
  TS: 2,
  "DB TS": 3,
  "FK DL": 1,
  SH: 2,
  "DB SH": 3,
  TV: 2,
  T26: 2,
  T10: 2,
  T16: 2,
  T20: 2,
  T41: 2,
};

/**
 * A field of the 3E production list as a part, from its opening function
 * ("Åbningsfunktion"): "Topstyret ud" is TS, "Topvende" TV, "Kip / skydedør
 * mod højre" KS, "Industridør stående" the
 * standing leaf of a two-leaf industrial door, "Fast karm" a fixed light.
 * Text is compared without regard to case.
 */
export function openingPart(opening: string | null | undefined): Part {
  const text = (opening ?? "").trim();
  const t = text.toLowerCase().replace(/\s+/g, " ");
  const code: PartCode | null = t.includes("fast karm")
    ? "FK"
    : t.includes("fast ramme")
      ? "FR"
      : t.includes("bundhængt")
        ? "BH"
        : t.includes("terrassedør") || t.includes("terrasse dør")
          ? "TD"
          : t.includes("facadedør") || t.includes("facade dør")
            ? "FD"
            : t.includes("industridør") || t.includes("industri dør") || INTERIOR_DOOR.test(t)
              ? "ID"
              : t.includes("skydedør")
                ? "KS"
                : t.includes("topvende")
                  ? "TV"
                  : /^drej/.test(t) || t.includes("drej kip")
                    ? "DK"
                    : t.includes("topstyret")
                      ? "TS"
                      : t.includes("sidehængt") || HORSE_BOX.test(t)
                        ? "SH"
                        : null;
  // A turn and tilt terrace door ("d/k", "drej/kip", "dreje-kip") opens inwards.
  const turnTilt = code === "TD" && (t.includes("d/k") || t.includes("drej")) && !INWARD.test(text);
  return { code, text: turnTilt ? `${text} H.I.` : text };
}

/** The type of a production list position: one frame holding every field. */
export function documentFrameType(
  fields: ReadonlyArray<{ opening?: string | null }>,
  system: string | null
): FrameType | null {
  const parts = fields.map((f) => openingPart(f.opening));
  // Each part carries its own text, so no second line: "alu" and "H.I." are read from the parts.
  return frameType(parts, { firstLine: "", secondLine: "", system, typeNumber: null });
}

/**
 * A foiled profile's colour is two-sided, outside/inside: "Anthrazitgrå fin
 * struktur/hvid", "Lightgrau/hvid", in the 3E file shortened to
 * "FAnthrazitgrå/h". A plain one is one colour: "Hvid", "Grå".
 */
export function isFoilColour(colour: unknown): boolean {
  return typeof colour === "string" && colour.includes("/");
}

/** The order's foil from its elements: all foiled, some, or none. */
export function orderFoil(foiledElements: number, plainElements: number): "folie" | "delvis" | null {
  if (foiledElements === 0) return null;
  return plainElements === 0 ? "folie" : "delvis";
}

/** Kontor and BKS "Folie": approved in 3E, else what the colours say. */
export function foilText(o: { foilApproved: boolean; foil: "folie" | "delvis" | null }): string | null {
  if (o.foilApproved) return o.foil === "delvis" ? "Folie godkendt (delvis)" : "Folie godkendt";
  if (o.foil === "folie") return "Folie";
  if (o.foil === "delvis") return "Delvis folie";
  return null;
}

/**
 * Kim's "Påklæ": the order has glued-on glazing bars when a position's remark
 * says "påklæbet sprosse" ("Påklæbet sprosse monteret fra fabrik", "påklæbet
 * sprosse udv. & indv.", also "påklæbede sprosser", "påklæbet 55 mm sprosse",
 * "sprosser påklæbet"). Case does not matter.
 */
export const GLUED_BARS = /påklæbe[^.\n]{0,20}sprosse|sprosse[^.\n]{0,20}påklæbe/iu;

/**
 * A position's note as one text. The lists store a note as wrapped lines, so
 * a phrase can break anywhere ("... med 55 mm påklæbet" / "sprosse udv."):
 * the lines are joined with one space before they are read. One position at a
 * time: the lines of two positions are never one text.
 */
export function joinNoteLines(lines: Iterable<unknown>): string {
  const kept: string[] = [];
  for (const l of lines) if (typeof l === "string" && l.trim()) kept.push(l.trim());
  return kept.join(" ");
}

/**
 * True when any of `texts` says "påklæbet sprosse". Each text is a whole
 * remark: a wrapped note goes through joinNoteLines first.
 */
export function hasGluedBars(texts: Iterable<string | null | undefined>): boolean {
  for (const t of texts) if (typeof t === "string" && GLUED_BARS.test(t)) return true;
  return false;
}
