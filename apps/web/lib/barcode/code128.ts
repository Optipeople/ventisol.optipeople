// A small Code 128 encoder for the command cards (docs/plan-scan-commands.md
// §3.1, §8.4). Pure: no I/O, no dependency.
//
// Code set B for text (ASCII 32 to 126), code set C for runs of digits (two
// digits a symbol), so a long number such as a pallet label stays short.
// Code set A (control characters) is never needed.

/**
 * The 107 symbols as the widths of their bars and spaces, bar first, in
 * modules. 0 to 102 are data values, 103 to 105 Start A, B and C, 106 Stop
 * (seven elements, with the final bar). Every symbol is 11 modules wide, the
 * Stop 13.
 */
export const PATTERNS: readonly string[] = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
];

export const START_B = 104;
export const START_C = 105;
export const STOP = 106;
/** In code set B: switch to C. */
const CODE_C = 99;
/** In code set C: switch to B. */
const CODE_B = 100;

/** The quiet zone each side, in modules (at least 10 by the standard). */
export const QUIET_ZONE = 10;

const isDigit = (c: string) => c >= "0" && c <= "9";

/** How many digits in a row start at `i`. */
function digitRun(text: string, i: number): number {
  let n = 0;
  while (i + n < text.length && isDigit(text[i + n])) n++;
  return n;
}

function valueB(c: string): number {
  const code = c.charCodeAt(0);
  if (code < 32 || code > 126) throw new Error(`Code 128: cannot encode ${JSON.stringify(c)}`);
  return code - 32;
}

/**
 * The symbol values of `text`: the start, the data, the check symbol, the
 * stop. Code set C is used for a run of digits that pays for its switch: four
 * or more at the start or the end, six or more in the middle, or the whole
 * text when it is an even number of digits.
 */
export function encodeValues(text: string): number[] {
  if (text.length === 0) throw new Error("Code 128: nothing to encode");
  for (const c of text) valueB(c);

  const data: number[] = [];
  let i = 0;
  const lead = digitRun(text, 0);
  const startC = (lead === text.length && lead % 2 === 0) || lead >= 4;
  let set: "B" | "C" = startC ? "C" : "B";
  const start = startC ? START_C : START_B;

  while (i < text.length) {
    if (set === "C") {
      const run = digitRun(text, i);
      if (run >= 2) {
        data.push(Number(text.slice(i, i + 2)));
        i += 2;
        continue;
      }
      data.push(CODE_B);
      set = "B";
      continue;
    }
    const run = digitRun(text, i);
    const atEnd = i + run === text.length;
    if (run >= 6 || (atEnd && run >= 4)) {
      // An odd run keeps its first digit in B, so C takes whole pairs.
      if (run % 2 === 1) {
        data.push(valueB(text[i]));
        i++;
      }
      data.push(CODE_C);
      set = "C";
      continue;
    }
    data.push(valueB(text[i]));
    i++;
  }

  const check = data.reduce((sum, v, k) => sum + v * (k + 1), start) % 103;
  return [start, ...data, check, STOP];
}

/** The check symbol of `text` (the value before the stop). */
export function checkValue(text: string): number {
  const values = encodeValues(text);
  return values[values.length - 2];
}

/** The bars and spaces of `text` as widths in modules, bar first, without the quiet zone. */
export function encodeWidths(text: string): number[] {
  return encodeValues(text).flatMap((v) => [...PATTERNS[v]].map(Number));
}

/** The modules of `text` as "1" (bar) and "0" (space), without the quiet zone. */
export function encodeModules(text: string): string {
  return encodeWidths(text)
    .map((w, k) => (k % 2 === 0 ? "1" : "0").repeat(w))
    .join("");
}

export interface Bar {
  /** Modules from the left edge, quiet zone included. */
  x: number;
  width: number;
}

/** The bars of `text` for drawing, and the full width with both quiet zones, in modules. */
export function code128Bars(text: string): { bars: Bar[]; width: number } {
  const bars: Bar[] = [];
  let x = QUIET_ZONE;
  encodeWidths(text).forEach((w, k) => {
    if (k % 2 === 0) bars.push({ x, width: w });
    x += w;
  });
  return { bars, width: x + QUIET_ZONE };
}
