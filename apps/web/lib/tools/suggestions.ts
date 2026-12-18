// The questions offered in an empty chat. Users mostly look an order up by
// its number, so the three order questions come first (the dock shows only
// those three). They name a real order in progress (example-order.ts); with
// none in progress they hold ORDER_PLACEHOLDER instead. Each one is answered
// by a chat tool: order_status for where it is, when it is ready, what is
// missing and what is on pause; order_route for where it waited and why.
//
// A suggestion is not sent: it goes into the field, with editRange selected,
// so typing the order number replaces the example.

export const ORDER_PLACEHOLDER = "[nr.]";

const ORDER_SUGGESTIONS = [
  (no: string) => `Hvor er ordrenummer ${no}, og hvornår er den klar til afsendelse?`,
  (no: string) => `Hvor mange elementer mangler på ordrenummer ${no}, og er noget på pause?`,
  (no: string) => `Hvor har ordrenummer ${no} ventet, og var der afvigelser på ruten?`,
];

const OTHER_SUGGESTIONS = [
  "Hvor venter ordrerne mest i denne uge?",
  "Holder kalkulen pr. elementtype?",
  "Passer næste uges batches ind?",
  "Hvor mange skal stå ved montagen?",
  "Hvad skal ledelsen vide i dag?",
];

export function suggestions(orderNo: number | null): string[] {
  const no = orderNo == null ? ORDER_PLACEHOLDER : String(orderNo);
  return [...ORDER_SUGGESTIONS.map((q) => q(no)), ...OTHER_SUGGESTIONS];
}

/**
 * The part of a suggestion to select in the field, as [start, end]: the order
 * placeholder, else the first number, else an empty range at the end.
 */
export function editRange(text: string): [number, number] {
  const at = text.indexOf(ORDER_PLACEHOLDER);
  if (at >= 0) return [at, at + ORDER_PLACEHOLDER.length];
  const number = /\d+/.exec(text);
  return number ? [number.index, number.index + number[0].length] : [text.length, text.length];
}
