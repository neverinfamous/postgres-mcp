import { describe, expect, it, vi } from "vitest";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import {
  createCreateTableTool,
  createDescribeTableTool,
  createDropTableTool,
} from "../adapters/postgresql/tools/core/tables.js";
import {
  createSecurityAuditTool,
  createSecurityFirewallStatusTool,
} from "../adapters/postgresql/tools/security/audit.js";
import type { RequestContext } from "../types/index.js";

const mockCtx = {} as RequestContext;

describe("code-quality audit 2026-12-29 regressions", () => {
  it("uses prototype-safe Map accumulation for dynamic pg_settings and pg_hba_file_rules keys", async () => {
    const auditExecuteQuery = vi.fn(async (sql: string) => {
      if (sql.includes("FROM pg_settings")) {
        return {
          rows: [
            { name: "__proto__", setting: "polluted" },
            { name: "ssl", setting: "on" },
            { name: "password_encryption", setting: "scram-sha-256" },
            { name: "log_connections", setting: "on" },
            { name: "log_disconnections", setting: "on" },
          ],
        };
      }
      if (sql.includes("FROM pg_roles")) {
        return { rows: [{ cnt: "1" }] };
      }
      if (sql.includes("FROM pg_authid")) {
        return { rows: [{ cnt: "0" }] };
      }
      return { rows: [] };
    });

    const auditTool = createSecurityAuditTool({
      executeQuery: auditExecuteQuery,
    } as unknown as PostgresAdapter);
    const auditRes = (await auditTool.handler({}, mockCtx)) as {
      success: boolean;
      summary: { critical: number };
    };
    expect(auditRes.success).toBe(true);
    expect(auditRes.summary.critical).toBe(0);
    const hbaTrustCall = auditExecuteQuery.mock.calls.find(([sql]) =>
      sql.includes("pg_hba_file_rules"),
    );
    expect(hbaTrustCall?.[0]).toContain("auth_method = 'trust'");
    expect(hbaTrustCall?.[0]).not.toContain("GROUP BY");

    const fwTool = createSecurityFirewallStatusTool({
      executeQuery: vi.fn().mockResolvedValue({
        rows: [
          { type: "__proto__", auth_method: "constructor", cnt: "2" },
          { type: "hostssl", auth_method: "scram-sha-256", cnt: "3" },
        ],
      }),
    } as unknown as PostgresAdapter);
    const fwRes = (await fwTool.handler({}, mockCtx)) as {
      success: boolean;
      totalRules: number;
      rulesByType: Record<string, number>;
      authMethods: Record<string, number>;
      hostsslEnforced: boolean;
    };
    expect(fwRes.success).toBe(true);
    expect(fwRes.totalRules).toBe(5);
    expect(fwRes.hostsslEnforced).toBe(true);
    expect(Object.hasOwn(fwRes.rulesByType, "__proto__")).toBe(true);
    expect(fwRes.rulesByType["__proto__"]).toBe(2);
    expect(Object.hasOwn(fwRes.authMethods, "constructor")).toBe(true);
    expect(fwRes.authMethods["constructor"]).toBe(2);
  });

  it("preserves table/tableName aliases in pg_create_table error context", async () => {
    const duplicateErr = Object.assign(new Error("relation already exists"), {
      code: "42P07",
    });
    const adapter = {
      executeQuery: vi.fn().mockRejectedValue(duplicateErr),
      invalidateTableCache: vi.fn(),
    } as unknown as PostgresAdapter;
    const tool = createCreateTableTool(adapter);

    const byTable = (await tool.handler(
      {
        table: "orders_alias",
        schema: "sales",
        columns: [{ name: "id", type: "integer" }],
      },
      mockCtx,
    )) as { success: boolean; error: string };
    expect(byTable.success).toBe(false);
    expect(byTable.error).toContain("Table 'orders_alias' already exists.");

    const byTableName = (await tool.handler(
      {
        tableName: "invoices_alias",
        schema: "sales",
        columns: [{ name: "id", type: "integer" }],
      },
      mockCtx,
    )) as { success: boolean; error: string };
    expect(byTableName.success).toBe(false);
    expect(byTableName.error).toContain("Table 'invoices_alias' already exists.");
  });

  it("quotes sequence hint and uses Map lookup for relkind in pg_describe_table", async () => {
    const seqTool = createDescribeTableTool({
      executeQuery: vi.fn().mockResolvedValue({ rows: [{ relkind: "S" }] }),
    } as unknown as PostgresAdapter);
    const seqRes = (await seqTool.handler(
      { table: "order_seq", schema: "sales" },
      mockCtx,
    )) as { success: boolean; error: string };
    expect(seqRes.success).toBe(false);
    expect(seqRes.error).toContain('SELECT * FROM "sales"."order_seq"');

    const unknownTool = createDescribeTableTool({
      executeQuery: vi
        .fn()
        .mockResolvedValue({ rows: [{ relkind: "toString" }] }),
    } as unknown as PostgresAdapter);
    const unknownRes = (await unknownTool.handler(
      { table: "x", schema: "public" },
      mockCtx,
    )) as { success: boolean; error: string };
    expect(unknownRes.success).toBe(false);
    expect(unknownRes.error).toContain("unknown type (toString)");
  });

  it("checks pg_class relkind IN ('r', 'p') before dropping in pg_drop_table", async () => {
    const executeQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const tool = createDropTableTool({
      executeQuery,
      invalidateTableCache: vi.fn(),
    } as unknown as PostgresAdapter);
    const res = (await tool.handler(
      { table: "old_tbl", schema: "public", ifExists: true },
      mockCtx,
    )) as { success: boolean; existed: boolean };
    expect(res.success).toBe(true);
    expect(res.existed).toBe(false);
    const preCheckSql = String(executeQuery.mock.calls[0]?.[0]);
    expect(preCheckSql).toContain("pg_catalog.pg_class");
    expect(preCheckSql).toContain("c.relkind IN ('r', 'p')");
  });
});
