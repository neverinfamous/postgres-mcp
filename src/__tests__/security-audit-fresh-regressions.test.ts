/**
 * Regression tests for the fresh full-repo security audit remediations:
 * - In-handler `assertWriteAllowedInContext` parity on `pg_set_config` and `pg_role_set`
 * - Programmatic `resolveHttpBindAndIoConfig` Win32 unsafe-path validation parity
 * - Non-admin `write`-scoped `classifySqlForWrite` allowing DML `SET`/`DO` clauses while blocking top-level `SET`/`DO` and `set_config()`
 * - In-handler `resolveGroupedStatsLimit` clamping on `pg_stats_hypothesis`
 */

import { describe, expect, it, vi } from "vitest";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import { createSetConfigTool } from "../adapters/postgresql/tools/admin/config-tools.js";
import { createRoleSetTool } from "../adapters/postgresql/tools/roles/session.js";
import { createStatsHypothesisTool } from "../adapters/postgresql/tools/stats/hypothesis.js";
import { runInReadonlyContext } from "../codemode/readonly-context.js";
import { resolveHttpBindAndIoConfig } from "../cli/http-server-config.js";
import { ConfigurationError } from "../types/errors.js";
import { classifySqlForWrite } from "../utils/pg-sql-classifier.js";
import { createMockRequestContext } from "./mocks/adapter.js";

function createMockPoolAdapter(): {
  adapter: PostgresAdapter;
  getConnection: ReturnType<typeof vi.fn>;
  executeQuery: ReturnType<typeof vi.fn>;
} {
  const getConnection = vi.fn().mockResolvedValue({
    query: vi.fn().mockResolvedValue({ rows: [] }),
  });
  const executeQuery = vi.fn().mockResolvedValue({ rows: [] });
  const adapter = {
    getPool: vi.fn().mockReturnValue({
      getConnection,
      releaseConnection: vi.fn(),
    }),
    executeQuery,
    executeReadOnlyQuery: executeQuery,
  } as unknown as PostgresAdapter;
  return { adapter, getConnection, executeQuery };
}

describe("fresh security audit regressions", () => {
  it("blocks direct pg_set_config invocation inside readonly context before acquiring a raw PoolClient", async () => {
    const { adapter, getConnection } = createMockPoolAdapter();
    const tool = createSetConfigTool(adapter);

    const result = await runInReadonlyContext(true, async () =>
      tool.handler(
        { name: "work_mem", value: "64MB", isLocal: false },
        createMockRequestContext(),
      ),
    );

    expect(result).toMatchObject({ success: false });
    expect(String((result as { error?: string }).error)).toMatch(/read-?only/i);
    expect(getConnection).not.toHaveBeenCalled();
  });

  it("blocks direct pg_role_set invocation inside readonly context before acquiring a raw PoolClient", async () => {
    const { adapter, getConnection } = createMockPoolAdapter();
    const tool = createRoleSetTool(adapter);

    const result = await runInReadonlyContext(true, async () =>
      tool.handler(
        { role: "app_reader" },
        createMockRequestContext(),
      ),
    );

    expect(result).toMatchObject({ success: false });
    expect(String((result as { error?: string }).error)).toMatch(/read-?only/i);
    expect(getConnection).not.toHaveBeenCalled();
  });

  it("rejects unsafe Win32 paths passed programmatically to resolveHttpBindAndIoConfig", () => {
    const unsafeRoots = [
      String.raw`\\server\share\dir`,
      String.raw`C:\dir\file:stream`,
      String.raw`C:\dir\CON`,
      String.raw`C:\dir\foo.`,
    ];

    for (const root of unsafeRoots) {
      expect(
        () => resolveHttpBindAndIoConfig({ allowedIoRoots: [root] }),
        `expected rejection for ${root}`,
      ).toThrow(ConfigurationError);
      if (process.platform === "win32") {
        expect(
          () => resolveHttpBindAndIoConfig({ allowedIoRoots: [root] }),
          `expected Win32 security reason for ${root}`,
        ).toThrow(/Security:/i);
      }
    }
  });

  it("allows valid non-admin DML SET/DO clauses while blocking top-level SET/DO and set_config()", () => {
    const allowed = [
      "UPDATE public.users SET name = 'Alice' WHERE id = 1",
      "INSERT INTO public.users (id, name) VALUES (1, 'Alice') ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name",
      "INSERT INTO public.users (id) VALUES (1) ON CONFLICT DO NOTHING",
      "MERGE INTO public.t USING public.s ON t.id = s.id WHEN MATCHED THEN UPDATE SET val = s.val",
    ];
    for (const sql of allowed) {
      expect(
        () => classifySqlForWrite(sql, { restrictToDml: true }),
        `expected allowed: ${sql}`,
      ).not.toThrow();
    }

    const blocked = [
      "SET work_mem = '1GB'",
      "DO $$ BEGIN PERFORM 1; END $$",
      "UPDATE public.users SET name = 'a'; SET role = 'postgres'",
      "WITH x AS (SELECT set_config('work_mem', '1GB', false)) UPDATE public.users SET name = 'a'",
    ];
    for (const sql of blocked) {
      expect(
        () => classifySqlForWrite(sql, { restrictToDml: true }),
        `expected blocked: ${sql}`,
      ).toThrow();
    }
  });

  it("applies default grouped LIMIT 101 and rejects limit > 1000 in pg_stats_hypothesis", async () => {
    const capturedSql: string[] = [];
    const adapter = {
      executeQuery: vi.fn().mockImplementation((sql: string) => {
        capturedSql.push(sql);
        if (sql.includes("information_schema.columns")) {
          return Promise.resolve({ rows: [{ data_type: "numeric" }] });
        }
        return Promise.resolve({ rows: [] });
      }),
      executeReadOnlyQuery: vi.fn().mockImplementation((sql: string) => {
        capturedSql.push(sql);
        return Promise.resolve({ rows: [] });
      }),
    } as unknown as PostgresAdapter;

    const tool = createStatsHypothesisTool(adapter);
    await tool.handler(
      {
        table: "test_measurements",
        column: "value",
        groupBy: "sensor_id",
        testType: "t_test",
        hypothesizedMean: 0,
      },
      createMockRequestContext(),
    );

    const groupedSql = capturedSql.find((s) => s.includes("GROUP BY"));
    expect(groupedSql).toBeDefined();
    expect(groupedSql).toMatch(/LIMIT\s+101\b/);

    const overLimitResult = await tool.handler(
      {
        table: "test_measurements",
        column: "value",
        groupBy: "sensor_id",
        testType: "t_test",
        hypothesizedMean: 0,
        limit: 5000,
      },
      createMockRequestContext(),
    );
    expect(overLimitResult).toMatchObject({ success: false });
  });
});
