import { describe, expect, it, vi } from "vitest";
import { validateAstOrError } from "../codemode/ast-validator.js";
import { normalizeParams } from "../codemode/api/normalize.js";
import {
  VacuumSchema,
  AnalyzeSchema,
  ClusterSchema,
  CopyImportSchemaBase,
  CopyImportSchema,
} from "../adapters/postgresql/schemas/index.js";
import { createPartmanResource } from "../adapters/postgresql/resources/partman.js";
import { createSecuritySensitiveTablesTool } from "../adapters/postgresql/tools/security/data-protection.js";
import { getOperationsTools } from "../adapters/postgresql/tools/ltree/operations.js";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { RequestContext } from "../types/index.js";

const mockCtx = {} as RequestContext;

describe("code-quality audit 2026-12-27 regressions", () => {
  it("allows class PropertyDefinition keys named after forbidden identifiers", () => {
    expect(validateAstOrError("class C { process = 1; constructorName = 2; }")).toBeNull();
  });

  it("wraps OBJECT_WRAP_MAP objects when called with trailing options (args.length > 1)", () => {
    const normalized = normalizeParams(
      "object",
      [{ name: "alice" }, { schema: "public" }],
      "jsonb",
    );
    expect(normalized).toEqual({ data: { name: "alice" }, schema: "public" });
  });

  it("rejects conflicting schema and multi-dot table names in Vacuum/Analyze/Cluster schemas", () => {
    expect(() =>
      VacuumSchema.parse({ schema: "other", table: "public.users" }),
    ).toThrow(/conflicting or multi-part schema|conflicting schema|multi-dot/i);
    expect(() => VacuumSchema.parse({ table: "a.b.c" })).toThrow(
      /conflicting or multi-part schema|conflicting schema|multi-dot/i,
    );
    expect(() =>
      AnalyzeSchema.parse({ schema: "other", table: "public.users" }),
    ).toThrow(/conflicting or multi-part schema|conflicting schema|multi-dot/i);
    expect(() =>
      ClusterSchema.parse({ schema: "other", table: "public.users" }),
    ).toThrow(/conflicting or multi-part schema|conflicting schema|multi-dot/i);
    expect(
      VacuumSchema.parse({ schema: "public", table: "public.users" }),
    ).toMatchObject({ schema: "public", table: "users" });
  });

  it("exports CopyImportSchemaBase matching CopyImportSchema", () => {
    expect(CopyImportSchemaBase).toBe(CopyImportSchema);
  });

  it("escapes LIKE metacharacters for ILIKE ANY in pg_security_sensitive_tables", async () => {
    const executeQuery = vi.fn().mockResolvedValue({ rows: [] });
    const adapter = { executeQuery } as unknown as PostgresAdapter;
    const tool = createSecuritySensitiveTablesTool(adapter);
    await tool.handler(
      { patterns: ["user_email%\\test"] },
      mockCtx,
    );
    expect(executeQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = executeQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("ILIKE ANY($2::text[])");
    expect(params[1]).toEqual(["%user\\_email\\%\\\\test%"]);
  });

  it("checks pg_catalog.pg_class.relkind for ltree index pre-check", async () => {
    const executeQuery = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ data_type: "USER-DEFINED", udt_name: "ltree" }],
      })
      .mockResolvedValueOnce({ rows: [{ relkind: "i" }] })
      .mockResolvedValueOnce({ rows: [] });
    const adapter = { executeQuery } as unknown as PostgresAdapter;
    const tool = getOperationsTools(adapter).find(
      (t) => t.name === "pg_ltree_create_index",
    );
    expect(tool).toBeDefined();
    await tool!.handler(
      { table: "nodes", column: "path" },
      mockCtx,
    );
    const idxQuery = executeQuery.mock.calls
      .map((c) => String(c[0]))
      .find((s) => s.includes("SELECT c.relkind") && s.includes("pg_catalog.pg_class"));
    expect(idxQuery).toBeDefined();
  });

  it("populates empty partman configs and reports installed state", async () => {
    const executeQuery = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ extversion: "5.0.0", schema_name: "partman" }],
      })
      .mockResolvedValue({ rows: [] });
    const adapter = { executeQuery } as unknown as PostgresAdapter;
    const resource = createPartmanResource(adapter);
    const raw = (await resource.handler("postgres://partman", mockCtx)) as string;
    const parsed = JSON.parse(raw) as {
      extensionInstalled: boolean;
      partitionSetCount: number;
      recommendations: string[];
    };
    expect(parsed.extensionInstalled).toBe(true);
    expect(parsed.partitionSetCount).toBe(0);
    expect(parsed.recommendations.some((r) => r.includes("No partition sets"))).toBe(true);
  });
});
