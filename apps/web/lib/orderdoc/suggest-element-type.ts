// A new element type suggested from one element's own position on the 3E list,
// so a user who sees an element without a proper type can add one on the spot.
// Pure: no database, no framework.

import { classifyElementType, FALLBACK_ELEMENT_TYPE, type ElementTypeRule } from "./element-types";
import { positionFor } from "./position";
import type { OrderPosition } from "./types";

/** The most fields a rule can name (as the form allows). */
const MAX_RULE_FIELDS = 20;
/** The most texts a rule condition can hold (as the form allows). */
const MAX_RULE_TEXTS = 20;
/** The longest id the form takes. */
const MAX_ID_LENGTH = 40;

export interface ElementTypeSuggestion {
  id: string;
  name: string;
  /** Texts of the rule "a field's opening contains", as printed. */
  anyOpeningContains: string[];
  /** Exact field count of the position (min and max alike), null when it has none to name. */
  minFields: number | null;
  maxFields: number | null;
  /** What the suggestion was read from, in Danish, for the dialog. */
  basis: string;
}

/**
 * True when an element shows no real type: none at all, or the fallback
 * "andet" that a position gets when no rule matches.
 */
export function needsElementType(typeId: string | null, typeName: string | null): boolean {
  return typeId == null || typeId === FALLBACK_ELEMENT_TYPE || typeName == null;
}

// A fixed field ("Fast karm", "Fast ramme") is in most elements, so it says
// little about the kind of element. Used only when nothing else is there.
const isFixed = (opening: string) => /^fast\b/i.test(opening);

/** The distinct openings of the fields, in field order, compared without case. */
function distinctOpenings(position: Pick<OrderPosition, "fields">): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const field of Array.isArray(position.fields) ? position.fields : []) {
    // Trimmed only: the classifier looks for the text inside the opening as
    // printed, so inner spaces must stay as they are for the rule to match.
    const text = typeof field?.opening === "string" ? field.opening.trim() : "";
    if (text.length === 0 || text.length > 60) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/** "skydedør" to "skydedoer": a-z, digits and single hyphens, as the id must be. */
export function slugifyElementTypeId(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/æ/g, "ae")
    .replace(/ø/g, "oe")
    .replace(/å/g, "aa")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.slice(0, MAX_ID_LENGTH).replace(/-+$/g, "");
}

/** `base`, or `base-2`, `base-3` ... when it is taken. */
function freeId(base: string, taken: ReadonlySet<string>): string {
  const root = base || "ny-type";
  if (!taken.has(root)) return root;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const id = `${root.slice(0, MAX_ID_LENGTH - suffix.length).replace(/-+$/g, "")}${suffix}`;
    if (!taken.has(id)) return id;
  }
}

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A type for the element at `position`, read from what the list shows:
 *
 *   - the openings of its fields become "a field's opening contains", the fixed
 *     ones left out when there are others, as they are in most elements;
 *   - its field count becomes both the least and the most fields;
 *   - the name is the first telling opening, with the field count when above one;
 *   - the id is the name as a slug, made unique against `existingIds`.
 *
 * Saved after the other types, the rule only catches elements that no other
 * rule took, and it always catches this one.
 */
export function suggestElementType(
  position: Pick<OrderPosition, "fields" | "label">,
  existingIds: Iterable<string> = [],
): ElementTypeSuggestion {
  const openings = distinctOpenings(position);
  const telling = openings.filter((o) => !isFixed(o));
  // The form takes at most 20 texts; the first one already matches this element.
  const any = (telling.length > 0 ? telling : openings).slice(0, MAX_RULE_TEXTS);
  const count = Array.isArray(position.fields) ? position.fields.length : 0;
  const fields = count >= 1 && count <= MAX_RULE_FIELDS ? count : null;

  const head = any[0] ? capitalise(any[0]) : count > 0 ? "Element" : "Ny elementtype";
  const name = fields != null && fields > 1 ? `${head} ${fields} fag` : head;

  const facts = [
    openings.length > 0 ? `åbning ${openings.join(", ")}` : "ingen åbning",
    count === 1 ? "1 fag" : `${count} fag`,
  ];
  return {
    id: freeId(slugifyElementTypeId(name), new Set(existingIds)),
    name,
    anyOpeningContains: any,
    minFields: fields,
    maxFields: fields,
    basis: `Forslaget er lavet ud fra pos. ${position.label} på produktionslisten: ${facts.join(", ")}.`,
  };
}

/**
 * True when the suggestion names at least one rule condition: an opening text
 * or a field count. Without one the saved type has no rule and catches
 * nothing, so the position would stay without a type.
 */
export function hasRuleCondition(s: Pick<ElementTypeSuggestion, "anyOpeningContains" | "minFields" | "maxFields">): boolean {
  return s.anyOpeningContains.length > 0 || s.minFields != null || s.maxFields != null;
}

/** The suggestion for a position, or null when there is nothing on it to build a rule from. */
function offeredSuggestion(position: OrderPosition, existingIds: readonly string[]): ElementTypeSuggestion | null {
  const suggestion = suggestElementType(position, existingIds);
  return hasRuleCondition(suggestion) ? suggestion : null;
}

/** What a view knows of a scanned element. */
export interface ElementTypeFacts {
  barcode: string;
  position: number | null;
  subPosition: number | null;
  elementTypeId: string | null;
  elementTypeName: string | null;
}

/**
 * A suggestion per barcode, for the elements that need a type and whose
 * position is on the order's list. Elements of the same position share one
 * suggestion. An element without a position on the list gets none, and so
 * does one whose position has neither openings nor fields: there is nothing
 * to read a rule from.
 */
export function suggestionsForElements(
  elements: readonly ElementTypeFacts[],
  positions: readonly OrderPosition[],
  existingIds: Iterable<string> = [],
): Map<string, ElementTypeSuggestion> {
  const ids = [...existingIds];
  const out = new Map<string, ElementTypeSuggestion>();
  const byPosition = new Map<OrderPosition, ElementTypeSuggestion | null>();
  const doc = { positions: [...positions] };
  for (const e of elements) {
    if (e.position == null || !needsElementType(e.elementTypeId, e.elementTypeName)) continue;
    const p = positionFor(doc, e.position, e.subPosition ?? 1);
    if (!p) continue;
    let suggestion = byPosition.get(p);
    if (suggestion === undefined) {
      suggestion = offeredSuggestion(p, ids);
      byPosition.set(p, suggestion);
    }
    if (suggestion) out.set(e.barcode, suggestion);
  }
  return out;
}

/**
 * A suggestion per position of the list that the configured rules give no
 * real type: no rule matches, so it would end up as the fallback "andet".
 * A position with neither openings nor fields gets none: there is nothing to
 * read a rule from. Keyed by the position itself, as a list view has it. `rules` are the
 * customer's rules in their order, as the classifier takes them.
 */
export function suggestionsForPositions(
  positions: readonly OrderPosition[],
  rules: readonly ElementTypeRule[],
  existingIds: Iterable<string> = [],
): Map<OrderPosition, ElementTypeSuggestion> {
  const ids = [...existingIds];
  const out = new Map<OrderPosition, ElementTypeSuggestion>();
  for (const p of positions) {
    if (!p || typeof p !== "object" || out.has(p)) continue;
    const typeId = classifyElementType({ fields: Array.isArray(p.fields) ? p.fields : [] }, rules);
    if (typeId !== FALLBACK_ELEMENT_TYPE) continue;
    const suggestion = offeredSuggestion(p, ids);
    if (suggestion) out.set(p, suggestion);
  }
  return out;
}
