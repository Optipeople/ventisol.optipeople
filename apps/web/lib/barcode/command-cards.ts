// The command cards printed from /indstillinger/kommandokort
// (docs/plan-scan-commands.md §3.1, §8.4). Only the cards that are defined:
// Session's START, PAUSE and HOLD. Feature #2 adds the packing cards here.

export type CardTone = "green" | "amber" | "red" | "neutral";

export interface CommandCard {
  /** The word in large type on the card. */
  word: string;
  /** What the barcode carries, and what is printed under it. */
  payload: string;
  tone: CardTone;
  /** One line in Danish: what the card does. */
  meaning: string;
}

export const SESSION_CARDS: readonly CommandCard[] = [
  { word: "START", payload: "VS-START", tone: "green", meaning: "Start, eller fortsæt efter en pause" },
  { word: "PAUSE", payload: "VS-PAUSE", tone: "amber", meaning: "Stop tiden, elementerne bliver på stationen" },
  { word: "HOLD", payload: "VS-HOLD", tone: "red", meaning: "Stop alle elementer, sessionen slutter" },
];

export type SheetLayout = "saet" | "station";

/** The ?ark= parameter: "station" prints one sheet per station with its name, anything else one set. */
export function sheetLayout(value: unknown): SheetLayout {
  return value === "station" ? "station" : "saet";
}

export interface CardSheet {
  /** The station's name in the sheet header, or null for a sheet without one. */
  station: string | null;
  cards: readonly CommandCard[];
}

/** The sheets to print: one set, or one per active station in floor order. */
export function cardSheets(
  layout: SheetLayout,
  stations: ReadonlyArray<{ name: string; active: boolean; sortOrder: number; stationNo: number }>
): CardSheet[] {
  if (layout === "saet") return [{ station: null, cards: SESSION_CARDS }];
  return stations
    .filter((s) => s.active)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.stationNo - b.stationNo)
    .map((s) => ({ station: s.name, cards: SESSION_CARDS }));
}

/** At most this many characters in an extra code, so it still fits the card. */
export const EXTRA_MAX_LENGTH = 40;

/**
 * Why `payload` cannot be printed as an extra code, or null when it can:
 * Code 128 here carries ASCII 32 to 126 only (no æ, ø, å).
 */
export function extraCodeError(payload: string): string | null {
  if (payload.trim() === "") return "Skriv hvad stregkoden skal indeholde.";
  if (payload.length > EXTRA_MAX_LENGTH) return `Højst ${EXTRA_MAX_LENGTH} tegn.`;
  if (!/^[\x20-\x7e]+$/.test(payload)) return "Kun tal, bogstaver uden æ, ø og å, og almindelige tegn.";
  return null;
}

/** An extra card typed on the page: its word is the text given, else the code itself. */
export function extraCard(payload: string, word: string): CommandCard {
  const code = payload.trim();
  return { word: word.trim() || code, payload: code, tone: "neutral", meaning: "" };
}

/** Extra cards on sheets of three, after the command cards. */
export function extraSheets(cards: readonly CommandCard[]): CardSheet[] {
  const sheets: CardSheet[] = [];
  for (let i = 0; i < cards.length; i += 3) sheets.push({ station: null, cards: cards.slice(i, i + 3) });
  return sheets;
}
