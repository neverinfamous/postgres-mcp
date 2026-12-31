/**
 * Unit regression tests for fresh code-quality audit remediations (Dec 27).
 */

import { describe, expect, it } from "vitest";
import { formatSqlValue } from "../audit/backup-capture-helpers.js";
import { createPartitionTool } from "../adapters/postgresql/tools/partitioning/management.js";
import { getPerformanceTools } from "../adapters/postgresql/tools/performance/index.js";
import { createAuditRestoreBackupTool } from "../adapters/postgresql/tools/backup/audit-backup.js";
import { createStatsHypothesisTool } from "../adapters/postgresql/tools/stats/hypothesis.js";
import { createStatsOutliersTool } from "../adapters/postgresql/tools/stats/outlier.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "./mocks/index.js";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";

describe("code-quality audit remediation (Dec 27)", () => {
  it("formatSqlValue serializes Buffer and Uint8Array as PostgreSQL bytea hex literals", () => {
    expect(formatSqlValue(Buffer.from([0xde, 0xad, 0xbe, 0xef]))).toBe(
      "'\\xdeadbeef'::bytea",
    );
    expect(formatSqlValue(new Uint8Array([0x01, 0x0a, 0xff]))).toBe(
      "'\\x010aff'::bytea",
    );
  });

  it("pg_create_partition allows cross-schema partition name when schema is omitted", async () => {
    const executedSql: string[] = [];
    const mockAdapter = createMockPostgresAdapter();
    mockAdapter.executeQuery.mockImplementation(async (sql: string) => {
      executedSql.push(sql);
      if (sql.includes("pg_class")) {
        return { rows: [{ relkind: "p" }], rowsAffected: 1 };
      }
      return { rows: [], rowsAffected: 0 };
    });

    const tool = createPartitionTool(
      mockAdapter as unknown as PostgresAdapter,
    );
    const result = (await tool.handler(
      {
        parent: "analytics.events",
        name: "archive.events_2025",
        forValues: "FROM ('2025-01-01') TO ('2026-01-01')",
      },
      createMockRequestContext(),
    )) as Record<string, unknown>;

    expect(result).toMatchObject({
      success: true,
      partition: "archive.events_2025",
    });
    expect(
      executedSql.some((s) =>
        s.includes('CREATE TABLE "archive"."events_2025" PARTITION OF "analytics"."events"'),
      ),
    ).toBe(true);
  });

  it("pg_index_recommendations rejects blank schema fail-closed and defaults omitted schema to public", async () => {
    const queryCalls: { sql: string; params?: unknown[] }[] = [];
    const mockAdapter = createMockPostgresAdapter();
    mockAdapter.executeQuery.mockImplementation(
      async (sql: string, params?: unknown[]) => {
        queryCalls.push(params !== undefined ? { sql, params } : { sql });
        if (sql.includes("schema_exists")) {
          return {
            rows: [{ schema_exists: true, table_exists: true }],
            rowsAffected: 1,
          };
        }
        return { rows: [], rowsAffected: 0 };
      },
    );

    const perfTool = getPerformanceTools(
      mockAdapter as unknown as PostgresAdapter,
    ).find((t) => t.name === "pg_index_recommendations");
    expect(perfTool).toBeDefined();

    const blankRes = (await perfTool?.handler(
      { schema: "", table: "users" },
      createMockRequestContext(),
    )) as Record<string, unknown>;
    expect(blankRes["success"]).toBe(false);
    expect(blankRes["code"]).toBe("VALIDATION_ERROR");
    expect(queryCalls).toHaveLength(0);

    const result = (await perfTool?.handler(
      { table: "users" },
      createMockRequestContext(),
    )) as Record<string, unknown>;

    expect(result["success"]).toBe(true);
    const statsCall = queryCalls.find((c) =>
      c.sql.includes("pg_stat_user_tables"),
    );
    expect(statsCall).toBeDefined();
    expect(statsCall?.params?.[0]).toBe("public");
  });

  it("pg_audit_restore_backup preserves literal $1 in restoreAs without replacement-pattern expansion", async () => {
    const tool = createAuditRestoreBackupTool(
      createMockPostgresAdapter() as unknown as PostgresAdapter,
      {
        getSnapshot: async () => ({
          metadata: {
            version: 1,
            timestamp: "2026-12-27T00:00:00Z",
            tool: "pg_drop_table",
            target: "orders",
            schema: "public",
            type: "ddl",
            filename: "orders.sql",
          },
          ddl: 'CREATE SEQUENCE "public"."orders_id_seq";\nCREATE TABLE "public"."orders" (id int);',
        }),
      } as never,
    );

    const result = (await tool.handler(
      { filename: "orders.sql", restoreAs: "orders$1", dryRun: true },
      createMockRequestContext(),
    )) as Record<string, unknown>;

    expect(result["success"]).toBe(true);
    expect(String(result["ddl"])).toContain('"orders$1_id_seq"');
  });

  it("pg_stats_hypothesis rejects zero populationStdDev with structured validation error", async () => {
    const mockAdapter = createMockPostgresAdapter();
    const tool = createStatsHypothesisTool(
      mockAdapter as unknown as PostgresAdapter,
    );

    const result = (await tool.handler(
      {
        table: "measurements",
        column: "value",
        testType: "z_test",
        populationStdDev: 0,
      },
      createMockRequestContext(),
    )) as Record<string, unknown>;

    expect(result["success"]).toBe(false);
    expect(result["code"]).toBe("VALIDATION_ERROR");
  });

  it("pg_stats_outliers rejects overflowing computed bounds instead of interpolating Infinity into SQL", async () => {
    const executedSql: string[] = [];
    const mockAdapter = createMockPostgresAdapter();
    const handleQuery = async (sql: string) => {
      executedSql.push(sql);
      if (sql.includes("information_schema.columns")) {
        return { rows: [{ data_type: "double precision" }], rowsAffected: 1 };
      }
      if (sql.includes("STDDEV")) {
        return {
          rows: [{ mean: 10, stddev: 2, total_count: 5 }],
          rowsAffected: 1,
        };
      }
      if (sql.includes("PERCENTILE_CONT")) {
        return {
          rows: [{ quartiles: [1, 10], total_count: 5 }],
          rowsAffected: 1,
        };
      }
      return { rows: [], rowsAffected: 0 };
    };
    mockAdapter.executeQuery.mockImplementation(handleQuery);

    const tool = createStatsOutliersTool(
      mockAdapter as unknown as PostgresAdapter,
    );

    const zResult = (await tool.handler(
      {
        table: "measurements",
        column: "value",
        method: "zscore",
        threshold: 1e308,
      },
      createMockRequestContext(),
    )) as Record<string, unknown>;
    expect(zResult["success"]).toBe(false);
    expect(zResult["code"]).toBe("VALIDATION_ERROR");

    const iqrResult = (await tool.handler(
      {
        table: "measurements",
        column: "value",
        method: "iqr",
        threshold: 1e308,
      },
      createMockRequestContext(),
    )) as Record<string, unknown>;
    expect(iqrResult["success"]).toBe(false);
    expect(iqrResult["code"]).toBe("VALIDATION_ERROR");

    expect(executedSql.some((s) => s.includes("Infinity"))).toBe(false);
  });
});
