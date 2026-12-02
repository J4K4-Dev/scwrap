import assert from "node:assert/strict";
import { test } from "node:test";

import type { PlannedResource } from "alchemy/Events";

import { assertSafeDatabasePlan } from "./database-plan.ts";

const resource = (
  action: PlannedResource["action"],
  resourceType = "Planetscale.PostgresDatabase"
): PlannedResource => ({
  action,
  bindings: [],
  fqn: "ScwrapDatabase/dev/OldDatabaseName",
  logicalId: "OldDatabaseName",
  resourceType,
});

await test("refuses replacement, deletion and detachment, including removed or renamed databases", () => {
  for (const action of ["replace", "delete", "orphaned"] as const) {
    assert.throws(() => {
      assertSafeDatabasePlan([
        resource("update", "Cloudflare.Hyperdrive.Connection"),
        resource(action),
      ]);
    }, /PlanetScale data must be preserved/u);
  }
});

await test("allows retained database noops, in-place updates and unrelated resource deletions", () => {
  assert.doesNotThrow(() => {
    assertSafeDatabasePlan([
      resource("noop"),
      resource("update"),
      resource("delete", "Cloudflare.Hyperdrive.Connection"),
    ]);
  });
});
