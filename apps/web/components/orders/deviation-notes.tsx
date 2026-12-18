import { Tag } from "@optipeople/ui";
import { noteAnchor, notesByStep, notesInView, rowReason } from "@/lib/orders-view/route-notes";
import type { DeviationNote } from "@/lib/reports/types";

/** Notes shown before "Vis N mere". Problems come first, so they are always in view. */
const SHOWN = 6;

type Indexed = { note: DeviationNote; index: number };

function NoteList({ notes }: { notes: Indexed[] }) {
  return (
    <ul className="mt-3 space-y-2">
      {notes.map(({ note: n, index }) => (
        // The id is what a row of the route links to: the note lights up when it is the target.
        <li
          key={index}
          id={noteAnchor(index)}
          className="flex scroll-mt-24 items-start gap-2 rounded-[2px] text-[14px] leading-[21px] target:outline target:outline-2 target:outline-offset-4 target:outline-[var(--ds-grey-dark-09)]"
        >
          <Tag size="small" variant={n.severity === "problem" ? "issue" : "warning"} className="mt-[1px] shrink-0">
            {n.severity === "problem" ? "Problem" : "Hold øje"}
          </Tag>
          <span className="text-[var(--ds-grey-dark-09)]">{n.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** "Her gik det galt" / "Hold øje med" / "Ingen afvigelser", with the notes. Texts come from lib/reports. */
export function DeviationNotes({ notes, headline }: { notes: DeviationNote[]; headline: string }) {
  // The notes the route links to (one per step) are never behind "Vis N mere".
  const linked = [...notesByStep(notes).values()].flatMap((list) => rowReason(list)?.index ?? []);
  const inView = notesInView(notes.length, SHOWN, linked);
  const indexed = notes.map((note, index) => ({ note, index }));
  const first = indexed.filter((n) => inView.has(n.index));
  const rest = indexed.filter((n) => !inView.has(n.index));
  const problems = notes.filter((n) => n.severity === "problem").length;
  const tone =
    problems > 0
      ? "border-[var(--ds-tag-red-dark)] bg-[var(--ds-tag-red-light)]"
      : notes.length > 0
        ? "border-[var(--ds-tag-orange-dark)] bg-[var(--ds-tag-orange-light)]"
        : "border-[var(--ds-tag-green-dark)] bg-[var(--ds-tag-green-light)]";

  return (
    <section
      aria-label="Afvigelser"
      className={`relative overflow-hidden rounded-[var(--ds-radius-surface)] py-5 pr-6 pl-7 ${tone}`}
    >
      {/* The coloured edge: a 4px strip, cut by the rounded corners. It takes its colour from the tone. */}
      <span aria-hidden className="absolute inset-y-0 left-0 border-l-4 border-inherit" />
      <h2 className="text-[16px] font-bold leading-[22px] text-[var(--ds-grey-dark-09)]">{headline}</h2>
      {notes.length === 0 ? (
        <p className="mt-2 text-[14px] leading-[21px] text-[var(--ds-grey-dark-08)]">
          Ingen forsinkelse, intet omarbejde, ingen lange ventetider og ingen manglende scanninger.
        </p>
      ) : (
        <>
          <NoteList notes={first} />
          {rest.length > 0 && (
            <details className="mt-3">
              <summary className="cursor-pointer text-[14px] font-bold leading-[21px] text-[var(--ds-midnight-green)]">
                Vis {rest.length} mere
              </summary>
              <NoteList notes={rest} />
            </details>
          )}
        </>
      )}
    </section>
  );
}
