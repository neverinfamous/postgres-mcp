/**
 * Regression tests for progress notification edge cases:
 * - pg_audit_restore_backup 4-step lifecycle, commit-failure guard, and abort cancellation
 * - AbortSignal cancellation in pg_vector_cluster, pg_transaction_execute, and pg_batch_insert
 * - pg_migration_rollback dryRun: true (0 progress events)
 * - pg_partman_run_maintenance all-tables mode
 */

import { describe, it, expect, vi } from "vitest";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { BackupManager } from "../audit/backup-manager.js";
import type { RequestContext } from "../types/index.js";
import { createAuditRestoreBackupTool } from "../adapters/postgresql/tools/backup/audit-backup.js";
import { createVectorClusterTool } from "../adapters/postgresql/tools/vector/cluster.js";
import { getTransactionTools } from "../adapters/postgresql/tools/transactions.js";
import { createBatchInsertTool } from "../adapters/postgresql/tools/core/convenience.js";
import { createMigrationRollbackTool } from "../adapters/postgresql/tools/migration/migration-query.js";
import { createPartmanRunMaintenanceTool } from "../adapters/postgresql/tools/partman/management.js";

function createRecordingContext(onNotify?: (progress: number, total?: number) => void) {
  const events: { progress: number; total?: number; message?: string }[] = [];
  const controller = new AbortController();
  const context: RequestContext = {
    timestamp: new Date(),
    requestId: "req-regression-test",
    progressToken: "tok-reg",
    signal: controller.signal,
    sendNotification: async (n) => {
      events.push({
        progress: n.params.progress,
        ...(n.params.total !== undefined ? { total: n.params.total } : {}),
        ...(n.params.message !== undefined ? { message: n.params.message } : {}),
      });
      onNotify?.(n.params.progress, n.params.total);
    },
  };
  return { context, events, controller };
}

function createMockAdapter() {
  const txClient = {};
  const adapter = {
    name: "postgres-mock",
    executeQuery: vi.fn().mockResolvedValue({ rows: [], rowsAffected: 1 }),
    executeReadQuery: vi.fn().mockResolvedValue({ rows: [], fields: [] }),
    executeOnConnection: vi.fn().mockResolvedValue({ rows: [], rowsAffected: 1 }),
    beginTransaction: vi.fn().mockResolvedValue("tx-1"),
    getTransactionConnection: vi.fn().mockReturnValue(txClient),
    getTransactionRecord: vi.fn().mockReturnValue({ client: txClient, readOnly: false }),
    commitTransaction: vi.fn().mockResolvedValue(undefined),
    rollbackTransaction: vi.fn().mockResolvedValue(undefined),
    invalidateSchemaCache: vi.fn(),
    invalidateTableCache: vi.fn(),
    getAuditInterceptor: vi.fn().mockReturnValue(null),
    getConnectedDatabaseName: vi.fn().mockReturnValue("postgres"),
  };
  return adapter as unknown as PostgresAdapter & {
    executeQuery: ReturnType<typeof vi.fn>;
    executeOnConnection: ReturnType<typeof vi.fn>;
    commitTransaction: ReturnType<typeof vi.fn>;
    rollbackTransaction: ReturnType<typeof vi.fn>;
  };
}

function createMockBackupManager(statementCount = 12): BackupManager {
  const data = Array.from(
    { length: statementCount },
    (_, i) => `INSERT INTO "public"."items" (id) VALUES (${String(i + 1)})`,
  ).join(";\n");
  return {
    getSnapshot: vi.fn().mockResolvedValue({
      ddl: 'CREATE TABLE "public"."items" (id INT);',
      data: `${data};`,
      metadata: {
        schema: "public",
        target: "items",
        tool: "pg_drop_table",
        timestamp: "2026-01-01T00:00:00Z",
        type: "ddl+data",
      },
    }),
  } as unknown as BackupManager;
}

describe("pg_audit_restore_backup 4-step lifecycle & guards", () => {
  it("emits 1/4..4/4 with intermediate data progress and 4/4 strictly after commit", async () => {
    const adapter = createMockAdapter();
    const order: string[] = [];
    adapter.commitTransaction.mockImplementation(async () => {
      order.push("commit");
    });

    const rec = createRecordingContext((progress, total) => {
      order.push(`progress:${String(progress)}/${String(total ?? 0)}`);
    });
    const tool = createAuditRestoreBackupTool(adapter, createMockBackupManager(12));
    const res = (await tool.handler(
      { filename: "snap.json", confirm: true },
      rec.context,
    )) as { success?: boolean; dataRowsInserted?: number };

    expect(res.success).toBe(true);
    expect(res.dataRowsInserted).toBe(12);
    expect(rec.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 4],
      [2, 4],
      [2, 4],
      [3, 4],
      [4, 4],
    ]);
    expect(rec.events[2]?.message).toContain("10/12 statements");
    const commitIdx = order.indexOf("commit");
    const completeIdx = order.indexOf("progress:4/4");
    expect(commitIdx).toBeGreaterThan(-1);
    expect(completeIdx).toBeGreaterThan(commitIdx);
  });

  it("never emits 4/4 and rolls back when commitTransaction fails", async () => {
    const adapter = createMockAdapter();
    adapter.commitTransaction.mockRejectedValueOnce(new Error("deferred constraint failed"));

    const rec = createRecordingContext();
    const tool = createAuditRestoreBackupTool(adapter, createMockBackupManager(2));
    const res = (await tool.handler(
      { filename: "snap.json", confirm: true },
      rec.context,
    )) as { success?: boolean };

    expect(res.success).toBe(false);
    expect(adapter.rollbackTransaction).toHaveBeenCalledWith("tx-1");
    expect(rec.events.map((e) => e.progress)).toEqual([1, 2, 3]);
  });

  it("aborts mid-data-restore and rolls back when signal is aborted", async () => {
    const adapter = createMockAdapter();
    const rec = createRecordingContext();
    let stmtCalls = 0;
    adapter.executeOnConnection.mockImplementation(async () => {
      stmtCalls += 1;
      if (stmtCalls === 2) {
        rec.controller.abort();
      }
      return { rows: [], rowsAffected: 1 };
    });

    const tool = createAuditRestoreBackupTool(adapter, createMockBackupManager(5));
    const res = (await tool.handler(
      { filename: "snap.json", confirm: true },
      rec.context,
    )) as { success?: boolean; error?: string };

    expect(res.success).toBe(false);
    expect(res.error).toContain("cancelled");
    expect(adapter.rollbackTransaction).toHaveBeenCalledWith("tx-1");
    // 1 DDL + 1 INSERT before abort stopped statement 2
    expect(stmtCalls).toBe(2);
  });
});

describe("AbortSignal cancellation in newly instrumented loops", () => {
  it("pg_vector_cluster stops remaining iterations when signal aborts", async () => {
    const adapter = createMockAdapter();
    const rec = createRecordingContext();
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ 1: 1 }] })
      .mockResolvedValueOnce({ rows: [{ udt_name: "vector" }] })
      .mockResolvedValueOnce({ rows: [{ vec: "[1,0]" }, { vec: "[0,1]" }] })
      .mockImplementation(async () => {
        rec.controller.abort();
        return { rows: [{ new_centroid: "[0.5,0.5]" }] };
      });

    const res = (await createVectorClusterTool(adapter).handler(
      { table: "items", column: "embedding", k: 2, iterations: 5 },
      rec.context,
    )) as { success?: boolean };

    expect(res.success).toBe(true);
    // 3 setup queries + 1 K-means iteration (remaining 4 skipped)
    expect(adapter.executeQuery).toHaveBeenCalledTimes(4);
    expect(rec.events.map((e) => [e.progress, e.total])).toEqual([[0, 5]]);
  });

  it("pg_transaction_execute aborts and rolls back when signal is aborted", async () => {
    const adapter = createMockAdapter();
    const rec = createRecordingContext();
    rec.controller.abort();

    const txTool = getTransactionTools(adapter).find(
      (t) => t.name === "pg_transaction_execute",
    )!;
    const res = (await txTool.handler(
      { statements: [{ sql: "INSERT INTO t VALUES (1)" }] },
      rec.context,
    )) as { success?: boolean; error?: string };

    expect(res.success).toBe(false);
    expect(res.error).toContain("cancelled");
    expect(adapter.rollbackTransaction).toHaveBeenCalledWith("tx-1");
    expect(adapter.executeOnConnection).not.toHaveBeenCalled();
  });

  it("pg_batch_insert default-values loop stops when signal aborts", async () => {
    const adapter = createMockAdapter();
    const rec = createRecordingContext();
    let inserts = 0;
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ 1: 1 }] })
      .mockResolvedValueOnce({ rows: [{ 1: 1 }] })
      .mockImplementation(async () => {
        inserts += 1;
        rec.controller.abort();
        return { rows: [], rowsAffected: 1 };
      });

    const result = (await createBatchInsertTool(adapter).handler(
      { table: "seq_only", rows: [{}, {}, {}] },
      rec.context,
    )) as { success: boolean; error?: string };
    expect(result.success).toBe(false);
    expect(result.error).toContain("cancelled");
    expect(inserts).toBe(1);
  });
});

describe("Migration dryRun & partman all-tables mode", () => {
  it("pg_migration_rollback with dryRun: true emits 0 progress events", async () => {
    const adapter = createMockAdapter();
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_exists: true }] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 1,
            version: "1.0.0",
            status: "applied",
            rollback_sql: "DROP TABLE m;",
          },
        ],
      });

    const rec = createRecordingContext();
    const res = (await createMigrationRollbackTool(adapter).handler(
      { version: "1.0.0", dryRun: true },
      rec.context,
    )) as { success?: boolean; dryRun?: boolean };

    expect(res.success).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(rec.events).toHaveLength(0);
  });

  it("pg_partman_run_maintenance emits per-table progress in all-tables mode", async () => {
    const adapter = createMockAdapter();
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] }) // getPartmanSchema
      .mockResolvedValueOnce({
        rows: [
          { parent_table: "public.events" },
          { parent_table: "public.orphaned" },
        ],
      }) // part_config
      .mockResolvedValueOnce({ rows: [{ exists: true }] }) // checkTableExists events
      .mockResolvedValueOnce({ rows: [] }) // run_maintenance events
      .mockResolvedValueOnce({ rows: [] }); // checkTableExists orphaned

    const rec = createRecordingContext();
    const res = (await createPartmanRunMaintenanceTool(adapter).handler(
      {},
      rec.context,
    )) as { success?: boolean; maintained?: string[] };

    expect(res.success).toBe(true);
    expect(res.maintained).toEqual(["public.events"]);
    expect(rec.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });
});
