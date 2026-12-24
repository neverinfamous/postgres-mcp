/**
 * Unit tests for progress notification extraction, validation-before-progress
 * ordering, Code Mode progress propagation, and newly instrumented tools.
 */

import { describe, it, expect, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { RequestContext, ToolDefinition } from "../types/index.js";
import { registerSingleTool } from "../adapters/mcp-registry.js";
import { createCopyExportTool } from "../adapters/postgresql/tools/backup/copy.js";
import { createClusterTool } from "../adapters/postgresql/tools/admin/config-tools.js";
import { createAnalyzeTool } from "../adapters/postgresql/tools/admin/vacuum-tools.js";
import { createReindexTool } from "../adapters/postgresql/tools/admin/backend-tools.js";
import { createBatchInsertTool } from "../adapters/postgresql/tools/core/convenience.js";
import { createVectorClusterTool } from "../adapters/postgresql/tools/vector/cluster.js";
import { createVectorCreateIndexTool } from "../adapters/postgresql/tools/vector/search.js";
import { getTransactionTools } from "../adapters/postgresql/tools/transactions.js";
import { createMigrationApplyTool } from "../adapters/postgresql/tools/migration/migration.js";
import { createMigrationRollbackTool } from "../adapters/postgresql/tools/migration/migration-query.js";
import { createPartmanRunMaintenanceTool } from "../adapters/postgresql/tools/partman/maintenance.js";
import { createPartmanPartitionDataTool } from "../adapters/postgresql/tools/partman/operations.js";
import { createPartmanUndoPartitionTool } from "../adapters/postgresql/tools/partman/retention.js";
import { runInCodeModeProgressContext } from "../codemode/progress-context.js";
import { createGroupApi } from "../codemode/api/group-api.js";

function createRecordingContext() {
  const events: { progress: number; total?: number; message?: string }[] = [];
  const controller = new AbortController();
  const context: RequestContext = {
    timestamp: new Date(),
    requestId: "req-progress-test",
    progressToken: "tok-test",
    signal: controller.signal,
    sendNotification: async (n) => {
      events.push({
        progress: n.params.progress,
        ...(n.params.total !== undefined ? { total: n.params.total } : {}),
        ...(n.params.message !== undefined ? { message: n.params.message } : {}),
      });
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
    createContext: vi.fn(
      (requestId?: string, server?: unknown, progressToken?: string | number) => {
        const ctx: RequestContext = {
          timestamp: new Date(),
          requestId: requestId ?? "req-1",
          ...(server !== undefined ? { server } : {}),
          ...(progressToken !== undefined ? { progressToken } : {}),
        };
        return ctx;
      },
    ),
  };
  return adapter as unknown as PostgresAdapter & {
    executeQuery: ReturnType<typeof vi.fn>;
    executeReadQuery: ReturnType<typeof vi.fn>;
    executeOnConnection: ReturnType<typeof vi.fn>;
  };
}

describe("MCP Registry progressToken & signal extraction", () => {
  it("ignores empty or non-finite progressTokens and forwards AbortSignal", async () => {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    const receivedContexts: RequestContext[] = [];
    let registeredCallback: ((args: unknown, extra: unknown) => Promise<unknown>) | undefined;

    const origRegisterTool = server.registerTool.bind(server);
    vi.spyOn(server, "registerTool").mockImplementation(((name: string, opts: unknown, cb: (args: unknown, extra: unknown) => Promise<unknown>) => {
      registeredCallback = cb;
      return origRegisterTool(name, opts as never, cb as never);
    }) as never);

    const adapter = createMockAdapter();
    const dummyTool: ToolDefinition = {
      name: "pg_dummy_probe",
      description: "Probe",
      group: "core",
      annotations: { readOnlyHint: true },
      handler: async (_params: unknown, ctx: RequestContext) => {
        receivedContexts.push(ctx);
        return { ok: true };
      },
    };
    registerSingleTool(adapter, server, dummyTool);
    expect(registeredCallback).toBeDefined();

    const ac = new AbortController();
    await registeredCallback!({}, { mcpReq: { _meta: { progressToken: "" }, signal: ac.signal } });
    await registeredCallback!({}, { mcpReq: { _meta: { progressToken: Number.NaN } } });
    await registeredCallback!({}, { mcpReq: { _meta: { progressToken: Number.POSITIVE_INFINITY } } });
    await registeredCallback!({}, { mcpReq: { _meta: { progressToken: Number.NEGATIVE_INFINITY } } });
    await registeredCallback!({}, { mcpReq: { _meta: { progressToken: 0 } } });
    await registeredCallback!({}, { mcpReq: { _meta: { progressToken: "valid-1" }, signal: ac.signal } });

    expect(receivedContexts[0]?.progressToken).toBeUndefined();
    expect(receivedContexts[0]?.signal).toBe(ac.signal);
    expect(receivedContexts[1]?.progressToken).toBeUndefined();
    expect(receivedContexts[2]?.progressToken).toBeUndefined();
    expect(receivedContexts[3]?.progressToken).toBeUndefined();
    expect(receivedContexts[4]?.progressToken).toBe(0);
    expect(receivedContexts[5]?.progressToken).toBe("valid-1");
  });
});

describe("Validation-before-progress & completion sequences", () => {
  it("pg_copy_export emits 0 progress on invalid/binary format and emits 3/3 on empty rows", async () => {
    const adapter = createMockAdapter();
    const tool = createCopyExportTool(adapter);

    const recBinary = createRecordingContext();
    const binRes = (await tool.handler(
      { query: "SELECT 1", format: "binary" },
      recBinary.context,
    )) as { success?: boolean };
    expect(binRes.success).toBe(false);
    expect(recBinary.events).toHaveLength(0);

    const recEmpty = createRecordingContext();
    const emptyRes = (await tool.handler(
      { query: "SELECT 1 WHERE false", format: "csv" },
      recEmpty.context,
    )) as { success?: boolean; rowCount?: number };
    expect(emptyRes.success).toBe(true);
    expect(emptyRes.rowCount).toBe(0);
    expect(recEmpty.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  it("pg_cluster, pg_analyze, and pg_reindex do not emit progress on validation errors", async () => {
    const adapter = createMockAdapter();

    const recCluster = createRecordingContext();
    await createClusterTool(adapter).handler({ table: 123 }, recCluster.context);
    expect(recCluster.events).toHaveLength(0);

    const recAnalyze = createRecordingContext();
    await createAnalyzeTool(adapter).handler({ columns: ["id"] }, recAnalyze.context);
    expect(recAnalyze.events).toHaveLength(0);

    const recReindex = createRecordingContext();
    await createReindexTool(adapter).handler({ target: "table" }, recReindex.context);
    expect(recReindex.events).toHaveLength(0);
  });
});

describe("Code Mode progress propagation", () => {
  it("forwards progressToken, sendNotification, signal, and sets isCodeMode: true", async () => {
    const adapter = createMockAdapter();
    const rec = createRecordingContext();
    let capturedCtx: RequestContext | undefined;

    const fakeTool: ToolDefinition = {
      name: "pg_fake_op",
      description: "Fake",
      group: "core",
      annotations: { readOnlyHint: true },
      handler: async (_params: unknown, ctx: RequestContext) => {
        capturedCtx = ctx;
        return { ok: true };
      },
    };

    const api = createGroupApi(adapter, "core", [fakeTool], null);
    await runInCodeModeProgressContext(rec.context, () => api["fakeOp"]!({}));

    expect(capturedCtx?.progressToken).toBe("tok-test");
    expect(capturedCtx?.sendNotification).toBe(rec.context.sendNotification);
    expect(capturedCtx?.signal).toBe(rec.context.signal);
    expect(capturedCtx?.isCodeMode).toBe(true);
  });
});

describe("Newly instrumented long-running & iterative tools", () => {
  it("pg_vector_cluster emits per-iteration progress", async () => {
    const adapter = createMockAdapter();
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ udt_name: "vector" }] }) // checkVectorColumnType
      .mockResolvedValueOnce({ rows: [{ vec: "[1,0]" }, { vec: "[0,1]" }] }) // sample
      .mockResolvedValueOnce({ rows: [{ new_centroid: "[0.9,0.1]" }] })
      .mockResolvedValueOnce({ rows: [{ new_centroid: "[0.7,0.3]" }] })
      .mockResolvedValueOnce({ rows: [{ new_centroid: "[0.5,0.5]" }] });

    const rec = createRecordingContext();
    const res = (await createVectorClusterTool(adapter).handler(
      { table: "items", column: "embedding", k: 2, iterations: 3 },
      rec.context,
    )) as { success?: boolean };

    expect(res.success).toBe(true);
    expect(rec.events.map((e) => [e.progress, e.total])).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  it("pg_vector_create_index emits 1/2 and 2/2", async () => {
    const adapter = createMockAdapter();
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ exists: true }] })
      .mockResolvedValueOnce({ rows: [{ column_name: "embedding" }] })
      .mockResolvedValueOnce({ rows: [] });

    const rec = createRecordingContext();
    const res = (await createVectorCreateIndexTool(adapter).handler(
      { table: "items", column: "embedding", type: "hnsw" },
      rec.context,
    )) as { success?: boolean };

    expect(res.success).toBe(true);
    expect(rec.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });

  it("pg_transaction_execute emits per-statement progress", async () => {
    const adapter = createMockAdapter();
    const txTool = getTransactionTools(adapter).find(
      (t) => t.name === "pg_transaction_execute",
    )!;
    const rec = createRecordingContext();
    const res = (await txTool.handler(
      {
        statements: [
          { sql: "INSERT INTO t VALUES (1)" },
          { sql: "INSERT INTO t VALUES (2)" },
        ],
      },
      rec.context,
    )) as { success?: boolean; statementsExecuted?: number };

    expect(res.success).toBe(true);
    expect(res.statementsExecuted).toBe(2);
    expect(rec.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });

  it("pg_migration_apply and pg_migration_rollback emit 1/3..3/3", async () => {
    const adapter = createMockAdapter();
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_exists: true }] }) // ensureTrackingTable
      .mockResolvedValueOnce({ rows: [] }); // checkDuplicateHash
    adapter.executeOnConnection
      .mockResolvedValueOnce({ rows: [] }) // migrationSql
      .mockResolvedValueOnce({ rows: [{ id: 1, version: "1.0.0" }] }); // insert

    const recApply = createRecordingContext();
    const applyRes = (await createMigrationApplyTool(adapter).handler(
      { version: "1.0.0", migrationSql: "CREATE TABLE m (id INT);" },
      recApply.context,
    )) as { success?: boolean };
    expect(applyRes.success).toBe(true);
    expect(recApply.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);

    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_exists: true }] }) // ensureTrackingTable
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
    adapter.executeOnConnection.mockResolvedValue({ rows: [] });

    const recRollback = createRecordingContext();
    const rbRes = (await createMigrationRollbackTool(adapter).handler(
      { version: "1.0.0" },
      recRollback.context,
    )) as { success?: boolean };
    expect(rbRes.success).toBe(true);
    expect(recRollback.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  it("pg_partman_run_maintenance, pg_partman_partition_data, and pg_partman_undo_partition emit progress", async () => {
    const adapter = createMockAdapter();
    // pg_partman_run_maintenance single
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] }) // getPartmanSchema
      .mockResolvedValueOnce({ rows: [{ exists: true }] }) // checkTableExists
      .mockResolvedValueOnce({ rows: [{ 1: 1 }] }) // configCheck
      .mockResolvedValueOnce({ rows: [] }); // run_maintenance
    const recMaint = createRecordingContext();
    const maintRes = (await createPartmanRunMaintenanceTool(adapter).handler(
      { parentTable: "public.events" },
      recMaint.context,
    )) as { success?: boolean };
    expect(maintRes.success).toBe(true);
    expect(recMaint.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 2],
      [2, 2],
    ]);

    // pg_partman_partition_data
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ exists: true }] }) // checkTableExists
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] }) // getPartmanSchema
      .mockResolvedValueOnce({ rows: [{ parent_table: "public.events" }] }) // assertPartmanConfigExists
      .mockResolvedValueOnce({ rows: [{ count: "5" }] }) // countDefaultRows before
      .mockResolvedValueOnce({ rows: [] }) // callPartmanProcedure
      .mockResolvedValueOnce({ rows: [{ count: "0" }] }); // countDefaultRows after
    const recPartData = createRecordingContext();
    const partDataRes = (await createPartmanPartitionDataTool(adapter).handler(
      { parentTable: "public.events" },
      recPartData.context,
    )) as { success?: boolean };
    expect(partDataRes.success).toBe(true);
    expect(recPartData.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);

    // pg_partman_undo_partition
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] }) // getPartmanSchema
      .mockResolvedValueOnce({ rows: [{ exists: true }] }) // checkTableExists parent
      .mockResolvedValueOnce({ rows: [{ exists: true }] }) // checkTableExists target
      .mockResolvedValueOnce({ rows: [] }); // callPartmanProcedure
    const recUndo = createRecordingContext();
    const undoRes = (await createPartmanUndoPartitionTool(adapter).handler(
      { parentTable: "public.events", targetTable: "public.events_archive" },
      recUndo.context,
    )) as { success?: boolean };
    expect(undoRes.success).toBe(true);
    expect(recUndo.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });

  it("pg_batch_insert emits progress for default-values loop", async () => {
    const adapter = createMockAdapter();
    adapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ 1: 1 }] }) // schema exists
      .mockResolvedValueOnce({ rows: [{ 1: 1 }] }) // table exists
      .mockResolvedValue({ rows: [], rowsAffected: 1 });

    const rec = createRecordingContext();
    const res = (await createBatchInsertTool(adapter).handler(
      { table: "seq_only", rows: [{}, {}, {}] },
      rec.context,
    )) as { success?: boolean; insertedCount?: number };

    expect(res.success).toBe(true);
    expect(res.insertedCount).toBe(3);
    expect(rec.events.map((e) => [e.progress, e.total])).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });
});
