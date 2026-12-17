"use client";

import { OrdersError } from "@/components/orders/orders-error";

export default function OrderPageError({ error }: { error: unknown }) {
  return <OrdersError error={error} what="ordren" />;
}
