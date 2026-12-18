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
  | { split: false; seconds: number | null; waiting?: true }
  | { split: true; workSeconds: number; waitSeconds: number };

/**
 * The figure of a row. A step drawn as stretches of work on a bar of waiting
 * (`workSpans` not null) that waited at least a minute prints both, and they
 * add up to the step's time. With no work at all it prints the waiting alone,
 * as waiting (`waiting`). A wait step, a step that is one piece (KMW), and a
 * step with no notable waiting print the step's time alone.
 */
export function stepFigure(step: {
  kind: "work" | "wait";
  duration: { seconds: number | null };
  work: { seconds: number | null };
  wait: { seconds: number | null };
  workSpans?: unknown[] | null;
}): StepFigure {
  const work = step.work.seconds;
  const wait = step.wait.seconds;
  if (step.kind === "work" && step.workSpans != null && work != null && wait != null && wait >= NOTABLE_WAIT_SECONDS) {
    if (Math.round(work) <= 0) return { split: false, seconds: wait, waiting: true };
    return { split: true, workSeconds: work, waitSeconds: wait };
  }
  return { split: false, seconds: step.duration.seconds };
}

/**
 * Whether the passes of a row sit on a thin line, not on a bar of waiting:
 * Pakning only, when no time at all lies between its passes on the wall clock
 * (they ran beside Montage, and the time between is Montage's). The wall clock
 * decides, whichever clock the page prints: a wait outside the shifts is 0 in
 * working time, but the order still waited. Every other step keeps its bar.
 */
export function passesApart(step: {
  step: string;
  wait: { wallSeconds: number | null };
  workSpans?: unknown[] | null;
}): boolean {
  return step.step === "packing" && step.workSpans != null && !((step.wait.wallSeconds ?? 0) > 0);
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
