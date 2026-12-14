"use client";

// The week the Ugeplan page shows, kept in the URL (?uge=2026-48): previous
// and next week as links, the week number and its dates between them, and a
// list to jump straight to a week. Styled like the DayPicker of the daily
// pages. The hrefs and the list are made by the page.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { buttonClasses, ChevronLeftIcon, ChevronRightIcon, cn, Select } from "@optipeople/ui";
import { FilterPanel } from "@optipeople/ui/blocks";

const stepClasses = cn(buttonClasses({ variant: "secondary", size: "compact" }), "gap-[6px]");

export type WeekChoice = { value: string; label: string; href: string };

export function WeekNav({
  week,
  year,
  range,
  value,
  choices,
  previousHref,
  nextHref,
}: {
  week: number;
  /** The ISO year of the week. */
  year: number;
  /** "23/11–29/11 2026". */
  range: string;
  /** The week's URL value, "2026-48". */
  value: string;
  /** Oldest first, `value` among them. */
  choices: WeekChoice[];
  previousHref: string;
  nextHref: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  return (
    <FilterPanel
      pending={pending}
      pendingLabel="Opdaterer…"
      className="flex flex-wrap items-center gap-4 print:hidden"
    >
      <Link href={previousHref} scroll={false} className={stepClasses}>
        <ChevronLeftIcon size={14} />
        Forrige uge
      </Link>
      <div className="min-w-[180px] text-center">
        <p className="text-[22px] font-bold leading-[28px] text-[var(--ds-grey-dark-09)]">
          Uge {week} <span className="text-[14px] font-normal text-[var(--ds-grey-medium-05)]">{year}</span>
        </p>
        <p className="text-[12px] leading-[18px] tabular-nums text-[var(--ds-grey-medium-05)]">{range}</p>
      </div>
      <Link href={nextHref} scroll={false} className={stepClasses}>
        Næste uge
        <ChevronRightIcon size={14} />
      </Link>
      <div className="w-[240px] max-w-full">
        <Select
          label="Gå til uge"
          value={value}
          items={choices.map((c) => ({ value: c.value, label: c.label }))}
          onValueChange={(next) => {
            const href = choices.find((c) => c.value === next)?.href;
            if (href) startTransition(() => router.push(href, { scroll: false }));
          }}
        />
      </div>
    </FilterPanel>
  );
}
