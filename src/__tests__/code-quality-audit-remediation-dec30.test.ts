/**
 * Regression tests for Dec 30 fresh code-quality audit remediations.
 */

import { describe, expect, it, vi } from "vitest";
import { createVectorCreateIndexTool } from "../adapters/postgresql/tools/vector/search.js";
import { createCronAlterJobTool } from "../adapters/postgresql/tools/cron/management.js";
import { createUptimeTool } from "../adapters/postgresql/tools/monitoring/server-info.js";
import { UptimeOutputSchema } from "../adapters/postgresql/schemas/monitoring-output.js";
import { fetchPartitionClause } from "../adapters/postgresql/tools/backup/dump-helpers.js";
import { createAuditRestoreBackupTool } from "../adapters/postgresql/tools/backup/audit-backup.js";
import {
  createAnalyzeTool,
  createVacuumAnalyzeTool,
  createVacuumTool,
} from "../adapters/postgresql/tools/admin/vacuum-tools.js";
import type { BackupManager } from "../audit/backup-manager.js";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { RequestContext } from "../types/index.js";

function makeContext(): RequestContext {
  return { timestamp: new Date(), requestId: "test-dec30" };
}

function makeAdapter(
  executeQuery: ReturnType<typeof vi.fn>,
  overrides?: Partial<Record<string, unknown>>,
): PostgresAdapter {
  return {
    executeQuery,
    executeReadQuery: executeQuery,
    ...overrides,
  } as unknown as PostgresAdapter;
}

describe("code-quality audit remediation (Dec 30)", () => {
  it("pg_vector_create_index re-checks pg_class.relkind on concurrent 42P07", async () => {
    let relkindCalls = 0;
    const executeQuery = vi.fn(async (sql: string) => {
      if (sql.includes("information_schema.tables")) {
        return { rows: [{ exists: true }] };
      }
      if (sql.includes("information_schema.columns")) {
        return { rows: [{ data_type: "USER-DEFINED", udt_name: "vector" }] };
      }
      if (sql.includes("pg_class c JOIN pg_namespace n")) {
        relkindCalls += 1;
        // First pre-check sees nothing; post-42P07 re-check sees conflicting table
        return relkindCalls === 1 ? { rows: [] } : { rows: [{ relkind: "r" }] };
      }
      if (sql.startsWith("CREATE INDEX")) {
        const err = Object.assign(new Error("relation already exists"), {
          code: "42P07",
        });
        throw err;
      }
      return { rows: [] };
    });

    const tool = createVectorCreateIndexTool(makeAdapter(executeQuery));
    const result = (await tool.handler(
      {
        table: "items",
        column: "embedding",
        type: "hnsw",
        indexName: "idx_items_emb",
        ifNotExists: true,
      },
      makeContext(),
    )) as Record<string, unknown>;

    expect(result["success"]).toBe(false);
    expect(result["code"]).toBe("RELATION_CONFLICT");
    expect(relkindCalls).toBe(2);
  });

  it("pg_vector_create_index returns alreadyExists when concurrent 42P07 is an index", async () => {
    let relkindCalls = 0;
    const executeQuery = vi.fn(async (sql: string) => {
      if (sql.includes("information_schema.tables")) {
        return { rows: [{ exists: true }] };
      }
      if (sql.includes("information_schema.columns")) {
        return { rows: [{ data_type: "USER-DEFINED", udt_name: "vector" }] };
      }
      if (sql.includes("pg_class c JOIN pg_namespace n")) {
        relkindCalls += 1;
        return relkindCalls === 1 ? { rows: [] } : { rows: [{ relkind: "i" }] };
      }
      if (sql.startsWith("CREATE INDEX")) {
        throw Object.assign(new Error("relation already exists"), {
          code: "42P07",
        });
      }
      return { rows: [] };
    });

    const tool = createVectorCreateIndexTool(makeAdapter(executeQuery));
    const result = (await tool.handler(
      {
        table: "items",
        column: "embedding",
        type: "hnsw",
        indexName: "idx_items_emb",
        ifNotExists: true,
      },
      makeContext(),
    )) as Record<string, unknown>;

    expect(result["success"]).toBe(true);
    expect(result["alreadyExists"]).toBe(true);
    expect(relkindCalls).toBe(2);
  });

  it("pg_cron_alter_job sanitizes control characters and redacts SQL literals in echoed command", async () => {
    const executeQuery = vi.fn(async () => ({ rows: [] }));
    const tool = createCronAlterJobTool(makeAdapter(executeQuery));

    const result = (await tool.handler(
      {
        jobId: 1,
        command: "UPDATE users SET pw = 'secret\u202evalue'\x07",
      },
      makeContext(),
    )) as { success: boolean; changes?: { command?: string } };

    expect(result.success).toBe(true);
    expect(result.changes?.command).toBeDefined();
    expect(result.changes?.command).not.toContain("secret");
    expect(result.changes?.command).not.toContain("\u202e");
    expect(result.changes?.command).not.toContain("\x07");
    expect(executeQuery).toHaveBeenCalledWith(
      "SELECT cron.alter_job($1, $2, $3, $4, $5, $6)",
      [1, null, "UPDATE users SET pw = 'secret\u202evalue'\x07", null, null, null],
    );
  });

  it("pg_uptime normalizes Date start_time to ISO string matching UptimeOutputSchema", async () => {
    const startDate = new Date("2026-12-30T10:00:00.000Z");
    const executeQuery = vi.fn(async () => ({
      rows: [{ start_time: startDate, total_seconds: 90.25 }],
    }));

    const tool = createUptimeTool(makeAdapter(executeQuery));
    const result = (await tool.handler({}, makeContext())) as Record<
      string,
      unknown
    >;

    expect(result["success"]).toBe(true);
    expect(result["start_time"]).toBe("2026-12-30T10:00:00.000Z");
    const parsed = UptimeOutputSchema.safeParse(result);
    expect(parsed.success).toBe(true);
  });

  it("fetchPartitionClause uses Map lookup and ignores prototype keys", async () => {
    const executeQuery = vi.fn(async () => ({
      rows: [{ partstrat: "toString", partition_columns: ["created_at"] }],
    }));
    const res = await fetchPartitionClause(
      makeAdapter(executeQuery),
      "public",
      "events",
    );
    expect(res).toEqual({
      clause: ' PARTITION BY RANGE ("created_at")',
      failed: false,
    });
  });

  it("pg_audit_restore_backup rewrites only leading CREATE SEQUENCE statements", async () => {
    let executedDdl = "";
    const fakeClient = { query: vi.fn(async () => ({ rows: [] })) };
    const backupManager = {
      getSnapshot: vi.fn(async () => ({
        metadata: {
          filename: "snap.json",
          target: "items",
          schema: "public",
          type: "table",
          tool: "pg_drop_table",
          timestamp: "2026-12-30T00:00:00.000Z",
          sizeBytes: 100,
        },
        ddl:
          "/* header */ CREATE SEQUENCE \"public\".\"items_id_seq\";\n" +
          "CREATE TABLE \"public\".\"items\" (note text DEFAULT 'CREATE SEQUENCE fake_seq');",
      })),
    };
    const adapter = makeAdapter(vi.fn(async () => ({ rows: [] })), {
      beginTransaction: vi.fn(async () => "tx-1"),
      getTransactionConnection: vi.fn(() => fakeClient),
      executeOnConnection: vi.fn(async (_client: unknown, sql: string) => {
        executedDdl = sql;
        return { rows: [] };
      }),
      commitTransaction: vi.fn(async () => undefined),
      rollbackTransaction: vi.fn(async () => undefined),
      invalidateTableCache: vi.fn(),
    });

    const tool = createAuditRestoreBackupTool(
      adapter,
      backupManager as unknown as BackupManager,
    );
    const result = (await tool.handler(
      { filename: "snap.json", confirm: true },
      makeContext(),
    )) as Record<string, unknown>;

    expect(result["success"]).toBe(true);
    expect(executedDdl).toContain(
      '/* header */ CREATE SEQUENCE IF NOT EXISTS "public"."items_id_seq";',
    );
    expect(executedDdl).not.toContain(";;");
    expect(executedDdl).toContain("DEFAULT 'CREATE SEQUENCE fake_seq'");
    expect(executedDdl).not.toContain(
      "DEFAULT 'CREATE SEQUENCE IF NOT EXISTS fake_seq'",
    );
  });

  it("pg_vacuum, pg_vacuum_analyze, and pg_analyze return structured validation errors", async () => {
    const adapter = makeAdapter(vi.fn(async () => ({ rows: [] })));
    for (const factory of [
      createVacuumTool,
      createVacuumAnalyzeTool,
      createAnalyzeTool,
    ]) {
      const tool = factory(adapter);
      const res = (await tool.handler(
        { schema: "public" },
        makeContext(),
      )) as Record<string, unknown>;
      expect(res["success"]).toBe(false);
      expect(res["code"]).toBe("VALIDATION_ERROR");
      expect(res["category"]).toBe("validation");
    }
  });
});
