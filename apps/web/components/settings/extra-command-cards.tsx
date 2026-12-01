"use client";

import { useMemo, useState, useSyncExternalStore, type FormEvent } from "react";
import { Button, TextField } from "@optipeople/ui";
import { SectionCard } from "@optipeople/ui/blocks";
import {
  EXTRA_MAX_LENGTH,
  extraCard,
  extraCodeError,
  extraSheets,
  type CardSheet,
  type CommandCard,
} from "@/lib/barcode/command-cards";
import { CommandCardSheets } from "./command-cards";

// Extra codes typed on the page and printed after the command cards, three a
// sheet: test codes, element numbers, anything Code 128 can carry. They are
// kept in this browser only, so they are there again next time.

const STORAGE_KEY = "kommandokort.ekstra";

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function readRaw(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? "[]";
  } catch {
    return memory;
  }
}

/** What was saved, kept here too for a browser that will not store it. */
let memory = "[]";

function parse(raw: string): CommandCard[] {
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .filter((c): c is { payload: string; word: string } => typeof c?.payload === "string" && typeof c?.word === "string")
      .filter((c) => extraCodeError(c.payload) === null)
      .map((c) => extraCard(c.payload, c.word));
  } catch {
    return [];
  }
}

function save(cards: CommandCard[]) {
  memory = JSON.stringify(cards.map(({ payload, word }) => ({ payload, word })));
  try {
    window.localStorage.setItem(STORAGE_KEY, memory);
  } catch {
    // Not stored: kept in memory until the page is left.
  }
  listeners.forEach((l) => l());
}

export function CommandCardsWithExtras({ sheets, emptyText }: { sheets: CardSheet[]; emptyText: string | null }) {
  const raw = useSyncExternalStore(subscribe, readRaw, () => "[]");
  const extras = useMemo(() => parse(raw), [raw]);
  const [payload, setPayload] = useState("");
  const [word, setWord] = useState("");
  const [error, setError] = useState<string | null>(null);

  const update = save;

  const add = (e: FormEvent) => {
    e.preventDefault();
    const problem = extraCodeError(payload);
    if (problem) {
      setError(problem);
      return;
    }
    update([...extras, extraCard(payload, word)]);
    setPayload("");
    setWord("");
    setError(null);
  };

  return (
    <>
      <SectionCard
        className="print:hidden"
        title="Flere stregkoder"
        description="Tilføj egne stregkoder, for eksempel testkoder eller elementnumre. De udskrives efter kommandokortene, tre på et ark, og gemmes kun i denne browser."
      >
        <form onSubmit={add} className="flex flex-wrap items-end gap-3">
          <div className="min-w-[220px] flex-1">
            <TextField
              label="Stregkode"
              placeholder="for eksempel 058556050103"
              value={payload}
              onChange={(e) => {
                setPayload(e.target.value);
                setError(null);
              }}
              maxLength={EXTRA_MAX_LENGTH}
              autoCapitalize="none"
              spellCheck={false}
              validation={error ? "error" : "none"}
              aria-invalid={Boolean(error)}
            />
          </div>
          <div className="min-w-[220px] flex-1">
            <TextField
              label="Tekst på kortet (valgfrit)"
              placeholder="ellers stregkoden"
              value={word}
              onChange={(e) => setWord(e.target.value)}
              maxLength={40}
            />
          </div>
          <Button type="submit" variant="secondary">
            Tilføj
          </Button>
        </form>
        {error && <p className="mt-2 text-[13px] text-[var(--ds-red-dark)]">{error}</p>}
        {extras.length > 0 && (
          <ul className="mt-4 flex flex-col gap-2">
            {extras.map((card, i) => (
              <li key={`${i}-${card.payload}`} className="flex items-center justify-between gap-3 text-[14px]">
                <span>
                  <span className="font-semibold">{card.word}</span>
                  {card.word !== card.payload && (
                    <span className="ml-2 font-mono text-[var(--ds-grey-medium-05)]">{card.payload}</span>
                  )}
                </span>
                <Button variant="secondary" onClick={() => update(extras.filter((_, j) => j !== i))}>
                  Fjern
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
      {emptyText && <p className="text-[14px] print:hidden">{emptyText}</p>}
      {sheets.length + extras.length > 0 && <CommandCardSheets sheets={[...sheets, ...extraSheets(extras)]} />}
    </>
  );
}
