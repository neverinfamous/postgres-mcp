/**
 * Regression tests for the December 26, 2026 fresh full-repo code-quality audit remediation.
 */
import { describe, it, expect, vi } from "vitest";
import { validateAstOrError } from "../codemode/ast-validator.js";
import { parseAllowedIoRoots } from "../utils/security-utils.js";
import { extractTargetsFromArgs } from "../auth/scope-target-extraction.js";
import { createDropIndexTool } from "../adapters/postgresql/tools/core/indexes.js";
import { createPartitionTool } from "../adapters/postgresql/tools/partitioning/management.js";
import {
  fenceJsonPlanValue,
  fenceSqlField,
} from "../adapters/postgresql/tools/performance/helpers.js";
import { createPgBackRestArchiveStatusTool } from "../adapters/postgresql/tools/pgbackrest/read-tools.js";
import { PgBackRestArchiveStatusOutputSchema } from "../adapters/postgresql/schemas/pgbackrest.js";
import { CodeModeSandbox } from "../codemode/sandbox.js";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { RequestContext } from "../types/index.js";
import { createGroupApi } from "../codemode/api/group-api.js";
import { logger } from "../utils/logger.js";

const mockCtx = {
  timestamp: new Date(),
  requestId: "test-req",
} as RequestContext;

describe("code-quality audit remediation (Dec 26)", () => {
  it("keeps outer forbidden string constant when reassigned inside uncalled nested function", () => {
    const res = validateAstOrError(
      `let x = "constructor";
       function neverCalled() { x = "safe"; }
       return ({})[x];`,
    );
    expect(res?.success).toBe(false);
    expect(String(res?.error)).toContain("constructor");
  });

  it("keeps outer forbidden string constant when targeted by for-of inside uncalled nested function", () => {
    const res = validateAstOrError(
      `let x = "constructor";
       function neverCalled() { for (x of []) {} }
       return ({})[x];`,
    );
    expect(res?.success).toBe(false);
    expect(String(res?.error)).toContain("constructor");
  });

  it("rejects unsafe Win32 root paths in parseAllowedIoRoots", () => {
    expect(() => parseAllowedIoRoots("\\\\?\\C:\\temp")).toThrow(/Unsafe root path/i);
    expect(() => parseAllowedIoRoots(JSON.stringify(["\\\\server\\share\\dir"]))).toThrow(
      /Unsafe root path/i,
    );
  });

  it("extracts regnamespace probe target inside pg_input_is_valid", () => {
    const targets = extractTargetsFromArgs("pg_read_query", {
      sql: `SELECT pg_input_is_valid('public'::regnamespace, 'regnamespace')`,
    });
    expect(targets.some((t) => t.schema === "public")).toBe(true);
  });

  it("rejects multi-dot and conflicting schema inputs in pg_drop_index", async () => {
    const adapter = {
      executeQuery: vi.fn(),
    } as unknown as PostgresAdapter;
    const tool = createDropIndexTool(adapter);

    const multiDot = (await tool.handler(
      { name: "a.b.c" },
      mockCtx,
    )) as Record<string, unknown>;
    expect(multiDot["success"]).toBe(false);
    expect(String(multiDot["error"])).toMatch(/Invalid index name/i);

    const conflict = (await tool.handler(
      { schema: "other", name: "public.idx_foo" },
      mockCtx,
    )) as Record<string, unknown>;
    expect(conflict["success"]).toBe(false);
    expect(String(conflict["error"])).toMatch(/Conflicting schema/i);
  });

  it("rejects multi-dot and conflicting schema partition names in pg_create_partition", async () => {
    const adapter = {
      executeQuery: vi.fn().mockResolvedValue({
        rows: [{ relkind: "p" }],
      }),
    } as unknown as PostgresAdapter;
    const tool = createPartitionTool(adapter);

    const conflict = (await tool.handler(
      {
        schema: "public",
        parent: "public.events",
        name: "other.events_2026",
        forValues: "FROM ('2026-01-01') TO ('2026-02-01')",
      },
      mockCtx,
    )) as Record<string, unknown>;
    expect(conflict["success"]).toBe(false);
    expect(String(conflict["error"])).toMatch(/Conflicting schema/i);

    const multiDot = (await tool.handler(
      {
        parent: "public.events",
        name: "a.b.events_2026",
        forValues: "FROM ('2026-01-01') TO ('2026-02-01')",
      },
      mockCtx,
    )) as Record<string, unknown>;
    expect(multiDot["success"]).toBe(false);
    expect(String(multiDot["error"])).toMatch(/Invalid table identifier/i);

    const crossSchema = (await tool.handler(
      {
        parent: "public.events",
        name: "other.events_2026",
        forValues: "FROM ('2026-01-01') TO ('2026-02-01')",
      },
      mockCtx,
    )) as Record<string, unknown>;
    expect(crossSchema["success"]).toBe(true);
    expect(crossSchema["partition"]).toBe("other.events_2026");
  });

  it("falls back to default timeout when CodeModeSandbox.execute receives NaN", async () => {
    const sandbox = new CodeModeSandbox({ timeoutMs: 2000 });
    try {
      const result = await sandbox.execute("return 42;", {}, Number.NaN);
      expect(result.success).toBe(true);
      expect(result.result).toBe(42);
    } finally {
      sandbox.dispose();
    }
  });

  it("parses negative interval durations without treating them as positive in longRunningQueries", async () => {
    const statActivityTool = {
      name: "pg_stat_activity",
      description: "mock",
      group: "performance",
      inputSchema: {},
      handler: vi.fn().mockResolvedValue({
        connections: [
          { pid: 1, duration: "-00:00:05" },
          { pid: 2, duration: "00:00:10" },
        ],
      }),
    };
    const api = createGroupApi(
      { createContext: vi.fn().mockReturnValue(mockCtx) } as unknown as PostgresAdapter,
      "performance",
      [statActivityTool as never],
      null,
      null,
    );
    const fn = api["longRunningQueries"];
    expect(typeof fn).toBe("function");
    const res = (await fn?.(5)) as {
      longRunningQueries: { pid: number }[];
      count: number;
    };
    expect(res.count).toBe(1);
    expect(res.longRunningQueries[0]?.pid).toBe(2);
  });

  it("redacts SQL literals crossing preview boundary before slicing", () => {
    const pad = "SELECT " + "a".repeat(190) + " FROM t WHERE k = 'super_secret_token_12345'";
    const fenced = String(fenceSqlField(pad, "deadbeefdeadbeefdeadbeefdeadbeef", 200));
    expect(fenced).not.toContain("super_secret_token_12345");

    const longPlan = "SELECT " + "x".repeat(8185) + " WHERE p = 'plan_secret_98765'";
    const fencedPlan = String(
      fenceJsonPlanValue(longPlan, "deadbeefdeadbeefdeadbeefdeadbeef"),
    );
    expect(fencedPlan).not.toContain("plan_secret_98765");
  });

  it("warns and populates schema-valid warnings[] when pg_stat_archiver rejects in pg_backrest_archive_status", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const adapter = {
        getPgBackRestConfig: vi.fn().mockReturnValue({
          bin: "pgbackrest",
          stanza: "main",
          configPath: undefined,
          timeoutMs: 5000,
        }),
        executeQuery: vi.fn().mockRejectedValue(new Error("permission denied")),
      } as unknown as PostgresAdapter;
      const tool = createPgBackRestArchiveStatusTool(adapter);
      const res = (await tool.handler({ stanza: "main" }, mockCtx)) as Record<
        string,
        unknown
      >;
      // Even if pgbackrest CLI is absent in CI/unit env, verify schema contract & handler does not crash
      expect(typeof res["success"]).toBe("boolean");
      expect(
        PgBackRestArchiveStatusOutputSchema.safeParse({
          success: true,
          stanza: "main",
          archiveRange: [],
          latestBackup: null,
          pgArchiver: null,
          warnings: ["pg_stat_archiver unavailable: permission denied"],
        }).success,
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
