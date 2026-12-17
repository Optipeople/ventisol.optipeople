"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import {
  Button,
  DataTable,
  DataTableBody,
  DataTableCell,
  DataTableHead,
  DataTableHeader,
  DataTableRow,
  IconButton,
  InputList,
  Tag,
  TextField,
  TrashIcon,
  useConfirm,
} from "@optipeople/ui";
import { FloatingActionBar, Notice, SectionCard, TableFrame } from "@optipeople/ui/blocks";
import { revertBatchRulesAction, saveBatchRulesAction } from "@/app/(app)/indstillinger/actions";
import {
  BATCH_RULE_LISTS,
  BATCH_RULE_NUMBERS,
  type BatchRuleListKey,
  type BatchRuleNumberKey,
  type BatchRulesConfig,
} from "@/lib/weekplan/rules-config";
import { FieldError, FormMessage, useSettingsAction } from "./use-settings-action";

export type BatchRulesHistoryRow = {
  id: string;
  /** Formatted on the server. */
  when: string;
  who: string;
  note: string | null;
  /** Danish, one line each: what changed from the version before. */
  changes: string[];
  valid: boolean;
};

type ListKey = Exclude<BatchRuleListKey, "bigCustomers" | "sequence">;
type Lists = Record<ListKey, string[]>;
type Category = BatchRulesConfig["sequence"][number];

const LIST_KEYS: ListKey[] = [
  "systems.danline",
  "systems.sv",
  "systems.softlineIndustri",
  "colours.white",
  "colours.grey",
];

const listDef = (key: string) => BATCH_RULE_LISTS.find((d) => d.key === key)!;

const numbersOf = (config: BatchRulesConfig) =>
  Object.fromEntries(BATCH_RULE_NUMBERS.map((d) => [d.key, String(config[d.key])])) as Record<
    BatchRuleNumberKey,
    string
  >;

const listsOf = (config: BatchRulesConfig): Lists => ({
  "systems.danline": [...config.systems.danline],
  "systems.sv": [...config.systems.sv],
  "systems.softlineIndustri": [...config.systems.softlineIndustri],
  "colours.white": [...config.colours.white],
  "colours.grey": [...config.colours.grey],
});

/** A typed number as a number; anything else as the text, for the server to refuse in Danish. */
const toNumber = (text: string): number | string => (/^\s*-?\d+\s*$/.test(text) ? Number(text) : text);

function compiles(source: string): boolean {
  try {
    new RegExp(source, "i");
    return true;
  } catch {
    return false;
  }
}

const muted = "text-[13px] leading-[19px] text-[var(--ds-grey-medium-05)]";

export function BatchRulesEditor({
  config,
  versionId,
  source,
  canEdit,
  history,
}: {
  config: BatchRulesConfig;
  versionId: string | null;
  source: "stored" | "default" | "invalid";
  canEdit: boolean;
  history: BatchRulesHistoryRow[];
}) {
  const [numbers, setNumbers] = useState(() => numbersOf(config));
  const [customers, setCustomers] = useState(() => config.bigCustomers.map((c) => ({ ...c })));
  const [sequence, setSequence] = useState<Category[]>(() => [...config.sequence]);
  const [lists, setLists] = useState<Lists>(() => listsOf(config));
  const [note, setNote] = useState("");
  const save = useSettingsAction({ okText: "Batchreglerne er gemt." });
  const restore = useSettingsAction({ okText: "Versionen gælder igen." });
  const confirm = useConfirm();
  const { pending, result, fieldErrors } = save;
  const busy = pending || restore.pending;
  const disabled = !canEdit || busy;

  const draft = {
    ...Object.fromEntries(BATCH_RULE_NUMBERS.map((d) => [d.key, toNumber(numbers[d.key])])),
    bigCustomers: customers,
    sequence,
    systems: {
      danline: lists["systems.danline"],
      sv: lists["systems.sv"],
      softlineIndustri: lists["systems.softlineIndustri"],
    },
    colours: { white: lists["colours.white"], grey: lists["colours.grey"] },
  };
  const dirty = JSON.stringify(draft) !== JSON.stringify(config);

  function edited() {
    save.clear();
  }

  function reset() {
    save.clear();
    setNumbers(numbersOf(config));
    setCustomers(config.bigCustomers.map((c) => ({ ...c })));
    setSequence([...config.sequence]);
    setLists(listsOf(config));
    setNote("");
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canEdit || !dirty) return;
    // The page remounts with the new version once it is saved.
    save.run(() => saveBatchRulesAction({ config: draft, note, baseVersionId: versionId }));
  }

  async function revert(row: BatchRulesHistoryRow) {
    const yes = await confirm({
      title: `Gendan version ${row.id}?`,
      description: `Reglerne bliver som efter version ${row.id} (${row.when}). Det gemmes som en ny version, så intet går tabt.${dirty ? " Dine ændringer, der ikke er gemt, forsvinder." : ""}`,
      confirmLabel: "Gendan",
    });
    if (yes) restore.run(() => revertBatchRulesAction(row.id));
  }

  /** The messages of a field and of its entries ("systems.sv", "systems.sv.2"). */
  function listErrors(key: string, items: readonly string[]): string[] {
    return Object.entries(fieldErrors)
      .filter(([k]) => k === key || k.startsWith(`${key}.`))
      .map(([k, message]) => {
        const index = Number(k.slice(key.length + 1));
        return k === key || Number.isNaN(index) ? message : `"${items[index] ?? ""}": ${message}`;
      });
  }

  function patternList(key: ListKey) {
    const def = listDef(key);
    const items = lists[key];
    const words = def.kind === "words";
    return (
      <div key={key} className="grid gap-x-6 gap-y-3 border-b border-[var(--ds-grey-light-02)] px-6 py-5 last:border-b-0 sm:grid-cols-[1fr_340px]">
        <div className="min-w-0">
          <h3 className="text-[14px] font-bold leading-[21px] text-[var(--ds-grey-dark-09)]">{def.label}</h3>
          <p className={muted}>{def.help}</p>
        </div>
        <div>
          {canEdit ? (
            <InputList
              items={items}
              disabled={disabled}
              addLabel="Tilføj"
              placeholder={words ? "Ord" : "Mønster"}
              validate={(value) => {
                if (items.some((x) => x.toLocaleLowerCase("da") === value.toLocaleLowerCase("da"))) {
                  return "Står allerede på listen.";
                }
                if (words && value.includes("/")) return 'Et ord må ikke indeholde "/".';
                if (!words && !compiles(value)) return "Mønsteret er ikke et gyldigt regulært udtryk.";
                return null;
              }}
              onAdd={(value) => {
                edited();
                setLists((l) => ({ ...l, [key]: [...l[key], value] }));
              }}
              onRemove={(index) => {
                edited();
                setLists((l) => ({ ...l, [key]: l[key].filter((_, i) => i !== index) }));
              }}
            />
          ) : (
            <div className="flex flex-wrap gap-2">
              {items.map((item) => (
                <Tag key={item} size="small">
                  {item}
                </Tag>
              ))}
            </div>
          )}
          {listErrors(key, items).map((message) => (
            <FieldError key={message} message={message} />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <Notice tone="info">
        Reglerne bestemmer <Link href="/ugeplan" className="underline">Batchforslag på Ugeplan</Link>. En
        ændring gælder med det samme. Du kan også ændre dem ved at spørge AI-chatten.
        {!canEdit && " Du kan se reglerne, men ikke ændre dem."}
      </Notice>
      {source === "invalid" && (
        <Notice tone="warning">De gemte regler kunne ikke læses. Standardreglerne gælder, indtil der gemmes nye.</Notice>
      )}
      {restore.result && !restore.result.ok && <FormMessage result={restore.result} />}

      <form onSubmit={submit} noValidate className="flex flex-col gap-6">
        <SectionCard title="Tal" description="Grænserne for en batch og en dag i forslaget." bodyClassName="p-0">
          <ul>
            {BATCH_RULE_NUMBERS.map((d) => {
              const error = fieldErrors[d.key];
              const helpId = `batchrule-${d.key}-help`;
              return (
                <li
                  key={d.key}
                  className="grid gap-x-6 gap-y-3 border-b border-[var(--ds-grey-light-02)] px-6 py-5 last:border-b-0 sm:grid-cols-[1fr_230px]"
                >
                  <div className="min-w-0">
                    <label
                      htmlFor={`batchrule-${d.key}`}
                      className="text-[14px] font-bold leading-[21px] text-[var(--ds-grey-dark-09)]"
                    >
                      {d.label}
                    </label>
                    <p id={helpId} className={muted}>
                      {d.help}
                    </p>
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <div className="w-[110px] shrink-0">
                        <TextField
                          id={`batchrule-${d.key}`}
                          inputMode="numeric"
                          autoComplete="off"
                          value={numbers[d.key]}
                          readOnly={!canEdit}
                          disabled={busy}
                          onChange={(e) => {
                            edited();
                            setNumbers((n) => ({ ...n, [d.key]: e.target.value }));
                          }}
                          validation={error ? "error" : "none"}
                          aria-invalid={Boolean(error)}
                          aria-describedby={helpId}
                        />
                      </div>
                      <span className="text-[14px] leading-[21px] text-[var(--ds-grey-dark-09)]">{d.unit}</span>
                    </div>
                    <FieldError message={error} />
                    <p className="mt-1 text-[12px] leading-[17px] text-[var(--ds-grey-medium-05)]">
                      {d.min} til {d.max}.
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        </SectionCard>

        <SectionCard
          title="Storkunder"
          description={listDef("bigCustomers").help}
          action={
            canEdit ? (
              <Button
                variant="secondary"
                size="compact"
                disabled={disabled}
                onClick={() => {
                  edited();
                  setCustomers((c) => [...c, { name: "", match: "" }]);
                }}
              >
                Tilføj storkunde
              </Button>
            ) : undefined
          }
        >
          {fieldErrors.bigCustomers && <FieldError message={fieldErrors.bigCustomers} />}
          {customers.length === 0 ? (
            <p className={muted}>Ingen storkunder.</p>
          ) : (
            <ul className="flex flex-col gap-4">
              {customers.map((c, i) => (
                <li key={i} className="grid items-start gap-3 sm:grid-cols-[1fr_1.4fr_auto]">
                  <div>
                    <TextField
                      label="Navn"
                      value={c.name}
                      readOnly={!canEdit}
                      disabled={busy}
                      onChange={(e) => {
                        edited();
                        setCustomers((list) => list.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)));
                      }}
                      validation={fieldErrors[`bigCustomers.${i}.name`] ? "error" : "none"}
                    />
                    <FieldError message={fieldErrors[`bigCustomers.${i}.name`]} />
                  </div>
                  <div>
                    <TextField
                      label="Mønster i kundenavnet"
                      value={c.match}
                      readOnly={!canEdit}
                      disabled={busy}
                      className="font-mono"
                      onChange={(e) => {
                        edited();
                        setCustomers((list) => list.map((x, j) => (j === i ? { ...x, match: e.target.value } : x)));
                      }}
                      validation={fieldErrors[`bigCustomers.${i}.match`] ? "error" : "none"}
                    />
                    <FieldError message={fieldErrors[`bigCustomers.${i}.match`]} />
                  </div>
                  {canEdit && (
                    <IconButton
                      aria-label={`Fjern ${c.name || "storkunden"}`}
                      className="sm:mt-[25px]"
                      disabled={disabled}
                      onClick={() => {
                        edited();
                        setCustomers((list) => list.filter((_, j) => j !== i));
                      }}
                    >
                      <TrashIcon size={14} />
                    </IconButton>
                  )}
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard title="Rækkefølge" description={listDef("sequence").help}>
          <ol className="flex max-w-[420px] flex-col gap-2">
            {sequence.map((category, i) => (
              <li
                key={category}
                className="flex items-center gap-3 rounded-[4px] border border-[var(--ds-grey-light-02)] px-3 py-1"
              >
                <span className="w-5 text-right tabular-nums text-[var(--ds-grey-medium-05)]">{i + 1}.</span>
                <span className="flex-1 text-[14px] leading-[21px]">{category}</span>
                {canEdit && (
                  <>
                    <IconButton
                      aria-label={`Flyt ${category} op`}
                      disabled={disabled || i === 0}
                      onClick={() => {
                        edited();
                        setSequence((s) => {
                          const next = [...s];
                          [next[i - 1], next[i]] = [next[i], next[i - 1]];
                          return next;
                        });
                      }}
                    >
                      <ArrowUp size={16} />
                    </IconButton>
                    <IconButton
                      aria-label={`Flyt ${category} ned`}
                      disabled={disabled || i === sequence.length - 1}
                      onClick={() => {
                        edited();
                        setSequence((s) => {
                          const next = [...s];
                          [next[i], next[i + 1]] = [next[i + 1], next[i]];
                          return next;
                        });
                      }}
                    >
                      <ArrowDown size={16} />
                    </IconButton>
                  </>
                )}
              </li>
            ))}
          </ol>
          <FieldError message={fieldErrors.sequence} />
        </SectionCard>

        <SectionCard
          title="Systemer"
          description="Mønstre (regulære udtryk, store og små bogstaver er ens), der læser systemet. Den første gruppe, der passer, vinder."
          bodyClassName="p-0"
        >
          {LIST_KEYS.filter((k) => k.startsWith("systems.")).map(patternList)}
        </SectionCard>

        <SectionCard title="Farver" description="Ord, ikke mønstre, der læser karmfarven." bodyClassName="p-0">
          {LIST_KEYS.filter((k) => k.startsWith("colours.")).map(patternList)}
        </SectionCard>

        {fieldErrors.form && <FieldError message={fieldErrors.form} />}

        {canEdit && (
          <FloatingActionBar open={dirty || (result !== null && !result.ok)} position="bottom" message="Ændringer, der ikke er gemt">
            <div className="w-[260px]">
              <TextField
                aria-label="Note til ændringen (valgfri)"
                placeholder="Note (valgfri)"
                size="small"
                maxLength={500}
                value={note}
                disabled={busy}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>
            <Button type="submit" size="compact" disabled={busy || !dirty}>
              {pending ? "Gemmer…" : "Gem regler"}
            </Button>
            <Button variant="secondary" size="compact" disabled={busy} onClick={reset}>
              Fortryd
            </Button>
            {result && !result.ok && (
              <p role="alert" className="w-full text-center text-[13px] leading-[19px] text-[var(--ds-red)]">
                {result.error}
              </p>
            )}
          </FloatingActionBar>
        )}
      </form>

      <SectionCard
        title="Historik"
        description="Hver gemt ændring er en version, også dem fra AI-chatten. Gendan gemmer en ældre versions regler som en ny version."
        bodyClassName="p-0"
      >
        <TableFrame className="rounded-t-none rounded-b-[calc(var(--ds-radius-surface)-1px)] border-0 shadow-none">
          <DataTable>
            <DataTableHead>
              <DataTableHeader className="w-[70px]">Version</DataTableHeader>
              <DataTableHeader className="w-[150px]">Tidspunkt</DataTableHeader>
              <DataTableHeader>Af</DataTableHeader>
              <DataTableHeader>Ændringer</DataTableHeader>
              <DataTableHeader>Note</DataTableHeader>
              <DataTableHeader>
                <span className="sr-only">Handlinger</span>
              </DataTableHeader>
            </DataTableHead>
            <DataTableBody>
              {history.map((row, i) => (
                <DataTableRow key={row.id}>
                  <DataTableCell className="tabular-nums">{row.id}</DataTableCell>
                  <DataTableCell className="whitespace-nowrap">{row.when}</DataTableCell>
                  <DataTableCell>{row.who}</DataTableCell>
                  <DataTableCell>
                    <ul className="flex flex-col gap-[2px]">
                      {row.changes.map((text, j) => (
                        <li key={j}>{text}</li>
                      ))}
                    </ul>
                  </DataTableCell>
                  <DataTableCell className="text-[var(--ds-grey-medium-05)]">{row.note ?? ""}</DataTableCell>
                  <DataTableCell align="right">
                    {i === 0 && versionId === row.id ? (
                      <Tag size="small" variant="positive">
                        Gælder nu
                      </Tag>
                    ) : canEdit && row.valid ? (
                      <Button variant="ghost" size="pill" disabled={busy} onClick={() => void revert(row)}>
                        Gendan<span className="sr-only"> version {row.id}</span>
                      </Button>
                    ) : null}
                  </DataTableCell>
                </DataTableRow>
              ))}
            </DataTableBody>
          </DataTable>
        </TableFrame>
      </SectionCard>
    </div>
  );
}
