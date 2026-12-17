"use client";

// Manual order events: "Markér som pakket", "Annullér" and "Flyt position",
// each confirmed in a dialog with an optional note, and the badges of the
// standing ones with their undo. On the order list as a row menu
// (OrderManualMenu) and badges (ManualBadges); on the order page as buttons
// (OrderManualPanel). The actions are in app/(app)/ordrer/actions.ts.

import { useState } from "react";
import {
  Button,
  ConfirmProvider,
  Modal,
  RowMenu,
  Select,
  Tag,
  Textarea,
  useConfirm,
  type RowMenuAction,
} from "@optipeople/ui";
import { setManualEventAction, undoManualEventAction } from "@/app/(app)/ordrer/actions";
import { FieldError, FormMessage, useSettingsAction } from "@/components/settings/use-settings-action";
import { formatDayTime } from "@/lib/reports/format";
import {
  MANUAL_ACTIONS,
  MANUAL_BADGES,
  MANUAL_NOTE_MAX,
  type ManualEventKind,
  type ManualEventView,
  type MoveTarget,
  type OrderManualState,
} from "@/lib/manual-events/labels";

/** The order's status as the lists know it. */
export type ManualOrderStatus = "not_started" | "in_progress" | "packed" | "cancelled";

const DESCRIPTIONS: Record<ManualEventKind, string> = {
  packed:
    "Ordren tæller som pakket (100 %) og forsvinder fra Fastlåste ordrer. Scanningerne ændres ikke, og markeringen kan fortrydes.",
  cancelled:
    "Ordren forsvinder fra Fastlåste ordrer og ugens produktion og tæller ikke som produceret. Scanningerne ændres ikke, og markeringen kan fortrydes.",
  moved:
    "Ordren står ved den valgte position fra nu, som om den var scannet ind der. Næste rigtige scanning tager over. Scanningerne ændres ikke.",
};

// Clicks in the dialog (a portal) bubble through React to a clickable row.
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

/** "Station 70, 17.12. 10:05 af Anna. Note: ..." */
function detail(e: ManualEventView): string {
  const who = e.createdByName ? ` af ${e.createdByName}` : "";
  const note = e.note ? `. Note: ${e.note}` : "";
  return `${e.targetLabel ? `${e.targetLabel}, ` : ""}${formatDayTime(e.createdAt)}${who}${note}`;
}

const describe = (e: ManualEventView) => `${MANUAL_BADGES[e.kind]}: ${detail(e)}`;

/** Which actions an order offers: packed and cancelled when no mark stands, move while it is not done. */
function offered(status: ManualOrderStatus, state: OrderManualState): ManualEventKind[] {
  if (state.status) return [];
  const kinds: ManualEventKind[] = [];
  if (status !== "packed" && status !== "cancelled") kinds.push("packed", "moved");
  if (status !== "cancelled") kinds.push("cancelled");
  return kinds;
}

function ActionDialog({
  orderNo,
  kind,
  targets,
  onClose,
}: {
  orderNo: number;
  kind: ManualEventKind;
  targets: ReadonlyArray<MoveTarget>;
  onClose: () => void;
}) {
  const [target, setTarget] = useState("");
  const [note, setNote] = useState("");
  const { pending, result, run, fieldErrors } = useSettingsAction({ okText: `${MANUAL_ACTIONS[kind]}: gemt.` });
  const noTarget = kind === "moved" && target === "";

  return (
    <Modal
      open
      onClose={onClose}
      title={`${MANUAL_ACTIONS[kind]}: ordre ${orderNo}`}
      footer={
        <>
          <Button variant="secondary" size="compact" onClick={onClose} disabled={pending}>
            Annuller
          </Button>
          <Button
            variant={kind === "cancelled" ? "destructive" : "primary"}
            size="compact"
            disabled={pending || noTarget}
            onClick={() =>
              run(
                () => setManualEventAction(orderNo, kind, kind === "moved" ? target : null, note.trim() || null),
                onClose
              )
            }
          >
            {pending ? "Gemmer…" : MANUAL_ACTIONS[kind]}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3" onClick={stop} onKeyDown={stop}>
        <p className="text-[14px] leading-[21px]">{DESCRIPTIONS[kind]}</p>
        {kind === "moved" && (
          <Select
            label="Ny position"
            value={target}
            onValueChange={setTarget}
            placeholder="Vælg station eller trin"
            items={targets.map((t) => ({ value: t.value, label: t.label }))}
          />
        )}
        <Textarea
          label="Note (valgfri)"
          value={note}
          maxLength={MANUAL_NOTE_MAX}
          rows={3}
          onChange={(e) => setNote(e.target.value)}
        />
        <FieldError message={fieldErrors.note} />
        <FormMessage result={result} />
      </div>
    </Modal>
  );
}

function useUndo() {
  const confirm = useConfirm();
  const { pending, result, run } = useSettingsAction({ okText: "Markeringen er fjernet." });
  const undo = async (e: ManualEventView) => {
    const yes = await confirm({
      title: `Fortryd "${MANUAL_BADGES[e.kind]}"?`,
      description: "Ordren regnes igen kun ud fra scanningerne og maskindata. Markeringen bliver gemt i historikken.",
      confirmLabel: "Fortryd",
    });
    if (yes) run(() => undoManualEventAction(e.id));
  };
  return { pending, result, undo };
}

/** The badges of the standing manual events, with their details as a tooltip. */
export function ManualBadges({ state }: { state: OrderManualState }) {
  const shown = [state.status, state.move].filter((e): e is ManualEventView => e != null);
  if (shown.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {shown.map((e) => (
        <Tag key={e.id} size="small" variant={e.kind === "cancelled" ? "issue" : "warning"} title={describe(e)}>
          {e.kind === "moved" ? "manuelt" : MANUAL_BADGES[e.kind]}
        </Tag>
      ))}
    </span>
  );
}

function MenuInner({
  orderNo,
  status,
  state,
  targets,
}: {
  orderNo: number;
  status: ManualOrderStatus;
  state: OrderManualState;
  targets: ReadonlyArray<MoveTarget>;
}) {
  const [open, setOpen] = useState<ManualEventKind | null>(null);
  const { pending, undo } = useUndo();
  const actions: RowMenuAction[] = [
    ...offered(status, state).map((k) => ({ id: k, label: MANUAL_ACTIONS[k], danger: k === "cancelled" })),
    ...(state.status ? [{ id: `undo:${state.status.id}`, label: `Fortryd "${MANUAL_BADGES[state.status.kind]}"` }] : []),
    ...(state.move ? [{ id: `undo:${state.move.id}`, label: "Fortryd flytning" }] : []),
  ];
  if (actions.length === 0) return null;
  return (
    <span onClick={stop} onKeyDown={stop}>
      <RowMenu
        label={`Ret ordre ${orderNo}`}
        disabled={pending}
        actions={actions}
        onAction={(id) => {
          if (id.startsWith("undo:")) {
            const e = [state.status, state.move].find((x) => x?.id === id.slice(5));
            if (e) void undo(e);
          } else setOpen(id as ManualEventKind);
        }}
      />
      {open && <ActionDialog orderNo={orderNo} kind={open} targets={targets} onClose={() => setOpen(null)} />}
    </span>
  );
}

/** The three dot menu of one row of the order list. */
export function OrderManualMenu(props: {
  orderNo: number;
  status: ManualOrderStatus;
  state: OrderManualState;
  targets: ReadonlyArray<MoveTarget>;
}) {
  return (
    <ConfirmProvider>
      <MenuInner {...props} />
    </ConfirmProvider>
  );
}

function PanelInner({
  orderNo,
  status,
  state,
  targets,
  canEdit,
}: {
  orderNo: number;
  status: ManualOrderStatus;
  state: OrderManualState;
  targets: ReadonlyArray<MoveTarget>;
  canEdit: boolean;
}) {
  const [open, setOpen] = useState<ManualEventKind | null>(null);
  const { pending, result, undo } = useUndo();
  const standing = [state.status, state.move].filter((e): e is ManualEventView => e != null);
  const kinds = canEdit ? offered(status, state) : [];
  if (standing.length === 0 && kinds.length === 0) return null;
  return (
    <div className="flex flex-col gap-2" data-print-hidden="">
      {standing.map((e) => (
        <div key={e.id} className="flex flex-wrap items-center gap-2 text-[14px] leading-[21px]">
          <Tag size="small" variant={e.kind === "cancelled" ? "issue" : "warning"}>
            {MANUAL_BADGES[e.kind]}
          </Tag>
          <span>{detail(e)}</span>
          {canEdit && (
            <Button variant="secondary" size="compact" disabled={pending} onClick={() => void undo(e)}>
              Fortryd
            </Button>
          )}
        </div>
      ))}
      {kinds.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {kinds.map((k) => (
            <Button
              key={k}
              variant={k === "cancelled" ? "ghostDanger" : "secondary"}
              size="compact"
              onClick={() => setOpen(k)}
            >
              {MANUAL_ACTIONS[k]}
            </Button>
          ))}
        </div>
      )}
      <FormMessage result={result} />
      {open && <ActionDialog orderNo={orderNo} kind={open} targets={targets} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** The order page: the standing marks with undo, and the buttons. */
export function OrderManualPanel(props: {
  orderNo: number;
  status: ManualOrderStatus;
  state: OrderManualState;
  targets: ReadonlyArray<MoveTarget>;
  canEdit: boolean;
}) {
  return (
    <ConfirmProvider>
      <PanelInner {...props} />
    </ConfirmProvider>
  );
}
