"use client";

import { Button } from "@optipeople/ui";

/** Opens the browser's print dialog. */
export function PrintButton({ children = "Udskriv" }: { children?: React.ReactNode }) {
  return (
    <Button variant="primary" onClick={() => window.print()}>
      {children}
    </Button>
  );
}
