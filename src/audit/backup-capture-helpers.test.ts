/**
 * Parity tests for `SNAPSHOT_TOOL_ARGS` canonical + alias resolution.
 */

import { describe, expect, it } from "vitest";
import {
  SNAPSHOT_TOOL_ARGS,
  resolveSnapshotSchema,
  resolveSnapshotTarget,
} from "./backup-capture-helpers.js";

describe("SNAPSHOT_TOOL_ARGS parity", () => {
  it("resolves canonical schema keys and aliases across snapshot-enabled tools", () => {
    const cases: readonly {
      tool: string;
      args: Record<string, unknown>;
      expectedTarget: string;
      expectedSchema: string;
    }[] = [
      {
        tool: "pg_drop_schema",
        args: { name: "analytics" },
        expectedTarget: "analytics",
        expectedSchema: "public",
      },
      {
        tool: "pg_drop_schema",
        args: { schema: "reporting" },
        expectedTarget: "reporting",
        expectedSchema: "public",
      },
      {
        tool: "pg_drop_index",
        args: { name: "idx_users_email", schemaName: "auth" },
        expectedTarget: "idx_users_email",
        expectedSchema: "auth",
      },
      {
        tool: "pg_drop_view",
        args: { name: "v_orders", schema: "sales" },
        expectedTarget: "v_orders",
        expectedSchema: "sales",
      },
      {
        tool: "pg_drop_sequence",
        args: { name: "seq_invoice" },
        expectedTarget: "seq_invoice",
        expectedSchema: "public",
      },
      {
        tool: "pg_reindex",
        args: { target: "table", name: "events" },
        expectedTarget: "events",
        expectedSchema: "public",
      },
      {
        tool: "pg_migration_apply",
        args: { version: "001", migrationSql: "CREATE TABLE t (id int);" },
        expectedTarget: "CREATE TABLE t (id int);",
        expectedSchema: "public",
      },
      {
        tool: "pg_migration_rollback",
        args: { id: 42 },
        expectedTarget: "42",
        expectedSchema: "public",
      },
      {
        tool: "pg_detach_partition",
        args: { partitionName: "events_2026", schema: "logs" },
        expectedTarget: "events_2026",
        expectedSchema: "logs",
      },
      {
        tool: "pg_drop_table",
        args: { tableName: "temp_items", schemaName: "staging" },
        expectedTarget: "temp_items",
        expectedSchema: "staging",
      },
    ];

    for (const c of cases) {
      const mapping = SNAPSHOT_TOOL_ARGS[c.tool];
      expect(mapping).toBeDefined();
      expect(
        resolveSnapshotTarget(c.tool, c.args, mapping!.targetKeys),
      ).toBe(c.expectedTarget);
      expect(resolveSnapshotSchema(c.args, mapping!.schemaKeys)).toBe(
        c.expectedSchema,
      );
    }
  });

  it("trims whitespace-padded target names", () => {
    expect(resolveSnapshotTarget("pg_drop_table", { table: "  users  " }, "table")).toBe(
      "users",
    );
  });
});
