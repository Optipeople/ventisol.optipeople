import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { EmptyState, KpiRow, KpiTile, PageHeader, PageShell, SectionTitle } from "@optipeople/ui/blocks";
import { DeliveryStatusTag } from "@/components/orders/delivery-status-tag";
import { DeviationNotes } from "@/components/orders/deviation-notes";
import { OrderManualPanel, type ManualOrderStatus } from "@/components/orders/manual-actions";
import { type AddPositionType, OrderDocuments } from "@/components/orders/order-documents";
import { type AddElementType, ElementsTable, PassesTable } from "@/components/orders/order-tables";
import { PackingListPanel } from "@/components/orders/packing-list";
import { PartPathsTable } from "@/components/orders/part-paths";
import { RouteGantt, StepsTable } from "@/components/orders/route-gantt";
import { requireCapability } from "@/lib/auth";
import type { Claims } from "@/lib/db";
import { getManualStates, listMoveTargets, NO_MANUAL_STATE } from "@/lib/manual-events";
import type { ElementTypeRule } from "@/lib/orderdoc/element-types";
import { suggestionsForElements, suggestionsForPositions } from "@/lib/orderdoc/suggest-element-type";
import { orderLists, pickDocument } from "@/lib/orders-view/documents";
import { packingList } from "@/lib/orders-view/packing";
import { CLOCK_LABELS, ordersHref } from "@/lib/orders-view/params";
import { can } from "@/lib/portal/roles";
import {
  formatCount,
  formatDayTime,
  formatDuration,
  formatForecast,
  formatNumber,
  getOrderDetail,
  getOrderDocuments,
  NO_DATA,
  restSeconds,
  type Clock,
  type OrderDocumentInfo,
  type OrderElement,
  type OrderHeader,
} from "@/lib/reports";
import type { OrderPosition } from "@/lib/orderdoc/types";
import { activeElementTypeRules, listElementTypes } from "@/lib/settings/element-types";
import { requestTime } from "@/lib/time";

type Params = Promise<{ orderNo: string }>;
type Search = Promise<Record<string, string | string[] | undefined>>;

const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : Array.isArray(v) ? v[0] : undefined);

function parseOrderNo(raw: string): number | null {
  if (!/^\d{1,10}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 2_147_483_647 ? n : null;
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { orderNo } = await params;
  return { title: `Ordre ${orderNo}` };
}

export default async function OrderPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  const { orderNo: raw } = await params;
  const search = await searchParams;
  const clockParam = one(search.clock);
  const clock: Clock | undefined = clockParam === "working" || clockParam === "wall" ? clockParam : undefined;
  const wantedDoc = one(search.doc);

  const self = (doc?: string) => {
    const qs = new URLSearchParams();
    if (clock) qs.set("clock", clock);
    if (doc) qs.set("doc", doc);
    return qs.size ? `/ordre/${raw}?${qs}` : `/ordre/${raw}`;
  };
  const ctx = await requireCapability(self(wantedDoc), "reports.view");
  const canEdit = can(ctx.role, "orders.correct");

  // No loading boundary above this page (app/(detail)/layout.tsx): whether the
  // order exists is only known from the full read, so nothing streams before
  // it and an unknown order is a real HTTP 404.
  const orderNo = parseOrderNo(raw);
  if (orderNo == null) notFound();
  const now = requestTime();
  // The element types (masterdata.edit only) are read beside the order, not after it.
  const [detail, types] = await Promise.all([
    getOrderDetail(ctx.claims, { orderNo, now, clock }),
    can(ctx.role, "masterdata.edit") ? listElementTypes(ctx.claims) : Promise.resolve(null),
  ]);
  if (!detail) {
    // No scans yet, but the 3E list may be in: the order is known, just not started.
    const documents = await getOrderDocuments(ctx.claims, { orderNo });
    if (documents.length === 0) notFound();
    return (
      <NotStartedOrder
        orderNo={orderNo}
        documents={documents}
        wantedDoc={wantedDoc}
        self={self}
        clock={clock}
        addType={addPositionType(types, orderLists(documents).positions)}
        manual={<ManualPanel claims={ctx.claims} orderNo={orderNo} status="not_started" canEdit={canEdit} />}
      />
    );
  }

  const { order } = detail;
  const packed = order.status === "packed";
  const document = pickDocument(detail.documents, wantedDoc);
  const back = ordersHref({ view: packed ? "finished" : "in-progress", clock });
  // The checklist (Arbejdsform Pakning): only on an order checked out at all.
  // The positions that count for the order: its newest list, plus what only its BS list has.
  const orderPositions = orderLists(detail.documents).positions;
  const packing = packingList(orderPositions, detail.elements, detail.intervals);
  const everCheckedOut = packing ? new Set(detail.intervals.filter((i) => i.isCheckout).map((i) => i.barcode)) : undefined;
  const addType = addElementType(types, detail.elements, orderPositions);

  return (
    <PageShell width="wide">
      <PageHeader
        breadcrumbs={[{ label: "Ordrer", href: back }, { label: `Ordre ${order.orderNo}` }]}
        eyebrow={packed ? "Pakket ordre" : order.status === "cancelled" ? "Annulleret ordre" : "Ordre i gang"}
        title={
          <span className="inline-flex flex-wrap items-center gap-3">
            Ordre {order.orderNo}
            <DeliveryStatusTag status={order.deliveryStatus} label={order.deliveryStatusLabel} />
          </span>
        }
        intro={<OrderIntro order={order} />}
      />
      <ManualPanel claims={ctx.claims} orderNo={order.orderNo} status={order.status} canEdit={canEdit} />

      {/* Six tiles: two rows of three. The first row is the time, the second the delivery. */}
      <KpiRow className="lg:grid-cols-3">{packed ? <PackedTiles order={order} /> : <InProgressTiles order={order} />}</KpiRow>

      <div className="mt-6">
        <DeviationNotes notes={detail.notes} headline={detail.notesHeadline} />
      </div>

      <SectionTitle
        title="Ruten gennem fabrikken"
        aside={`De syv trin fra start til pakning. Tider i ${CLOCK_LABELS[detail.clock].toLowerCase()}.`}
      />
      <RouteGantt order={order} steps={detail.steps} notes={detail.notes} now={now} />
      <StepsTable steps={detail.steps} />

      {detail.partPaths.length > 0 && (
        <>
          <SectionTitle
            title="Delenes vej gennem maskinerne"
            aside="Fra Schirmer over KMW-svejseren og bufferen til første station, element for element."
          />
          <PartPathsTable paths={detail.partPaths} />
        </>
      )}

      <SectionTitle
        title="Passager på stationerne"
        aside={`${formatCount(detail.intervals.length, "passage", "passager")}, ældste først. Ventetid er tiden siden elementets forrige ud-scanning.`}
      />
      {detail.intervals.length > 0 ? (
        <PassesTable intervals={detail.intervals} elements={detail.elements} />
      ) : (
        <EmptyState>Ingen passager er scannet på ordren endnu.</EmptyState>
      )}

      {packing && (
        <>
          <SectionTitle
            title="Pakkeliste"
            aside="Elementerne tjekket ud ved pakning. Hold musen over et stykke for tidspunktet."
          />
          <PackingListPanel list={packing} />
        </>
      )}

      <SectionTitle
        title="Elementer"
        aside={
          order.expectedSource === "document"
            ? `${formatNumber(order.elementsSeen)} scannet af ${formatNumber(order.elementsExpected)} på produktionslisten`
            : `${formatCount(order.elementsSeen, "element", "elementer")} scannet. Ingen produktionsliste.`
        }
      />
      {detail.elements.length > 0 ? (
        <ElementsTable elements={detail.elements} checkedOut={everCheckedOut} addType={addType} />
      ) : (
        <EmptyState>Ingen elementer er scannet endnu.</EmptyState>
      )}

      <SectionTitle title="Produktionsliste" aside="3E-listen fra OptiCloud" />
      <OrderDocuments
        orderNo={order.orderNo}
        documents={detail.documents}
        selected={document}
        hrefFor={(f) => self(f)}
        addType={addPositionType(types, orderPositions)}
      />

      <p className="mt-6 text-[12px] leading-[18px] text-[var(--ds-grey-medium-05)]">
        Beregnet {formatDayTime(order.computedAt)}.
      </p>
    </PageShell>
  );
}

/**
 * "Opret elementtype" on the elements without a real type, for a user with
 * masterdata.edit only. Not offered while no type is configured: the
 * built-in rules apply then, and a first type of its own would replace them.
 */
function addElementType(
  types: ElementTypes | null,
  elements: OrderElement[],
  positions: OrderPosition[]
): AddElementType | undefined {
  const base = newTypeBase(types);
  if (!base) return undefined;
  const suggestions = suggestionsForElements(elements, positions, base.ids);
  return suggestions.size > 0 ? { defaultSortOrder: base.defaultSortOrder, suggestions } : undefined;
}

/**
 * The same on the production list: on the positions that the configured
 * rules give no type, scanned or not. Only on the positions that count for
 * the order (`orderLists(documents).positions`): the suggestions are keyed by
 * the position itself, so a row of an older list, or of a BS list whose
 * position the order's list also has, is not in the map and gets no button.
 */
function addPositionType(types: ElementTypes | null, positions: OrderPosition[]): AddPositionType | undefined {
  const base = newTypeBase(types);
  if (!base) return undefined;
  const suggestions = suggestionsForPositions(positions, base.rules, base.ids);
  return suggestions.size > 0 ? { defaultSortOrder: base.defaultSortOrder, suggestions } : undefined;
}

type ElementTypes = Awaited<ReturnType<typeof listElementTypes>>;

/** What a new type starts from, or null when none is offered. */
function newTypeBase(types: ElementTypes | null): { defaultSortOrder: number; ids: string[]; rules: ElementTypeRule[] } | null {
  // Null: the role may not edit master data.
  if (!types) return null;
  // The rules as the classifier reads them: the active types' rules in sort order.
  const rules = activeElementTypeRules(types);
  if (rules.length === 0) return null;
  // The form takes 0 to 9999.
  const defaultSortOrder = Math.min(9999, types.reduce((max, t) => Math.max(max, t.sortOrder), 0) + 10);
  return { defaultSortOrder, ids: types.map((t) => t.id), rules };
}

/** Markér som pakket, Annullér, Flyt position, and the standing marks with undo. Nothing for a reader with none. */
async function ManualPanel({
  claims,
  orderNo,
  status,
  canEdit,
}: {
  claims: Claims;
  orderNo: number;
  status: ManualOrderStatus;
  canEdit: boolean;
}) {
  const [states, targets] = await Promise.all([
    getManualStates(claims, [orderNo]),
    canEdit ? listMoveTargets(claims) : Promise.resolve([]),
  ]);
  const state = states.get(orderNo) ?? NO_MANUAL_STATE;
  if (!canEdit && !state.status && !state.move) return null;
  return (
    <div className="mb-6">
      <OrderManualPanel orderNo={orderNo} status={status} state={state} targets={targets} canEdit={canEdit} />
    </div>
  );
}

/** An order with a 3E list and no scans yet: what the list says, and the list itself. */
function NotStartedOrder({
  orderNo,
  documents,
  wantedDoc,
  self,
  clock,
  addType,
  manual,
}: {
  orderNo: number;
  documents: OrderDocumentInfo[];
  wantedDoc: string | undefined;
  self: (doc?: string) => string;
  clock: Clock | undefined;
  addType: AddPositionType | undefined;
  manual: React.ReactNode;
}) {
  const document = pickDocument(documents, wantedDoc);
  // The order as a whole, whichever file is shown: its list, plus the positions only its BS list has.
  const lists = orderLists(documents);
  const header = lists.main?.header ?? documents.find((d) => d.header)?.header ?? null;
  const customer = header?.customer?.filter(Boolean)[0] ?? null;
  const pieces = lists.positions.reduce((sum, p) => sum + (p.quantity ?? 0), 0);
  return (
    <PageShell width="wide">
      <PageHeader
        breadcrumbs={[{ label: "Ordrer", href: ordersHref({ view: "in-progress", clock }) }, { label: `Ordre ${orderNo}` }]}
        eyebrow="Ikke startet"
        title={`Ordre ${orderNo}`}
        intro={[customer ?? "Ukendt kunde", header?.caseHandler ? `sagsbehandler ${header.caseHandler}` : null]
          .filter(Boolean)
          .join(" · ")}
      />
      {manual}
      <KpiRow>
        <KpiTile label="Status" value="Ikke scannet endnu" hint="Produktionslisten er hentet fra OptiCloud" />
        <KpiTile label="Leveringsuge" value={header?.deliveryWeek != null ? `Uge ${header.deliveryWeek}` : "Ingen leveringsuge"} />
        <KpiTile label="Elementer" value={pieces > 0 ? formatNumber(pieces) : NO_DATA} hint="Ifølge produktionslisten" />
      </KpiRow>
      <SectionTitle title="Produktionsliste" aside="3E-listen fra OptiCloud" />
      <OrderDocuments orderNo={orderNo} documents={documents} selected={document} hrefFor={(f) => self(f)} addType={addType} />
    </PageShell>
  );
}

function OrderIntro({ order }: { order: OrderHeader }) {
  const parts = [order.customer ?? "Ukendt kunde", order.caseName ? `sag ${order.caseName}` : null, order.deliveryAddress].filter(
    Boolean
  );
  return <>{parts.join(" · ")}</>;
}

function deadline(order: OrderHeader): { value: string; hint?: string } {
  if (order.deliveryWeek == null) return { value: "Ingen leveringsuge" };
  return { value: `Uge ${order.deliveryWeek}`, hint: order.dueAt ? `Frist ${formatDayTime(order.dueAt)}` : undefined };
}

/** "Elementer pakket": "12 af 18 tjekket ud" once the order is checked out at Pakning, else "12 af 18". */
function packedValue(order: OrderHeader): string {
  return order.elementsCheckedOut > 0
    ? `${formatNumber(order.elementsCheckedOut)} af ${formatNumber(order.elements)} tjekket ud`
    : `${formatNumber(order.elementsPacked)} af ${formatNumber(order.elements)}`;
}

function elementsHint(order: OrderHeader): string {
  return order.expectedSource === "scans" ? "Uden produktionsliste: kun de scannede" : `${formatNumber(order.elementsSeen)} scannet`;
}

const WORK_EXPLAIN =
  "Produktionstiden: den tid, hvor mindst ét af ordrens elementer var i arbejde på en station, i svejseren eller blev skåret på Schirmer. Flere elementer i arbejde samtidig tæller én gang.";
const WAIT_EXPLAIN =
  "Den tid, hvor intet af ordrens elementer var i arbejde: mellem trinene og i bufferen. Vises tider for hele døgnet, tæller nætter og weekender med.";

/**
 * Produktionstid, the production time: the order's time (lead time once packed, else
 * the time so far) less its waiting. Printed as that difference, so the
 * figures of the tiles add up as they read.
 */
function WorkTile({ order, label, total, of }: { order: OrderHeader; label: string; total: number | null; of: string }) {
  return (
    <KpiTile
      label={label}
      value={formatDuration(restSeconds(total, order.wait.seconds, order.work.seconds))}
      hint={total == null ? undefined : `${of} minus ventetid`}
      explain={WORK_EXPLAIN}
    />
  );
}

function PackedTiles({ order }: { order: OrderHeader }) {
  const due = deadline(order);
  return (
    <>
      <KpiTile
        label="Gennemløbstid"
        value={formatDuration(order.lead.seconds)}
        hint={order.lead.seconds == null ? undefined : "Produktionstid plus ventetid"}
        explain="Fra første scanning til ordren var pakket"
      />
      <WorkTile order={order} label="Produktionstid" total={order.lead.seconds} of="Gennemløbstid" />
      <KpiTile
        label="Ventetid"
        value={formatDuration(order.wait.seconds)}
        hint={order.lead.seconds == null ? undefined : "Gennemløbstid minus produktionstid"}
        explain={WAIT_EXPLAIN}
      />
      <KpiTile label="Pakket" value={formatDayTime(order.packedAt)} hint={`Start ${formatDayTime(order.startAt)}`} />
      <KpiTile label="Leveringsuge" value={due.value} hint={due.hint} bad={order.onTime === false} />
      <KpiTile
        label="Elementer pakket"
        value={packedValue(order)}
        hint={elementsHint(order)}
        bad={(order.elementsCheckedOut > 0 ? order.elementsCheckedOut : order.elementsPacked) < order.elements}
      />
    </>
  );
}

function InProgressTiles({ order }: { order: OrderHeader }) {
  const due = deadline(order);
  const forecastHint =
    order.forecastReadyAt == null
      ? "Mangler typiske tider"
      : [
          order.forecastRemainingSeconds != null && order.forecastRemainingSeconds >= 60
            ? `${formatDuration(order.forecastRemainingSeconds)} arbejde tilbage`
            : null,
          order.forecastBasis === "seen_elements" ? "kun de scannede elementer" : null,
        ]
          .filter(Boolean)
          .join(", ") || undefined;
  return (
    <>
      <KpiTile label="Er nu ved" value={order.currentLabel} hint={`Seneste scanning ${formatDayTime(order.lastScanAt)}`} />
      <KpiTile
        label="Tid indtil nu"
        value={formatDuration(order.elapsed.seconds)}
        hint={order.wait.seconds != null ? `Heraf ventetid ${formatDuration(order.wait.seconds)}` : undefined}
        explain="Fra første scanning til nu"
      />
      <WorkTile order={order} label="Produktionstid indtil nu" total={order.elapsed.seconds} of="Tid indtil nu" />
      <KpiTile
        label="Forventet klar"
        value={order.forecastReadyAt ? formatForecast(order.forecastReadyAt) : NO_DATA}
        hint={forecastHint}
        bad={order.deliveryStatus === "at_risk" || order.deliveryStatus === "late"}
        explain="Et skøn ud fra de typiske tider på stationerne og de elementer, der mangler"
      />
      <KpiTile label="Leveringsuge" value={due.value} hint={due.hint} bad={order.deliveryStatus === "late"} />
      <KpiTile
        label="Elementer pakket"
        value={packedValue(order)}
        hint={`${formatNumber(order.elementsAssembled)} samlet. ${elementsHint(order)}`}
      />
    </>
  );
}
