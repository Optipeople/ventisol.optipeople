// The chat's order suggestions ask about a real order in progress.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, testClaims, type TestDb } from "@/lib/db/testing";
import { IN_PROGRESS_ORDERS, NOW, seedConfig, seedOctober } from "@/lib/reports/test-support";
import { exampleOrderNo } from "./example-order";

const viewer = testClaims("viewer");
let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await db.reset();
  await seedConfig(db);
});
afterAll(async () => {
  await db.close();
});

describe("exampleOrderNo", () => {
  it("is an order in progress", async () => {
    await seedOctober(db, IN_PROGRESS_ORDERS);
    expect([50006, 50007, 50008]).toContain(await exampleOrderNo(viewer, NOW));
  });

  it("is null with no order in progress", async () => {
    expect(await exampleOrderNo(viewer, NOW)).toBeNull();
  });
});
