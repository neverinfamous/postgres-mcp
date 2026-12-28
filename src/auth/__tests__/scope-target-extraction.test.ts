/**
 * Unit tests for `extractTargetsFromArgs` (`targetTable` & `pg_partman_undo_partition` `target`).
 */

import { describe, expect, it } from "vitest";
import { extractTargetsFromArgs } from "../scope-target-extraction.js";

describe("extractTargetsFromArgs — partman targetTable / target", () => {
  it("extracts targetTable and target for pg_partman_undo_partition", () => {
    const targets = extractTargetsFromArgs("pg_partman_undo_partition", {
      parentTable: "analytics.events",
      targetTable: "archive.events_flat",
    });
    expect(targets).toEqual([
      { schema: "analytics", table: "events" },
      { schema: "archive", table: "events_flat" },
    ]);

    const aliasTargets = extractTargetsFromArgs("pg_partman_undo_partition", {
      parent: "analytics.events",
      target: "archive.events_alias",
    });
    expect(aliasTargets).toEqual([
      { schema: "analytics", table: "events" },
      { schema: "archive", table: "events_alias" },
    ]);
  });

  it("does not treat pg_reindex target enum as a table name", () => {
    const targets = extractTargetsFromArgs("pg_reindex", {
      target: "table",
      name: "orders",
      schema: "sales",
    });
    expect(targets).toEqual([{ schema: "sales", table: "orders" }]);
  });
});
