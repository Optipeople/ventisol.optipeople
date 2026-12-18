// What the route Gantt says about deviations and time, row by row: the notes
// that point at a step, the one line of reason under its name, the marks on
// its bar, and its figure as work and waiting. Pure: the notes and steps in,
// what to print out. The component only draws it.

import type { GanttMarkInput } from "./gantt";

interface NoteInput {
  text: string;
  step: string | null;
  stretch: { kind: "work" | "wait"; startAt: string | null; endAt: string | null } | null;
}

/** A note with its place in the order's list of notes (problems first). */
export interface StepNote<N extends NoteInput = NoteInput> {
  index: number;
  note: N;
}

/** The id of a note in the "Afvigelser" section: what a row of the route links to. */
export const noteAnchor = (index: number) => `afvigelse-${index + 1}`;

/** The notes of each step, in the order of the list. A note without a step is on no row. */
export function notesByStep<N extends NoteInput>(notes: N[]): Map<string, StepNote<N>[]> {
  const by = new Map<string, StepNote<N>[]>();
  notes.forEach((note, index) => {
    if (note.step == null) return;
    const list = by.get(note.step) ?? [];
    list.push({ index, note });
    by.set(note.step, list);
  });
  return by;
}

export interface RowReason {
  /** The note the row shows and links to. */
  index: number;
  /** The note's own text, without its full stop. */
  text: string;
  /** How many more notes point at the step. */
  more: number;
}

/** The one line under the step's name: its first note (problems come first) and how many more. */
export function rowReason(stepNotes: StepNote[] | undefined): RowReason | null {
  if (!stepNotes || stepNotes.length === 0) return null;
  const [first] = stepNotes;
  return { index: first.index, text: first.note.text.replace(/\.$/, ""), more: stepNotes.length - 1 };
}

/** The stretches to mark on the step's bar: one per note that is about a stretch. */
export function stepMarks(stepNotes: StepNote[] | undefined): GanttMarkInput[] {
  return (stepNotes ?? []).flatMap(({ index, note }) =>
    note.stretch ? [{ key: index, kind: note.stretch.kind, startAt: note.stretch.startAt, endAt: note.stretch.endAt }] : []
  );
}

/** Waiting shorter than this is not printed beside the work. */
const NOTABLE_WAIT_SECONDS = 60;

export type StepFigure =
  | { split: false; seconds: number | null }
  | { split: true; workSeconds: number; waitSeconds: number };

/**
 * The figure of a row. A work step that also waited at least a minute prints
 * both, and they add up to the step's time. A wait step, and a work step with
 * no notable waiting, prints the step's time alone.
 */
export function stepFigure(step: {
  kind: "work" | "wait";
  duration: { seconds: number | null };
  work: { seconds: number | null };
  wait: { seconds: number | null };
}): StepFigure {
  const work = step.work.seconds;
  const wait = step.wait.seconds;
  if (step.kind === "work" && work != null && wait != null && wait >= NOTABLE_WAIT_SECONDS) {
    return { split: true, workSeconds: work, waitSeconds: wait };
  }
  return { split: false, seconds: step.duration.seconds };
}

/**
 * Which notes the "Afvigelser" section shows before "Vis N mere": the first
 * `shown`, and every note a row of the route links to, so the link always
 * lands on a note in view.
 */
export function notesInView(count: number, shown: number, linked: number[]): Set<number> {
  const view = new Set<number>();
  for (let i = 0; i < Math.min(count, shown); i++) view.add(i);
  for (const i of linked) if (i >= 0 && i < count) view.add(i);
  return view;
}
