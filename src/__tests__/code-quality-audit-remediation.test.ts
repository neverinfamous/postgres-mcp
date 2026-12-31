/**
 * Regression tests for the fresh full-repo code-quality audit remediation.
 * Covers F1-F6 and L1-L7 invariants without modifying unrelated suites.
 */

import { describe, expect, it, vi } from "vitest";
import { validateAstOrError } from "../codemode/ast-validator.js";
import { CodeModeSecurityManager } from "../codemode/security.js";
import { createCreateTableTool, createDropTableTool } from "../adapters/postgresql/tools/core/tables.js";
import { createCreateIndexTool } from "../adapters/postgresql/tools/core/indexes.js";
import {
  createAnalyzeTool,
  createVacuumAnalyzeTool,
  createVacuumTool,
} from "../adapters/postgresql/tools/admin/vacuum-tools.js";
import { createClusterTool } from "../adapters/postgresql/tools/admin/config-tools.js";
import { createAnalyzeWorkloadIndexesTool } from "../adapters/postgresql/tools/core/workload-indexes.js";
import { createStatsDistributionTool } from "../adapters/postgresql/tools/stats/distribution.js";
import { createCronListJobsTool } from "../adapters/postgresql/tools/cron/management-queries.js";
import { getPgcryptoTools } from "../adapters/postgresql/tools/pgcrypto.js";
import { createPartitionedTableTool } from "../adapters/postgresql/tools/partitioning/create-table.js";
import { parseSchemaTable } from "../adapters/postgresql/tools/partitioning/management.js";
import { parseCliArgs as parseBadgeCliArgs } from "../../scripts/update-badges.ts";
import {
  createStatActivityTool,
  createStatStatementsTool,
} from "../adapters/postgresql/tools/performance/query-stats.js";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { AuditLogger } from "../audit/logger.js";
import type { RequestContext } from "../types/index.js";

function createMockContext(): RequestContext {
  return { timestamp: new Date(), requestId: "req-test" };
}

function createCapturingAdapter(
  rows: Record<string, unknown>[] = [],
): { adapter: PostgresAdapter; calls: { sql: string; params?: unknown[] }[] } {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const adapter = {
    executeQuery: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, ...(params !== undefined ? { params } : {}) });
      return { rows, rowsAffected: rows.length };
    }),
    executeReadOnlyQuery: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, ...(params !== undefined ? { params } : {}) });
      return { rows, rowsAffected: rows.length };
    }),
    invalidateTableCache: vi.fn(),
  } as unknown as PostgresAdapter;
  return { adapter, calls };
}

describe("code-quality audit remediation regressions", () => {
  describe("F1: DDL and maintenance tools qualify omitted/blank schema to public", () => {
    it("qualifies pg_create_table and pg_drop_table SQL with \"public\".", async () => {
      const { adapter, calls } = createCapturingAdapter([{ exists: 1 }]);
      const ctx = createMockContext();

      await createCreateTableTool(adapter).handler(
        {
          name: "users",
          columns: [{ name: "id", type: "integer" }],
        },
        ctx,
      );
      await createDropTableTool(adapter).handler({ table: "users", schema: "   " }, ctx);

      expect(calls[0]?.sql).toContain('CREATE TABLE "public"."users"');
      expect(calls[2]?.sql).toContain('DROP TABLE "public"."users"');
    });

    it("qualifies pg_create_index, pg_vacuum*, pg_analyze, and pg_cluster SQL with \"public\".", async () => {
      const { adapter, calls } = createCapturingAdapter([]);
      const ctx = createMockContext();

      await createCreateIndexTool(adapter).handler(
        { name: "idx_users_email", table: "users", columns: ["email"] },
        ctx,
      );
      await createVacuumTool(adapter).handler({ table: "users" }, ctx);
      await createVacuumAnalyzeTool(adapter).handler({ table: "users", schema: "" }, ctx);
      await createAnalyzeTool(adapter).handler({ table: "users" }, ctx);
      await createClusterTool(adapter).handler({ table: "users", schema: "  " }, ctx);

      expect(calls.some((c) => c.sql.includes('ON "public"."users"'))).toBe(true);
      expect(calls.some((c) => c.sql === 'VACUUM "public"."users"')).toBe(true);
      expect(calls.some((c) => c.sql === 'VACUUM (ANALYZE) "public"."users"')).toBe(true);
      expect(calls.some((c) => c.sql === 'ANALYZE "public"."users"')).toBe(true);
      expect(calls.some((c) => c.sql === 'CLUSTER "public"."users"')).toBe(true);
    });
  });

  describe("F2: AST constant evaluator isolates nested function var declarations", () => {
    it("restores outer const after nested function var declaration", () => {
      const code = `
        const x = "constructor";
        (() => { var x = "safe"; })();
        const { [x]: c } = {};
        return c;
      `;
      const err = validateAstOrError(code);
      expect(err).not.toBeNull();
      expect(err?.error).toContain("constructor");
    });

    it("restores outer forbidden var binding on block exit so inner block var cannot mask forbidden keys", () => {
      const code = `
        var x = "constructor";
        { var x = "safe"; }
        const { [x]: c } = {};
        return c;
      `;
      const err = validateAstOrError(code);
      expect(err).not.toBeNull();
      expect(err?.error).toContain("constructor");
    });
  });

  describe("F4: Code Mode security preview redacts credential URIs across char 1000 boundary", () => {
    it("redacts numeric passwords split across preview boundary in >500-row arrays", () => {
      const manager = new CodeModeSecurityManager({
        maxResultSize: 100_000,
        resultPreviewLength: 1000,
      });
      const pad = "a".repeat(980);
      const rows = Array.from({ length: 501 }, (_, i) =>
        i === 0 ? `${pad}postgresql://admin:12345@db.internal/app` : "x",
      );
      const out = manager.sanitizeResult(rows) as {
        truncated: boolean;
        preview: string;
      };
      expect(out.truncated).toBe(true);
      expect(out.preview).not.toContain("12345");
    });
  });

  describe("F5: pg_analyze_workload_indexes redacts literals before truncation", () => {
    it("redacts SQL literals even when query exceeds preview length", async () => {
      const longQuery = `SELECT * FROM users WHERE token = 'super-secret-value-${"x".repeat(200)}'`;
      const { adapter } = createCapturingAdapter([
        { query: longQuery, avg_time_ms: 50, calls: 10 },
      ]);
      const result = (await createAnalyzeWorkloadIndexesTool(adapter).handler(
        {},
        createMockContext(),
      )) as {
        recommendations: { query: string }[];
      };
      expect(result.recommendations[0]?.query).not.toContain("super-secret-value");
      expect(result.recommendations[0]?.query).toContain("***");
    });
  });

  describe("F6: pg_stats_distribution parenthesizes WHERE before AND IS NOT NULL", () => {
    it("wraps OR predicates in parentheses in bucketed CTE", async () => {
      const { adapter, calls } = createCapturingAdapter([{ data_type: "numeric" }]);
      await createStatsDistributionTool(adapter).handler(
        {
          table: "products",
          column: "price",
          where: "category = 'a' OR category = 'b'",
        },
        createMockContext(),
      );
      const statsSql = calls.find((c) => c.sql.includes("WIDTH_BUCKET"))?.sql ?? "";
      expect(statsSql).toContain(
        `WHERE (category = 'a' OR category = 'b') AND t."price" IS NOT NULL`,
      );
    });
  });

  describe("L1, L3, L4, L5, L6, L7 targeted invariants", () => {
    it("L1: always audits full-scoped tools and categorizes them as admin", async () => {
      vi.resetModules();
      vi.doMock("../auth/scope-map.js", async () => {
        const actual = await vi.importActual<typeof import("../auth/scope-map.js")>(
          "../auth/scope-map.js",
        );
        return { ...actual, getRequiredScope: () => "full" };
      });
      const { createAuditInterceptor: createMockedInterceptor } = await import(
        "../audit/interceptor.js"
      );
      const log = vi.fn();
      const auditLogger = {
        log,
        config: { auditReads: false },
      } as unknown as AuditLogger;
      const interceptor = createMockedInterceptor(auditLogger);
      await interceptor.around("pg_drop_table", {}, "req-1", async () => ({
        success: true,
      }));
      vi.doUnmock("../auth/scope-map.js");
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ category: "admin", scope: "full" }),
      );
    });

    it("L3: createPartitionedTableTool normalizes blank schema to public", async () => {
      const { adapter, calls } = createCapturingAdapter([]);
      await createPartitionedTableTool(adapter).handler(
        {
          name: "events",
          schema: "   ",
          columns: [{ name: "created_at", type: "timestamptz" }],
          partitionBy: "RANGE",
          partitionKey: "created_at",
        },
        createMockContext(),
      );
      expect(calls.some((c) => c.sql.includes('CREATE TABLE "public"."events"'))).toBe(true);
      expect(parseSchemaTable("events", "   ")).toEqual({
        table: "events",
        schema: "public",
      });
    });

    it("L4: pg_stat_statements and pg_stat_activity reuse one nonce per response", async () => {
      const { adapter } = createCapturingAdapter([
        {
          query: "SELECT 1",
          calls: 1,
          total_time: 1,
          mean_time: 1,
          rows: 1,
          shared_blks_hit: 1,
          shared_blks_read: 0,
        },
        {
          query: "SELECT 2",
          calls: 2,
          total_time: 2,
          mean_time: 1,
          rows: 1,
          shared_blks_hit: 1,
          shared_blks_read: 0,
        },
      ]);
      const res = (await createStatStatementsTool(adapter).handler(
        {},
        createMockContext(),
      )) as { statements: { query: string }[] };
      const nonces = res.statements.map((s) =>
        /untrusted_remote_content_([0-9a-f]{32})/.exec(s.query)?.[1],
      );
      expect(nonces[0]).toBeTruthy();
      expect(nonces[0]).toBe(nonces[1]);

      const act = (await createStatActivityTool(adapter).handler(
        {},
        createMockContext(),
      )) as { connections: { query: string }[] };
      const actNonces = act.connections.map((c) =>
        /untrusted_remote_content_([0-9a-f]{32})/.exec(c.query)?.[1],
      );
      expect(actNonces[0]).toBeTruthy();
      expect(actNonces[0]).toBe(actNonces[1]);
    });

    it("L5: pg_cron_list_jobs redacts SQL literals before compact truncation", async () => {
      const secret = `secret-token-${"z".repeat(220)}`;
      const { adapter } = createCapturingAdapter([
        {
          jobid: 1,
          jobname: "cleanup",
          schedule: "* * * * *",
          command: `SELECT notify('${secret}')`,
          nodename: "localhost",
          nodeport: 5432,
          database: "postgres",
          username: "postgres",
          active: true,
        },
      ]);
      const res = (await createCronListJobsTool(adapter).handler(
        { compact: true },
        createMockContext(),
      )) as { jobs: { command: string }[] };
      expect(res.jobs[0]?.command).not.toContain("secret-token-");
      expect(res.jobs[0]?.command).toContain("***");
    });

    it("L6: pg_pgcrypto_crypt labels $2x$ salts as bcrypt", async () => {
      const { adapter } = createCapturingAdapter([{ hash: "$2x$06$fakehash" }]);
      const cryptTool = getPgcryptoTools(adapter).find(
        (t) => t.name === "pg_pgcrypto_crypt",
      );
      const res = (await cryptTool!.handler(
        { password: "pw", salt: "$2x$06$1234567890123456789012" },
        createMockContext(),
      )) as { algorithm: string };
      expect(res.algorithm).toBe("bcrypt");
    });

    it("L7: update-badges parseCliArgs honors POSIX -- terminator", () => {
      const parsed = parseBadgeCliArgs(["--", "--strict"]);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).toContain('Unknown argument "--strict"');
      }
    });
  });
});
