import { describe, expect, it, vi } from "vitest";
import { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import { createReadQueryTool } from "../adapters/postgresql/tools/core/query.js";
import {
  canInjectSqlPagination,
  decodeOffsetCursor,
  encodeOffsetCursor,
} from "../adapters/postgresql/tools/core/query-pagination.js";
import {
  createCheckVersionTool,
  createConditionalUpdateTool,
  createDisableVersioningTool,
  createEnableVersioningTool,
} from "../adapters/postgresql/tools/core/versioning.js";
import { createTextSearchTool } from "../adapters/postgresql/tools/text/fts.js";
import { sanitizePgFtsQuery } from "../adapters/postgresql/tools/text/fts-helpers.js";
import { getRequiredScope } from "../auth/scope-map.js";
import { registerAdapterTools } from "../adapters/mcp-registry.js";
import { META_GROUPS, TOOL_GROUPS } from "../filtering/tool-constants.js";
import { parseToolFilter } from "../filtering/tool-filter.js";
import { createMockPostgresAdapter, createMockRequestContext } from "./mocks/index.js";

describe("Phase 4: Cursor Pagination, Streaming, FTS Sanitization/Facets & OCC Tools", () => {
  describe("Q1 & A5: pg_read_query cursor pagination and MCP progress streaming", () => {
    it("detects limitable SQL statements at paren depth 0 and rejects malformed cursors", () => {
      expect(canInjectSqlPagination("SELECT id FROM users ORDER BY id")).toBe(true);
      expect(
        canInjectSqlPagination(
          "WITH top_u AS (SELECT id FROM users LIMIT 10) SELECT * FROM top_u",
        ),
      ).toBe(true);
      expect(canInjectSqlPagination("SELECT id FROM users LIMIT 5")).toBe(false);
      expect(canInjectSqlPagination("EXPLAIN SELECT id FROM users")).toBe(false);

      const cursor = encodeOffsetCursor(50);
      expect(decodeOffsetCursor(cursor)).toBe(50);
      expect(() => decodeOffsetCursor("not-valid-base64!!!")).toThrow(
        /Invalid pagination cursor/,
      );
      expect(() =>
        decodeOffsetCursor(
          Buffer.from(JSON.stringify({ offset: -5 })).toString("base64"),
        ),
      ).toThrow(/non-negative safe integer/);
    });

    it("paginates pg_read_query across pages with limit + cursor -> nextCursor", async () => {
      const mockAdapter = createMockPostgresAdapter();
      const tool = createReadQueryTool(mockAdapter as unknown as PostgresAdapter);
      const ctx = createMockRequestContext();

      // Page 1: limit 2 -> fetches LIMIT 3, gets 3 rows, slices to 2 and emits nextCursor
      mockAdapter.executeReadQuery.mockResolvedValueOnce({
        rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
        executionTimeMs: 3,
      });
      const page1 = (await tool.handler(
        { sql: "SELECT id FROM items ORDER BY id;", limit: 2 },
        ctx,
      )) as {
        rows: unknown[];
        rowCount: number;
        truncated?: boolean;
        nextCursor?: string;
      };

      expect(mockAdapter.executeReadQuery).toHaveBeenLastCalledWith(
        "SELECT id FROM items ORDER BY id\nLIMIT 3",
        undefined,
      );
      expect(page1.rows).toEqual([{ id: 1 }, { id: 2 }]);
      expect(page1.rowCount).toBe(2);
      expect(page1.truncated).toBe(true);
      expect(page1.nextCursor).toBeDefined();

      // Page 2: cursor from page 1 -> fetches LIMIT 3 OFFSET 2, gets 1 row, no nextCursor
      mockAdapter.executeReadQuery.mockResolvedValueOnce({
        rows: [{ id: 3 }],
        executionTimeMs: 2,
      });
      const page2 = (await tool.handler(
        {
          sql: "SELECT id FROM items ORDER BY id",
          limit: 2,
          cursor: page1.nextCursor,
        },
        ctx,
      )) as {
        rows: unknown[];
        rowCount: number;
        nextCursor?: string;
      };

      expect(mockAdapter.executeReadQuery).toHaveBeenLastCalledWith(
        "SELECT id FROM items ORDER BY id\nLIMIT 3 OFFSET 2",
        undefined,
      );
      expect(page2.rows).toEqual([{ id: 3 }]);
      expect(page2.nextCursor).toBeUndefined();
    });

    it("streams rows via MCP progress notifications when stream: true and progressToken is present", async () => {
      const mockAdapter = createMockPostgresAdapter();
      const rows = Array.from({ length: 25 }, (_, i) => ({ id: i + 1 }));
      mockAdapter.executeReadQuery.mockResolvedValue({
        rows,
        executionTimeMs: 4,
      });

      const tool = createReadQueryTool(mockAdapter as unknown as PostgresAdapter);
      const notifications: unknown[] = [];
      const streamingCtx = {
        ...createMockRequestContext(),
        progressToken: "tok-stream-1",
        sendNotification: vi.fn(async (n: unknown) => {
          notifications.push(n);
        }),
      };

      const streamedRes = (await tool.handler(
        { sql: "SELECT id FROM items", stream: true, chunkSize: 10 },
        streamingCtx,
      )) as {
        streamed?: boolean;
        chunksEmitted?: number;
        rowCount: number;
        rows?: unknown[];
      };

      expect(streamedRes.streamed).toBe(true);
      expect(streamedRes.chunksEmitted).toBe(3);
      expect(streamedRes.rowCount).toBe(25);
      expect(streamedRes.rows).toBeUndefined();
      expect(notifications).toHaveLength(3);

      // Without progressToken, gracefully falls back to buffered rows
      const bufferedRes = (await tool.handler(
        { sql: "SELECT id FROM items", stream: true, chunkSize: 10 },
        createMockRequestContext(),
      )) as {
        streamed?: boolean;
        rows?: unknown[];
        rowCount: number;
      };
      expect(bufferedRes.streamed).toBeUndefined();
      expect(bufferedRes.rows).toHaveLength(25);
    });

    it("enforces 500-row cap when stream: true is passed without progressToken or inside Code Mode", async () => {
      const mockAdapter = createMockPostgresAdapter();
      const rows = Array.from({ length: 600 }, (_, i) => ({ id: i + 1 }));
      mockAdapter.executeReadQuery.mockResolvedValue({
        rows,
        executionTimeMs: 5,
      });

      const tool = createReadQueryTool(mockAdapter as unknown as PostgresAdapter);

      const noTokenRes = (await tool.handler(
        { sql: "SELECT id FROM items", stream: true },
        createMockRequestContext(),
      )) as {
        streamed?: boolean;
        rows?: unknown[];
        rowCount: number;
        truncated?: boolean;
        nextCursor?: string;
      };
      expect(noTokenRes.streamed).toBeUndefined();
      expect(noTokenRes.rows).toHaveLength(500);
      expect(noTokenRes.rowCount).toBe(500);
      expect(noTokenRes.truncated).toBe(true);
      expect(noTokenRes.nextCursor).toBeDefined();

      const sendNotification = vi.fn().mockResolvedValue(undefined);
      const codeModeRes = (await tool.handler(
        { sql: "SELECT id FROM items", stream: true },
        {
          ...createMockRequestContext(),
          progressToken: "tok-cm",
          sendNotification,
          isCodeMode: true,
        },
      )) as {
        streamed?: boolean;
        rows?: unknown[];
        truncated?: boolean;
      };
      expect(codeModeRes.streamed).toBeUndefined();
      expect(codeModeRes.rows).toHaveLength(500);
      expect(codeModeRes.truncated).toBe(true);
      expect(sendNotification).not.toHaveBeenCalled();
    });

    it("surfaces an error when streaming fails mid-flight or is aborted", async () => {
      const mockAdapter = createMockPostgresAdapter();
      mockAdapter.executeReadQuery.mockResolvedValue({
        rows: Array.from({ length: 15 }, (_, i) => ({ id: i + 1 })),
        executionTimeMs: 2,
      });

      const tool = createReadQueryTool(mockAdapter as unknown as PostgresAdapter);
      const failingRes = (await tool.handler(
        { sql: "SELECT id FROM items", stream: true, chunkSize: 10 },
        {
          ...createMockRequestContext(),
          progressToken: "tok-fail",
          sendNotification: vi.fn().mockRejectedValue(new Error("SSE disconnected")),
        },
      )) as { success?: boolean; error?: string };
      expect(failingRes.success).toBe(false);
      expect(failingRes.error).toContain("SSE disconnected");

      const controller = new AbortController();
      controller.abort();
      const abortedRes = (await tool.handler(
        { sql: "SELECT id FROM items", stream: true, chunkSize: 10 },
        {
          ...createMockRequestContext(),
          progressToken: "tok-aborted",
          sendNotification: vi.fn().mockResolvedValue(undefined),
          signal: controller.signal,
        },
      )) as { success?: boolean; error?: string };
      expect(abortedRes.success).toBe(false);
      expect(abortedRes.error).toContain("cancelled");
    });
  });

  describe("Q1, Q2 & Q4: FTS query sanitization, cursor pagination & includeFacets", () => {
    it("sanitizes unbalanced quotes/parens, control characters, and dangling boolean operators", () => {
      expect(sanitizePgFtsQuery('  AND "postgres\x00 guide  OR  ')).toBe(
        "postgres guide",
      );
      expect(sanitizePgFtsQuery("((vector & & search) |")).toBe(
        "((vector & search))",
      );
      expect(sanitizePgFtsQuery("&& || !")).toBe("");
    });

    it("returns per-column and total facets + nextCursor on pg_text_search", async () => {
      const mockAdapter = createMockPostgresAdapter();
      // checkTableAndColumn checks table existence then column existence per column (2 cols = 4 calls) OR let's mock executeQuery Sequence:
      mockAdapter.executeQuery
        // checkTableAndColumn fast path: 1 column existence query per column (title, body)
        .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
        .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
        // Main FTS search query with _fts_total_count = 5 while limit = 2
        .mockResolvedValueOnce({
          rows: [
            { id: 1, title: "PG 18", rank: 0.9, _fts_total_count: 5 },
            { id: 2, title: "PG Vector", rank: 0.8, _fts_total_count: 5 },
          ],
        })
        // Single combined facets FILTER query
        .mockResolvedValueOnce({
          rows: [{ _f0: 3, _f1: 4 }],
        });

      const tool = createTextSearchTool(mockAdapter as unknown as PostgresAdapter);
      const res = (await tool.handler(
        {
          table: "docs",
          columns: ["title", "body"],
          query: "AND postgres OR",
          limit: 2,
          includeFacets: true,
        },
        createMockRequestContext(),
      )) as {
        success: boolean;
        rows: Record<string, unknown>[];
        count: number;
        truncated?: boolean;
        nextCursor?: string;
        facets?: Record<string, number>;
      };

      expect(res.success).toBe(true);
      expect(res.count).toBe(2);
      expect(res.rows[0]).not.toHaveProperty("_fts_total_count");
      expect(res.truncated).toBe(true);
      expect(res.nextCursor).toBe(encodeOffsetCursor(2));
      expect(res.facets).toEqual({ title: 3, body: 4, total: 5 });
    });
  });

  describe("A7: Optimistic Concurrency Control (OCC) tools & 320-tool inventory", () => {
    it("registers 320 total tools across 29 groups, keeps all META_GROUPS <= 70, and sets OCC scopes", () => {
      const adapter = new PostgresAdapter();
      const defs = adapter.getToolDefinitions();
      expect(defs).toHaveLength(320);
      expect(Object.keys(TOOL_GROUPS)).toHaveLength(29);
      expect(TOOL_GROUPS.core).toHaveLength(24);
      expect(TOOL_GROUPS.admin).toHaveLength(13);
      expect(TOOL_GROUPS.monitoring).toHaveLength(9);
      expect(TOOL_GROUPS.replication).toHaveLength(7);
      expect(TOOL_GROUPS.pgbouncer).toHaveLength(11);
      expect(TOOL_GROUPS.patroni).toHaveLength(10);
      expect(TOOL_GROUPS.pgbackrest).toHaveLength(10);

      // Populate dynamic scope map and verify OCC OAuth scopes
      const fakeServer = { registerTool: vi.fn() };
      registerAdapterTools(
        adapter,
        fakeServer as unknown as Parameters<typeof registerAdapterTools>[1],
        parseToolFilter(undefined).enabledTools,
      );
      expect(getRequiredScope("pg_check_version")).toBe("read");
      expect(getRequiredScope("pg_enable_versioning")).toBe("write");
      expect(getRequiredScope("pg_conditional_update")).toBe("write");
      expect(getRequiredScope("pg_disable_versioning")).toBe("admin");

      for (const meta of Object.keys(META_GROUPS)) {
        const cfg = parseToolFilter(meta);
        expect(cfg.enabledTools.size).toBeLessThanOrEqual(70);
      }
    });

    it("enables/disables versioning, checks row version, and detects VERSION_CONFLICT vs ROW_NOT_FOUND", async () => {
      const mockAdapter = createMockPostgresAdapter();
      const pgAdapter = mockAdapter as unknown as PostgresAdapter;
      const ctx = createMockRequestContext();

      // 1. pg_enable_versioning
      mockAdapter.executeReadQuery.mockResolvedValueOnce({ rows: [] });
      mockAdapter.executeWriteQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });
      const enableRes = (await createEnableVersioningTool(pgAdapter).handler(
        { table: "public.orders" },
        ctx,
      )) as {
        success: boolean;
        table: string;
        column: string;
        triggerName: string;
        alreadyEnabled: boolean;
      };
      expect(enableRes).toMatchObject({
        success: true,
        table: "public.orders",
        column: "_version",
        triggerName: "trg_occ_orders__version",
        alreadyEnabled: false,
      });

      // 2. pg_check_version
      mockAdapter.executeReadQuery.mockResolvedValueOnce({
        rows: [{ id: 7, status: "pending", _version: "3" }],
      });
      const checkRes = (await createCheckVersionTool(pgAdapter).handler(
        { table: "orders", filter: { id: 7 } },
        ctx,
      )) as { success: boolean; version: number };
      expect(checkRes.success).toBe(true);
      expect(checkRes.version).toBe(3);

      // 3. pg_conditional_update — success path
      mockAdapter.executeWriteQuery.mockResolvedValueOnce({
        rows: [{ id: 7, status: "paid", _version: 4 }],
        rowsAffected: 1,
      });
      const okUpdate = (await createConditionalUpdateTool(pgAdapter).handler(
        {
          table: "orders",
          filter: { id: 7 },
          data: { status: "paid" },
          expectedVersion: 3,
        },
        ctx,
      )) as { success: boolean; updated: boolean; newVersion: number };
      expect(okUpdate).toMatchObject({
        success: true,
        updated: true,
        newVersion: 4,
      });

      // 4. pg_conditional_update — VERSION_CONFLICT path
      mockAdapter.executeWriteQuery.mockResolvedValueOnce({
        rows: [],
        rowsAffected: 0,
      });
      mockAdapter.executeReadQuery.mockResolvedValueOnce({
        rows: [{ _version: 5 }],
      });
      const conflictRes = (await createConditionalUpdateTool(pgAdapter).handler(
        {
          table: "orders",
          filter: { id: 7 },
          data: { status: "shipped" },
          expectedVersion: 3,
        },
        ctx,
      )) as {
        success: boolean;
        updated: boolean;
        code: string;
        category: string;
        recoverable: boolean;
        expectedVersion: number;
        currentVersion: number;
      };
      expect(conflictRes).toMatchObject({
        success: false,
        updated: false,
        code: "VERSION_CONFLICT",
        category: "conflict",
        recoverable: true,
        expectedVersion: 3,
        currentVersion: 5,
      });

      // 5. pg_conditional_update — ROW_NOT_FOUND path
      mockAdapter.executeWriteQuery.mockResolvedValueOnce({
        rows: [],
        rowsAffected: 0,
      });
      mockAdapter.executeReadQuery.mockResolvedValueOnce({ rows: [] });
      const missingRes = (await createConditionalUpdateTool(pgAdapter).handler(
        {
          table: "orders",
          filter: { id: 999 },
          data: { status: "shipped" },
          expectedVersion: 1,
        },
        ctx,
      )) as { success: boolean; code: string; category: string };
      expect(missingRes).toMatchObject({
        success: false,
        code: "ROW_NOT_FOUND",
        category: "resource",
      });

      // 6. pg_disable_versioning
      const disableRes = (await createDisableVersioningTool(pgAdapter).handler(
        { table: "orders", dropColumn: true },
        ctx,
      )) as { success: boolean; columnDropped: boolean };
      expect(disableRes).toMatchObject({
        success: true,
        columnDropped: true,
      });
    });
  });
});
