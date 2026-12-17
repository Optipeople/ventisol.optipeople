"use client";

import { useEffect } from "react";
import { rememberOrdersHref } from "@/lib/orders-view/remembered";

/** Keeps the Ordrer list's current URL for the session. Renders nothing. */
export function RememberOrdersHref({ href }: { href: string }) {
  useEffect(() => rememberOrdersHref(href), [href]);
  return null;
}
