"use client";

import { SectionNav } from "@optipeople/ui/blocks";
import type { NavItem } from "@/lib/portal/nav";
import { ORDERS_PATH } from "@/lib/orders-view/params";
import { useOrdersHref } from "@/lib/orders-view/remembered";

/** The portal's tabs. The Ordrer tab leads back to the list as it was left this session. */
export function PortalSectionNav({ items }: { items: NavItem[] }) {
  const ordersHref = useOrdersHref(ORDERS_PATH);
  return (
    <SectionNav
      items={items.map((item) => (item.href === ORDERS_PATH ? { ...item, href: ordersHref } : item))}
      width="wide"
      label="Portal"
    />
  );
}
