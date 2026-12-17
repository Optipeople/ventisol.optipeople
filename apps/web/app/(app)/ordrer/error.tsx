"use client";

import { OrdersError } from "@/components/orders/orders-error";

export default function OrdersListError({ error }: { error: unknown }) {
  return <OrdersError error={error} what="ordrerne" />;
}
