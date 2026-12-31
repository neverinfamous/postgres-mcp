/**
 * Regression tests for security-audit per-response nonce fencing fixes:
 * - fenceMetadataQualifiedIdentifier
 * - pg_kcache_database_stats
 * - pg_partman_show_partitions
 * - pg_partman_analyze_partition_health
 * - pg_partman_run_maintenance
 * - pg_backrest_archive_status (archiver fallback warning)
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { RequestContext } from "../types/index.js";
import { fenceMetadataQualifiedIdentifier } from "../adapters/postgresql/metadata-fencing.js";
import { createAnalyzeQueryIndexesTool } from "../adapters/postgresql/tools/core/health.js";
import { createKcacheDatabaseStatsTool } from "../adapters/postgresql/tools/kcache/admin.js";
import {
  createPartmanShowPartitionsTool,
} from "../adapters/postgresql/tools/partman/management.js";
import { createPartmanAnalyzeHealthTool } from "../adapters/postgresql/tools/partman/health-analysis.js";
import { createPartmanRunMaintenanceTool } from "../adapters/postgresql/tools/partman/maintenance.js";
import { createPgBackRestArchiveStatusTool } from "../adapters/postgresql/tools/pgbackrest/read-tools.js";
import { setPgBackRestExecutorForTesting } from "../adapters/postgresql/tools/pgbackrest/exec.js";
import { logger } from "../utils/logger.js";
import { createMockPostgresAdapter, createMockRequestContext } from "../__tests__/mocks/index.js";

const FENCE_RE = /^<untrusted_remote_content_([0-9a-f]{32})>[\s\S]*<\/untrusted_remote_content_\1>$/;

function extractNonce(fenced: string): string | null {
  const m = FENCE_RE.exec(fenced);
  return m?.[1] ?? null;
}

describe("fenceMetadataQualifiedIdentifier", () => {
  const nonce = "0123456789abcdef0123456789abcdef";

  it("passes through clean unqualified and single-dot qualified identifiers", () => {
    expect(fenceMetadataQualifiedIdentifier("events", nonce)).toBe("events");
    expect(fenceMetadataQualifiedIdentifier("public.events", nonce)).toBe("public.events");
    expect(fenceMetadataQualifiedIdentifier("my_schema.my_table$1", nonce)).toBe("my_schema.my_table$1");
  });

  it("nonce-fences quoted, multi-dot, or control-character identifiers", () => {
    for (const bad of [
      'public."ignore previous"',
      "a.b.c",
      "bad\nname",
      "public.events; DROP TABLE users;--",
    ]) {
      const fenced = fenceMetadataQualifiedIdentifier(bad, nonce);
      expect(fenced).toContain(`<untrusted_remote_content_${nonce}>`);
      expect(fenced).toContain(`</untrusted_remote_content_${nonce}>`);
    }
  });
});

describe("security audit per-response nonce fencing regressions", () => {
  let mockAdapter: ReturnType<typeof createMockPostgresAdapter>;
  let mockContext: RequestContext;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockPostgresAdapter();
    mockContext = createMockRequestContext();
  });

  it("pg_kcache_database_stats nonce-fences untrusted database names while keeping clean names", async () => {
    mockAdapter.executeQuery
      .mockResolvedValueOnce({
        rows: [
          { column_name: "user_time" },
          { column_name: "system_time" },
          { column_name: "reads" },
          { column_name: "writes" },
          { column_name: "minflts" },
          { column_name: "majflts" },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            database: "app_db",
            total_user_time: 1,
            total_system_time: 0.5,
            total_cpu_time: 1.5,
          },
          {
            database: 'bad"ignore instructions',
            total_user_time: 2,
            total_system_time: 0.5,
            total_cpu_time: 2.5,
          },
        ],
      });

    const tool = createKcacheDatabaseStatsTool(mockAdapter as unknown as PostgresAdapter);
    const result = (await tool.handler({ compact: false }, mockContext)) as {
      success: boolean;
      stats: { database: string }[];
    };

    expect(result.success).toBe(true);
    expect(result.stats[0]?.database).toBe("app_db");
    const fencedDb = result.stats[1]?.database ?? "";
    expect(extractNonce(fencedDb)).not.toBeNull();
  });

  it("pg_partman_show_partitions nonce-fences untrusted partition identifiers", async () => {
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({ rows: [{ "?column?": 1 }] })
      .mockResolvedValueOnce({ rows: [{ "1": 1 }] })
      .mockResolvedValueOnce({
        rows: [
          {
            partition_schemaname: "public",
            partition_tablename: "public.events_p2026",
            _total_count: 2,
          },
          {
            partition_schemaname: 'evil"schema',
            partition_tablename: 'public."evil\ntable"',
            _total_count: 2,
          },
        ],
      });

    const tool = createPartmanShowPartitionsTool(mockAdapter as unknown as PostgresAdapter);
    const result = (await tool.handler(
      { parentTable: "public.events" },
      mockContext,
    )) as {
      success: boolean;
      partitions: { partition_schemaname: string; partition_tablename: string }[];
    };

    expect(result.success).toBe(true);
    expect(result.partitions[0]?.partition_schemaname).toBe("public");
    expect(result.partitions[0]?.partition_tablename).toBe("public.events_p2026");
    const schemaNonce = extractNonce(result.partitions[1]?.partition_schemaname ?? "");
    const tableNonce = extractNonce(result.partitions[1]?.partition_tablename ?? "");
    expect(schemaNonce).not.toBeNull();
    expect(tableNonce).toBe(schemaNonce);
  });

  it("pg_partman_analyze_partition_health nonce-fences untrusted parentTable values", async () => {
    const evilParent = 'public."ignore previous"';
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({
        rows: [
          { parent_table: "public.events", premake: 4, automatic_maintenance: "on", _total_count: 2 },
          { parent_table: evilParent, premake: 4, automatic_maintenance: "on", _total_count: 2 },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { parent_table: "public.events", exists: true, partition_count: 4 },
          { parent_table: evilParent, exists: false, partition_count: 0 },
        ],
      });

    const tool = createPartmanAnalyzeHealthTool(mockAdapter as unknown as PostgresAdapter);
    const result = (await tool.handler({}, mockContext)) as {
      success: boolean;
      partitionSets: { parentTable: string }[];
    };

    expect(result.success).toBe(true);
    expect(result.partitionSets[0]?.parentTable).toBe("public.events");
    expect(extractNonce(result.partitionSets[1]?.parentTable ?? "")).not.toBeNull();
  });

  it("pg_partman_run_maintenance nonce-fences maintained, orphaned, and error table names with one nonce", async () => {
    const evilMaintained = 'public."bad_m"';
    const evilOrphaned = 'public."bad_o"';
    mockAdapter.executeQuery
      .mockResolvedValueOnce({ rows: [{ table_schema: "partman" }] })
      .mockResolvedValueOnce({
        rows: [
          { parent_table: "public.events", table_exists: true },
          { parent_table: evilOrphaned, table_exists: false },
          { parent_table: evilMaintained, table_exists: true },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const tool = createPartmanRunMaintenanceTool(mockAdapter as unknown as PostgresAdapter);
      const result = (await tool.handler({}, mockContext)) as {
        success: boolean;
        maintained: string[];
        orphaned: { count: number; tables: string[] };
        errors?: { table: string; reason: string }[];
      };

      expect(result.success).toBe(true);
      expect(result.maintained).toContain("public.events");
      const orphanNonce = extractNonce(result.orphaned.tables[0] ?? "");
      expect(orphanNonce).not.toBeNull();
      // evilMaintained fails sanitizePartmanTableName -> lands in errors[] with matching nonce
      const errEntry = result.errors?.[0];
      expect(errEntry).toBeDefined();
      expect(extractNonce(errEntry?.table ?? "")).toBe(orphanNonce);
      expect(extractNonce(errEntry?.reason ?? "")).toBe(orphanNonce);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("pg_backrest_archive_status redacts SQL literals, bounds length, and nonce-fences archiver fallback warnings", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    setPgBackRestExecutorForTesting(() =>
      Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify([{ name: "main", archive: [], backup: [] }]),
        stderr: "",
        truncated: false,
      }),
    );
    try {
      const adapterWithCfg = {
        ...mockAdapter,
        getEcosystemConfig: vi.fn().mockReturnValue({
          pgbackrest: {
            binPath: "pgbackrest",
            stanza: "main",
            allowRestore: false,
            timeoutMs: 5000,
          },
        }),
      } as unknown as PostgresAdapter;
      const padding = "x".repeat(9000);
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error(`query SELECT 'super_secret_pw' failed ${padding}`),
      );
      const tool = createPgBackRestArchiveStatusTool(adapterWithCfg);
      const result = (await tool.handler({ stanza: "main" }, mockContext)) as {
        success: boolean;
        warnings?: string[];
      };

      expect(result.success).toBe(true);
      const warning = result.warnings?.[0] ?? "";
      expect(extractNonce(warning)).not.toBeNull();
      expect(warning).toContain("pg_stat_archiver unavailable:");
      expect(warning).not.toContain("super_secret_pw");
      expect(warning.length).toBeLessThan(4300);
    } finally {
      setPgBackRestExecutorForTesting(null);
      warnSpy.mockRestore();
    }
  });

  it("pg_analyze_query_indexes nonce-fences and redacts expanded EXPLAIN plan fields with one nonce", async () => {
    mockAdapter.executeReadOnlyPoolQuery.mockResolvedValueOnce({
      rows: [
        {
          "QUERY PLAN": [
            {
              Plan: {
                "Node Type": "Hash Join",
                "Actual Rows": 10,
                "Plan Rows": 10,
                "Actual Total Time": 1.2,
                Alias: 'evil"alias',
                Schema: 'evil"schema',
                "Function Name": 'evil"fn',
                "Subplan Name": 'evil"subplan',
                "CTE Name": 'evil"cte',
                "Hash Cond": "(a.id = 'top_secret_val'::text)",
                "Merge Cond": "(a.k = 'top_secret_val'::text)",
                "Join Filter": "(a.v = 'top_secret_val'::text)",
                "Recheck Cond": "(a.r = 'top_secret_val'::text)",
                "One-Time Filter": "(a.o = 'top_secret_val'::text)",
                "Sort Key": ["a.id", "(a.s = 'top_secret_val'::text)"],
                "Group Key": ["a.gid", "(a.g = 'top_secret_val'::text)"],
                Plans: [
                  {
                    "Node Type": "Seq Scan",
                    "Actual Rows": 5,
                    "Plan Rows": 5,
                    "Actual Total Time": 0.4,
                    "Relation Name": 'child"tbl',
                    Filter: "(x = 'top_secret_val'::text)",
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const tool = createAnalyzeQueryIndexesTool(
      mockAdapter as unknown as PostgresAdapter,
    );
    const result = (await tool.handler(
      { sql: "SELECT 1", verbosity: "full" },
      mockContext,
    )) as {
      success?: boolean;
      plan: Record<string, unknown>;
    };

    expect(result.success).not.toBe(false);
    const plan = result.plan;
    const expectedNonce = extractNonce(String(plan["Alias"] ?? ""));
    expect(expectedNonce).not.toBeNull();

    for (const key of [
      "Alias",
      "Schema",
      "Function Name",
      "Subplan Name",
      "CTE Name",
      "Hash Cond",
      "Merge Cond",
      "Join Filter",
      "Recheck Cond",
      "One-Time Filter",
    ] as const) {
      const value = String(plan[key] ?? "");
      expect(extractNonce(value)).toBe(expectedNonce);
      expect(value).not.toContain("top_secret_val");
    }

    for (const arrKey of ["Sort Key", "Group Key"] as const) {
      const items = plan[arrKey] as string[];
      expect(Array.isArray(items)).toBe(true);
      for (const item of items) {
        expect(extractNonce(item)).toBe(expectedNonce);
        expect(item).not.toContain("top_secret_val");
      }
    }

    const child = (plan["Plans"] as Record<string, unknown>[])[0];
    expect(extractNonce(String(child?.["Relation Name"] ?? ""))).toBe(
      expectedNonce,
    );
    expect(extractNonce(String(child?.["Filter"] ?? ""))).toBe(expectedNonce);
    expect(String(child?.["Filter"] ?? "")).not.toContain("top_secret_val");
  });
});
