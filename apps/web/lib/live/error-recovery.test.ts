// Every error page gets out of an error with a full page load (reloadPage in
// components/live/live-refresh.tsx), never with the boundary's own retry().
// retry() re-fetches from the deployment the tab was loaded from; after a
// deploy whose migration changed a database function, that old code fails
// every time. /kapacitet on 17 December 2026: a tab from before the KMW Weld
// capacity deploy showed "Fejlkode 3470734059" ("Not a day: undefined")
// until it was loaded again by hand.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");

function files(dir: string, match: (name: string) => boolean): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path, match);
    return match(name) ? [path] : [];
  });
}

const errorPages = [
  ...files(join(ROOT, "app"), (n) => n === "error.tsx" || n === "global-error.tsx"),
  ...files(join(ROOT, "components"), (n) => n.endsWith("-error.tsx")),
];

describe("error pages", () => {
  it("are found", () => {
    expect(errorPages.length).toBeGreaterThanOrEqual(10);
  });

  it.each(errorPages.map((p) => [relative(ROOT, p), p]))("%s does not use the boundary's retry()", (_, path) => {
    const source = readFileSync(path, "utf8");
    expect(source).not.toMatch(/\bretry\s*\(\s*\)|retry=\{/);
    expect(source).not.toMatch(/\bretry\s*:/);
  });

  it("try again with a full load", () => {
    const own = errorPages.filter((p) => /onClick=|<AutoRetry/.test(readFileSync(p, "utf8")));
    expect(own.length).toBeGreaterThanOrEqual(6);
    for (const path of own) {
      const source = readFileSync(path, "utf8");
      if (source.includes("onClick=")) expect(source, relative(ROOT, path)).toContain("onClick={reloadPage}");
    }
    const live = readFileSync(join(ROOT, "components", "live", "live-refresh.tsx"), "utf8");
    expect(live).toMatch(/export function reloadPage\(\): void \{\s*window\.location\.reload\(\);/);
  });
});
