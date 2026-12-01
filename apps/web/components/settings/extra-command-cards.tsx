"use client";

import { useState, type FormEvent } from "react";
import { Button, TextField } from "@optipeople/ui";
import { Notice, SectionCard } from "@optipeople/ui/blocks";
import { addExtraBarcodeAction, removeExtraBarcodeAction } from "@/app/(app)/indstillinger/actions";
import { EXTRA_MAX_LENGTH, extraCard, extraCodeError, extraSheets, type CardSheet } from "@/lib/barcode/command-cards";
import type { ExtraBarcode } from "@/lib/barcode/extra-barcodes";
import { CommandCardSheets } from "./command-cards";
import { FieldError, FormMessage, useSettingsAction } from "./use-settings-action";

// Extra codes printed after the command cards, three a sheet: test codes,
// element numbers, anything Code 128 can carry. They are kept in the
// OptiCloud list VentisolBarcodes, so everyone sees the same ones.

export function CommandCardsWithExtras({
  sheets,
  emptyText,
  codes,
  loadError,
}: {
  sheets: CardSheet[];
  emptyText: string | null;
  codes: ExtraBarcode[];
  /** Why the codes could not be read from OptiCloud, or null. */
  loadError: string | null;
}) {
  const [payload, setPayload] = useState("");
  const [word, setWord] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const { pending, result, run, clear, fieldErrors } = useSettingsAction();

  const add = (e: FormEvent) => {
    e.preventDefault();
    clear();
    const problem = extraCodeError(payload.trim());
    setLocalError(problem);
    if (problem) return;
    run(
      () => addExtraBarcodeAction(payload, word),
      () => {
        setPayload("");
        setWord("");
      }
    );
  };

  const payloadError = localError ?? fieldErrors.payload;
  const extras = codes.map((c) => extraCard(c.payload, c.word));

  return (
    <>
      <SectionCard
        className="print:hidden"
        title="Flere stregkoder"
        description="Tilføj egne stregkoder, for eksempel testkoder eller elementnumre. De udskrives efter kommandokortene, tre på et ark. De gemmes i OptiCloud-listen VentisolBarcodes, så alle ser de samme."
      >
        {loadError ? (
          <Notice tone="error">{loadError}</Notice>
        ) : (
          <form onSubmit={add} className="flex flex-wrap items-start gap-3">
            <div className="min-w-[220px] flex-1">
              <TextField
                label="Stregkode"
                placeholder="for eksempel 058556050103"
                value={payload}
                onChange={(e) => {
                  setPayload(e.target.value);
                  setLocalError(null);
                }}
                maxLength={EXTRA_MAX_LENGTH}
                autoCapitalize="none"
                spellCheck={false}
                disabled={pending}
                validation={payloadError ? "error" : "none"}
                aria-invalid={Boolean(payloadError)}
              />
              <FieldError message={payloadError} />
            </div>
            <div className="min-w-[220px] flex-1">
              <TextField
                label="Tekst på kortet (valgfrit)"
                placeholder="ellers stregkoden"
                value={word}
                onChange={(e) => setWord(e.target.value)}
                maxLength={EXTRA_MAX_LENGTH}
                disabled={pending}
              />
            </div>
            <div className="pt-[22px]">
              <Button type="submit" variant="secondary" disabled={pending}>
                Tilføj
              </Button>
            </div>
          </form>
        )}
        {!payloadError && <FormMessage result={result} className="mt-3" />}
        {codes.length > 0 && (
          <ul className="mt-4 flex flex-col gap-2">
            {codes.map((code) => (
              <li key={code.id} className="flex items-center justify-between gap-3 text-[14px]">
                <span>
                  <span className="font-semibold">{code.word || code.payload}</span>
                  {code.word && code.word !== code.payload && (
                    <span className="ml-2 font-mono text-[var(--ds-grey-medium-05)]">{code.payload}</span>
                  )}
                </span>
                <Button
                  variant="secondary"
                  disabled={pending}
                  onClick={() => {
                    clear();
                    run(() => removeExtraBarcodeAction(code.id, code.payload));
                  }}
                >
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
