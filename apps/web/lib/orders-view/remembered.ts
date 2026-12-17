// The Ordrer list's last URL, kept for the browser session (sessionStorage),
// so the Ordrer tab and the order page's breadcrumb lead back to the list as
// the user left it. Only links read it: landing on the bare /ordrer never
// restores anything, so "Nulstil filtre" stays an empty list.

import { useSyncExternalStore } from "react";
import { ORDERS_PATH } from "@/lib/orders-view/params";

const KEY = "ventisol.orders.href";
const EVENT = "ventisol:orders-href";

/** Saves the list's href. Storage can be blocked: then nothing is kept. */
export function rememberOrdersHref(href: string): void {
  try {
    if (window.sessionStorage.getItem(KEY) === href) return;
    window.sessionStorage.setItem(KEY, href);
  } catch {
    return;
  }
  window.dispatchEvent(new Event(EVENT));
}

function read(): string | null {
  try {
    const href = window.sessionStorage.getItem(KEY);
    // Only a URL of the list itself, never somewhere else.
    return href && (href === ORDERS_PATH || href.startsWith(`${ORDERS_PATH}?`)) ? href : null;
  } catch {
    return null;
  }
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** The list's last href this session, else `fallback`. The fallback on the server and at hydration. */
export function useOrdersHref(fallback: string): string {
  return useSyncExternalStore(subscribe, read, () => null) ?? fallback;
}
