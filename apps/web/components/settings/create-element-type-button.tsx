"use client";

import { useState, type ComponentProps } from "react";
import { Button } from "@optipeople/ui";
import { ElementTypeForm, type ElementTypeInitial } from "./element-types-manager";

/**
 * A button that opens the element type dialog in create mode, for views
 * that miss a type. The save action refreshes the page, so the new type
 * shows up where the button was. Only render it for masterdata.edit.
 */
export function CreateElementTypeButton({
  defaultSortOrder,
  label = "Tilføj elementtype",
  variant = "secondary",
  size = "compact",
  className,
  initial,
  title,
}: {
  /** Sort order the form starts with, usually after the last type. */
  defaultSortOrder: number;
  label?: string;
  variant?: ComponentProps<typeof Button>["variant"];
  size?: ComponentProps<typeof Button>["size"];
  className?: string;
  /** Values the form starts with, for example suggested from an element on screen. */
  initial?: ElementTypeInitial;
  /** Tooltip and accessible description of the button. */
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} size={size} className={className} title={title} onClick={() => setOpen(true)}>
        {label}
      </Button>
      {open && (
        <ElementTypeForm
          editing={null}
          defaultSortOrder={defaultSortOrder}
          initial={initial}
          onDone={() => setOpen(false)}
        />
      )}
    </>
  );
}
