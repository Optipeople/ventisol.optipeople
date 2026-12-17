import type { Metadata } from "next";
import Link from "next/link";
import { EmptyState, PageHeader, PageShell, PillTabs, SectionTitle } from "@optipeople/ui/blocks";
import { ExportMenu, type ExportEntry } from "@/components/export/export-menu";
import { OrdersFilters, type OrdersFilterSelect } from "@/components/orders/orders-filters";
import { OrdersSearch } from "@/components/orders/orders-search";
import { RememberOrdersHref } from "@/components/orders/remember-orders-href";
import {
  AllOrdersTable,
  FinishedOrdersTable,
  InProgressOrdersTable,
  type ManualProps,
} from "@/components/orders/orders-tables";
import { AuditPager } from "@/components/settings/audit-pager";
import { LiveRefresh } from "@/components/live/live-refresh";
import { ClockToggle, PageControls } from "@/components/page-controls";
import { requireCapability } from "@/lib/auth";
import { periodPresets } from "@/lib/overview/filters";
import type { Claims } from "@/lib/db";
import { getManualStates, listMoveTargets } from "@/lib/manual-events";
import { can } from "@/lib/portal/roles";
import {
  ACTIVE_DAYS,
  ALL_STATUSES,
  FINISHED_STATUSES,
  IN_PROGRESS_STATUSES,
  ORDERS_PATH,
  PAGE_SIZE,
  parseOrdersView,
  preserveFor,
  STATUS_LABELS,
  tabHref,
  viewHref,
  type AllView,
  type FinishedView,
  type InProgressView,
  type OrdersView,
  type SearchParams,
} from "@/lib/orders-view/params";
import {
  formatCount,
  listAllDeliveryWeeks,
  listAllOrders,
  listDeliveryWeeks,
  listFinishedOrders,
  listInProgressOrders,
  type Clock,
  type DeliveryWeekCount,
} from "@/lib/reports";
import { report } from "@/lib/reports/shared";
import { dayKey, requestTime } from "@/lib/time";
import { weekParam } from "@/lib/weekplan/week";

export const metadata: Metadata = { title: "Ordrer" };

export default async function OrdersPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const view = parseOrdersView(await searchParams);
  const ctx = await requireCapability(viewHref(view), "reports.view");
  const now = requestTime();
  const canEdit = can(ctx.role, "orders.correct");
  // The clock the lists are read on (the URL's, else the setting's) and the
  // delivery weeks: two transactions, read side by side rather than in turn.
  const [clock, weeks] = await Promise.all([
    view.clock ?? report(ctx.claims, undefined, async (_db, c): Promise<Clock> => c.clock),
    view.tab === "all"
      ? listAllDeliveryWeeks(ctx.claims)
      : listDeliveryWeeks(ctx.claims, { status: view.tab === "finished" ? "packed" : "in_progress" }),
  ]);
  const weekFilter = weekSelect(view, weeks);

  // The file holds the list as it is filtered and sorted, every page of it.
  // Alle ordrer has no export yet.
  const exportEntry: ExportEntry | undefined =
    view.tab === "finished"
      ? { report: "finished_orders", params: finishedParams(view) }
      : view.tab === "in-progress"
        ? { report: "orders_in_progress", params: inProgressParams(view, now) }
        : undefined;

  const search = <OrdersSearch value={view.search} basePath={ORDERS_PATH} preserve={preserveFor(view, "q")} />;

  return (
    <PageShell width="wide">
      <RememberOrdersHref href={viewHref(view)} />
      <PageHeader
        title="Ordrer"
        intro="Ordrer i gang nu, pakkede ordrer, og under Alle ordrer også dem fra produktionslisterne, der ikke er startet. Klik på en ordre for ruten, afvigelserne og produktionslisten."
        actions={exportEntry ? <ExportMenu entries={[exportEntry]} /> : undefined}
      />
      <PageControls
        clock={<ClockToggle clock={clock} path={ORDERS_PATH} params={preserveFor(view, "clock")} />}
        filters={
          view.tab === "all" ? (
            <OrdersFilters
              basePath={ORDERS_PATH}
              search={search}
              selects={[weekFilter, statusSelect(view)]}
              preserve={preserveFor(view, "uge", "status")}
              hasActiveFilters={Boolean(view.week || view.status)}
            />
          ) : view.tab === "finished" ? (
            <OrdersFilters
              basePath={ORDERS_PATH}
              search={search}
              period={{
                from: view.from,
                to: view.to,
                max: dayKey(now),
                presets: periodPresets(dayKey(now)).map(({ label, from, to }) => ({ label, from, to })),
              }}
              selects={[weekFilter, statusSelect(view)]}
              preserve={preserveFor(view, "uge", "status", "from", "to")}
              hasActiveFilters={Boolean(view.week || view.status || view.from || view.to)}
            />
          ) : (
            <OrdersFilters
              basePath={ORDERS_PATH}
              search={search}
              selects={[
                weekFilter,
                statusSelect(view),
                {
                  param: "active",
                  label: "Seneste scanning",
                  value: view.activeOnly ? "" : "all",
                  emptyLabel: `Seneste ${ACTIVE_DAYS} dage`,
                  options: [{ value: "all", label: "Alle ordrer, der ikke er pakket" }],
                },
              ]}
              preserve={preserveFor(view, "uge", "status", "active")}
              hasActiveFilters={Boolean(view.week || view.status || !view.activeOnly)}
            />
          )
        }
      >
        <div className="flex h-[40px] items-center">
          <PillTabs
            label="Visning"
            selectedId={view.tab}
            tabs={[
              { id: "in-progress", label: "I gang nu", href: tabHref(view, "in-progress") },
              { id: "finished", label: "Afsluttede", href: tabHref(view, "finished") },
              { id: "all", label: "Alle ordrer", href: tabHref(view, "all") },
            ]}
          />
        </div>
      </PageControls>

      {view.tab === "all" ? (
        <AllList view={view} claims={ctx.claims} canEdit={canEdit} />
      ) : view.tab === "finished" ? (
        <FinishedList view={view} claims={ctx.claims} canEdit={canEdit} />
      ) : (
        <InProgressList view={view} claims={ctx.claims} now={now} canEdit={canEdit} />
      )}
    </PageShell>
  );
}

/** The manual events of the orders on the page, and the move targets when the user may set them. */
async function manualFor(claims: Claims, orderNos: number[], canEdit: boolean): Promise<ManualProps> {
  const [states, targets] = await Promise.all([
    getManualStates(claims, orderNos),
    canEdit ? listMoveTargets(claims) : Promise.resolve([]),
  ]);
  return { states: Object.fromEntries(states), targets, canEdit };
}

function finishedParams(view: FinishedView) {
  return {
    search: view.search || undefined,
    from: view.from,
    to: view.to,
    status: view.status,
    deliveryYear: view.week?.year,
    deliveryWeek: view.week?.week,
    sort: view.sort,
    dir: view.dir,
    clock: view.clock,
  };
}

function inProgressParams(view: InProgressView, now: number) {
  return {
    now,
    search: view.search || undefined,
    status: view.status,
    deliveryYear: view.week?.year,
    deliveryWeek: view.week?.week,
    sort: view.sort,
    dir: view.dir,
    activeDays: view.activeOnly ? ACTIVE_DAYS : undefined,
    clock: view.clock,
  };
}

/** The delivery weeks there are orders in, newest first. The chosen week stays a choice when it has none. */
function weekSelect(view: OrdersView, weeks: DeliveryWeekCount[]): OrdersFilterSelect {
  const list = [...weeks];
  const chosen = view.week;
  if (chosen && !list.some((w) => w.year === chosen.year && w.week === chosen.week)) {
    list.push({ ...chosen, orders: 0 });
    list.sort((a, b) => b.year - a.year || b.week - a.week);
  }
  return {
    param: "uge",
    label: "Leveringsuge",
    value: chosen ? weekParam(chosen) : "",
    emptyLabel: "Alle uger",
    // No count: on I gang nu it would count orders the "Seneste scanning" filter hides.
    options: list.map((w) => ({ value: weekParam(w), label: `Uge ${w.week}, ${w.year}` })),
  };
}

function statusSelect(view: OrdersView): OrdersFilterSelect {
  const keys = view.tab === "all" ? ALL_STATUSES : view.tab === "finished" ? FINISHED_STATUSES : IN_PROGRESS_STATUSES;
  return {
    param: "status",
    label: "Status",
    value: view.status ?? "",
    options: keys.map((key) => ({ value: key, label: STATUS_LABELS[view.tab][key] ?? key })),
  };
}

function Pager({ view, total }: { view: OrdersView; total: number }) {
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (pageCount <= 1) return null;
  return (
    <div className="mt-4 flex justify-end">
      <AuditPager
        page={Math.min(view.page, pageCount)}
        pageCount={pageCount}
        basePath={ORDERS_PATH}
        params={preserveFor(view)}
        param="page"
      />
    </div>
  );
}

/** "1 til 50 af 312 ordrer", or just "7 ordrer" when they all fit on the page. */
function rangeText(page: number, shown: number, total: number): string {
  if (shown === total) return formatCount(total, "ordre", "ordrer");
  const first = (page - 1) * PAGE_SIZE + 1;
  return `${first} til ${first + shown - 1} af ${formatCount(total, "ordre", "ordrer")}`;
}

function PastLastPage({ view }: { view: OrdersView }) {
  return (
    <EmptyState title="Siden er tom">
      Der er ikke så mange ordrer.{" "}
      <Link className="underline" href={viewHref({ ...view, page: 1 })}>
        Gå til første side
      </Link>
      .
    </EmptyState>
  );
}

async function FinishedList({ view, claims, canEdit }: { view: FinishedView; claims: Claims; canEdit: boolean }) {
  const params = finishedParams(view);
  const list = await listFinishedOrders(claims, { ...params, page: view.page, pageSize: PAGE_SIZE });
  const manual = await manualFor(claims, list.rows.map((r) => r.orderNo), canEdit);
  const filtered = Boolean(view.search || view.week || view.status || view.from || view.to);

  return (
    <>
      <SectionTitle
        title="Afsluttede ordrer"
        aside={list.rows.length > 0 ? rangeText(list.page, list.rows.length, list.total) : undefined}
      />

      {list.rows.length > 0 ? (
        <>
          <FinishedOrdersTable rows={list.rows} view={view} manual={manual} />
          <Pager view={view} total={list.total} />
          <Footnote partial={list.rows.some((r) => r.expectedSource === "scans")} />
        </>
      ) : list.total > 0 ? (
        <PastLastPage view={view} />
      ) : (
        <EmptyState title={filtered ? "Ingen ordrer med de filtre" : "Ingen pakkede ordrer endnu"}>
          {filtered
            ? "Ret søgningen, vælg en anden uge, status eller periode, eller ryd filtrene."
            : "En ordre kommer her, når den er pakket."}
        </EmptyState>
      )}
    </>
  );
}

async function AllList({ view, claims, canEdit }: { view: AllView; claims: Claims; canEdit: boolean }) {
  const list = await listAllOrders(claims, {
    search: view.search || undefined,
    status: view.status,
    deliveryYear: view.week?.year,
    deliveryWeek: view.week?.week,
    sort: view.sort,
    dir: view.dir,
    page: view.page,
    pageSize: PAGE_SIZE,
  });
  const filtered = Boolean(view.search || view.week || view.status);
  const manual = await manualFor(claims, list.rows.map((r) => r.orderNo), canEdit);

  return (
    <>
      <SectionTitle
        title="Alle ordrer"
        aside={list.rows.length > 0 ? rangeText(list.page, list.rows.length, list.total) : undefined}
      />

      {list.rows.length > 0 ? (
        <>
          <AllOrdersTable rows={list.rows} view={view} manual={manual} />
          <Pager view={view} total={list.total} />
          {list.rows.some((r) => !r.hasDocument) && (
            <p className="mt-4 text-[12px] leading-[18px] text-[var(--ds-grey-medium-05)]">
              * Uden produktionsliste: ordren kendes kun fra scanningerne.
            </p>
          )}
        </>
      ) : list.total > 0 ? (
        <PastLastPage view={view} />
      ) : (
        <EmptyState title={filtered ? "Ingen ordrer med de filtre" : "Ingen ordrer endnu"}>
          {filtered
            ? "Ret søgningen, vælg en anden uge eller status, eller ryd filtrene."
            : "En ordre kommer her, når dens produktionsliste er hentet ind, eller når den bliver scannet."}
        </EmptyState>
      )}
    </>
  );
}

async function InProgressList({
  view,
  claims,
  now,
  canEdit,
}: {
  view: InProgressView;
  claims: Claims;
  now: number;
  canEdit: boolean;
}) {
  const params = inProgressParams(view, now);
  const list = await listInProgressOrders(claims, { ...params, page: view.page, pageSize: PAGE_SIZE });
  const manual = await manualFor(claims, list.rows.map((r) => r.orderNo), canEdit);
  const filtered = Boolean(view.search || view.week || view.status);

  return (
    <>
      <LiveRefresh renderedAt={now} />
      <SectionTitle
        title="Ordrer i gang nu"
        aside={list.rows.length > 0 ? rangeText(list.page, list.rows.length, list.total) : undefined}
      />

      {list.rows.length > 0 ? (
        <>
          <InProgressOrdersTable rows={list.rows} view={view} manual={manual} />
          <Pager view={view} total={list.total} />
          <Footnote
            partial={list.rows.some((r) => r.expectedSource === "scans" || r.forecastBasis === "seen_elements")}
            forecast
          />
        </>
      ) : list.total > 0 ? (
        <PastLastPage view={view} />
      ) : (
        <EmptyState title={filtered ? "Ingen ordrer med de filtre" : "Ingen ordrer i gang"}>
          {filtered
            ? "Ret søgningen, vælg en anden uge eller status, eller ryd filtrene."
            : view.activeOnly
              ? `Ingen ordre, der ikke er pakket, er scannet de seneste ${ACTIVE_DAYS} dage.`
              : "Alle scannede ordrer er pakket."}
        </EmptyState>
      )}
    </>
  );
}

/** `partial`: a row on the page carries the asterisk. */
function Footnote({ partial, forecast = false }: { partial: boolean; forecast?: boolean }) {
  if (!partial && !forecast) return null;
  return (
    <p className="mt-4 text-[12px] leading-[18px] text-[var(--ds-grey-medium-05)]">
      {partial && "* Uden produktionsliste: tallet gælder kun de scannede elementer."}
      {partial && forecast && " "}
      {forecast && "Forventet klar er et skøn ud fra de typiske tider."}
    </p>
  );
}
