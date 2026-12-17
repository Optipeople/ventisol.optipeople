"use client";

import type { ComponentProps } from "react";
import { PageHeader } from "@optipeople/ui/blocks";
import { useOrdersHref } from "@/lib/orders-view/remembered";

/**
 * The order page's header, crumbs "Ordrer" > `current`. The "Ordrer" crumb
 * leads back to the list as it was left this session, else to `ordersFallback`.
 */
export function OrderPageHeader({
  ordersFallback,
  current,
  ...props
}: Omit<ComponentProps<typeof PageHeader>, "breadcrumbs"> & { ordersFallback: string; current: string }) {
  const back = useOrdersHref(ordersFallback);
  return <PageHeader {...props} breadcrumbs={[{ label: "Ordrer", href: back }, { label: current }]} />;
}
