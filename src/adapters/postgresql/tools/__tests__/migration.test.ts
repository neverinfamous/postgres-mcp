/**
 * postgres-mcp - Migration Tools Unit Tests
 *
 * Tests for migration tracking tools group registration.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { getMigrationTools } from "../migration/index.js";
import { ensureTrackingTable } from "../migration/helpers.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import { ValidationError } from "../../../../types/index.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "../../../../__tests__/mocks/index.js";

describe("getMigrationTools", () => {
  let adapter: PostgresAdapter;
  let tools: ReturnType<typeof getMigrationTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = createMockPostgresAdapter() as unknown as PostgresAdapter;
    tools = getMigrationTools(adapter);
  });

  it("should return 6 migration tools", () => {
    expect(tools).toHaveLength(6);
  });

  it("should have all expected tool names", () => {
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain("pg_migration_init");
    expect(toolNames).toContain("pg_migration_record");
    expect(toolNames).toContain("pg_migration_apply");
    expect(toolNames).toContain("pg_migration_rollback");
    expect(toolNames).toContain("pg_migration_history");
    expect(toolNames).toContain("pg_migration_status");
  });

  it("should have group set to migration for all tools", () => {
    for (const tool of tools) {
      expect(tool.group).toBe("migration");
    }
  });

  it("should have output schemas for all tools", () => {
    for (const tool of tools) {
      expect(tool.outputSchema).toBeDefined();
    }
  });
});

describe("migration tracking table relkind guard", () => {
  it.each(["v", "S"])(
    "pg_migration_init fails closed for incompatible relkind '%s'",
    async (relkind) => {
      const mockAdapter = createMockPostgresAdapter();
      mockAdapter.executeQuery.mockResolvedValueOnce({ rows: [{ relkind }] });
      const tool = getMigrationTools(
        mockAdapter as unknown as PostgresAdapter,
      ).find((t) => t.name === "pg_migration_init")!;

      const res = (await tool.handler({}, createMockRequestContext())) as {
        success: boolean;
        code?: string;
        error?: string;
      };

      expect(res.success).toBe(false);
      expect(res.code).toBe("OBJECT_ALREADY_EXISTS");
      expect(res.error).toContain(`relkind='${relkind}'`);
      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["r", "p"])(
    "pg_migration_init returns tableCreated=false for table relkind '%s'",
    async (relkind) => {
      const mockAdapter = createMockPostgresAdapter();
      mockAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ relkind }] })
        .mockResolvedValueOnce({ rows: [{ count: 2 }] });
      const tool = getMigrationTools(
        mockAdapter as unknown as PostgresAdapter,
      ).find((t) => t.name === "pg_migration_init")!;

      const res = (await tool.handler({}, createMockRequestContext())) as {
        success: boolean;
        tableCreated?: boolean;
        existingRecords?: number;
      };

      expect(res.success).toBe(true);
      expect(res.tableCreated).toBe(false);
      expect(res.existingRecords).toBe(2);
      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(2);
    },
  );

  it("ensureTrackingTable and pg_migration_record fail closed for materialized view relkind 'm'", async () => {
    const helperAdapter = createMockPostgresAdapter();
    helperAdapter.executeQuery.mockResolvedValueOnce({ rows: [{ relkind: "m" }] });
    await expect(
      ensureTrackingTable(helperAdapter as unknown as PostgresAdapter),
    ).rejects.toThrow(ValidationError);

    const recordAdapter = createMockPostgresAdapter();
    recordAdapter.executeQuery.mockResolvedValueOnce({ rows: [{ relkind: "m" }] });
    const tool = getMigrationTools(
      recordAdapter as unknown as PostgresAdapter,
    ).find((t) => t.name === "pg_migration_record")!;

    const res = (await tool.handler(
      { version: "1.0.0", migrationSql: "SELECT 1;" },
      createMockRequestContext(),
    )) as { success: boolean; code?: string; error?: string };

    expect(res.success).toBe(false);
    expect(res.code).toBe("OBJECT_ALREADY_EXISTS");
    expect(res.error).toContain("relkind='m'");
    expect(recordAdapter.executeQuery).toHaveBeenCalledTimes(1);
  });

  it.each(["", "   "])(
    "pg_migration_init and pg_migration_status normalize blank schema '%s' to 'public'",
    async (blankSchema) => {
      const initAdapter = createMockPostgresAdapter();
      initAdapter.executeQuery
        .mockResolvedValueOnce({ rows: [{ relkind: "r" }] })
        .mockResolvedValueOnce({ rows: [{ count: 1 }] });
      const initTool = getMigrationTools(
        initAdapter as unknown as PostgresAdapter,
      ).find((t) => t.name === "pg_migration_init")!;

      const initRes = (await initTool.handler(
        { schema: blankSchema },
        createMockRequestContext(),
      )) as { success: boolean; tableName?: string; existingRecords?: number };

      expect(initRes.success).toBe(true);
      expect(initRes.tableName).toBe('"public"."_mcp_schema_versions"');
      expect(initRes.existingRecords).toBe(1);
      expect(initAdapter.executeQuery.mock.calls[0]?.[1]).toEqual([
        "public",
        "_mcp_schema_versions",
      ]);

      const statusAdapter = createMockPostgresAdapter();
      statusAdapter.executeQuery.mockResolvedValueOnce({
        rows: [{ table_exists: false }],
      });
      const statusTool = getMigrationTools(
        statusAdapter as unknown as PostgresAdapter,
      ).find((t) => t.name === "pg_migration_status")!;

      const statusRes = (await statusTool.handler(
        { schema: blankSchema },
        createMockRequestContext(),
      )) as { success: boolean; initialized?: boolean };

      expect(statusRes.success).toBe(true);
      expect(statusRes.initialized).toBe(false);
      expect(statusAdapter.executeQuery.mock.calls[0]?.[1]).toEqual([
        "public",
        "_mcp_schema_versions",
      ]);
    },
  );

  it("pg_migration_history returns SCHEMA_NOT_FOUND for nonexistent non-public schema", async () => {
    const adapter = createMockPostgresAdapter();
    adapter.executeQuery.mockResolvedValueOnce({
      rows: [{ schema_exists: false }],
    });
    const historyTool = getMigrationTools(
      adapter as unknown as PostgresAdapter,
    ).find((t) => t.name === "pg_migration_history")!;

    const res = (await historyTool.handler(
      { schema: "nonexistent_schema_xyz" },
      createMockRequestContext(),
    )) as { success: boolean; code?: string; error?: string };

    expect(res.success).toBe(false);
    expect(res.code).toBe("SCHEMA_NOT_FOUND");
    expect(res.error).toContain("nonexistent_schema_xyz");
  });

  it("pg_migration_apply avoids double period when formatted error ends with a period", async () => {
    const adapter = createMockPostgresAdapter();
    const mockClient = {};
    adapter.beginTransaction.mockResolvedValueOnce("tx-1");
    adapter.getTransactionConnection.mockReturnValueOnce(mockClient);
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ relkind: "r" }] }) // ensureTrackingTable
      .mockResolvedValueOnce({ rows: [] }) // checkDuplicateHash
      .mockResolvedValueOnce({ rows: [] }); // recordMigrationFailure
    adapter.executeOnConnection.mockRejectedValueOnce(
      new Error('relation "nonexistent_table_xyz" does not exist.'),
    );

    const applyTool = getMigrationTools(
      adapter as unknown as PostgresAdapter,
    ).find((t) => t.name === "pg_migration_apply")!;

    const res = (await applyTool.handler(
      {
        version: "test-apply-fail",
        migrationSql: "ALTER TABLE nonexistent_table_xyz ADD COLUMN c INT;",
      },
      createMockRequestContext(),
    )) as { success: boolean; error?: string };

    expect(res.success).toBe(false);
    expect(res.error).toContain("Transaction was rolled back.");
    expect(res.error).not.toContain("..");
  });

  it.each([
    ["pg_migration_record", { version: "   ", migrationSql: "SELECT 1" }],
    ["pg_migration_record", { version: "1.0.0", migrationSql: "   " }],
    ["pg_migration_apply", { version: "", migrationSql: "SELECT 1" }],
    ["pg_migration_apply", { version: "1.0.0", migrationSql: "\t\n" }],
  ])(
    "%s rejects blank/whitespace-only version or migrationSql with VALIDATION_ERROR",
    async (toolName, args) => {
      const adapter = createMockPostgresAdapter();
      const tool = getMigrationTools(
        adapter as unknown as PostgresAdapter,
      ).find((t) => t.name === toolName)!;

      const res = (await tool.handler(args, createMockRequestContext())) as {
        success: boolean;
        error?: string;
        code?: string;
        category?: string;
        recoverable?: boolean;
      };

      expect(res.success).toBe(false);
      expect(res.code).toBe("VALIDATION_ERROR");
      expect(res.category).toBe("validation");
      expect(res.recoverable).toBe(false);
      expect(res.error).toContain("must not be empty or whitespace-only");
      expect(adapter.executeQuery).not.toHaveBeenCalled();
    },
  );
});
