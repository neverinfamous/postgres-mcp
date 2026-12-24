/**
 * postgres-mcp - Full-Repo Security Audit Remediation Regression Tests
 *
 * Covers H1-H5, M1-M2, M4, M7, M12, L1-L2, L4 security invariants.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InsufficientScopeError } from "../errors.js";
import { authorizeToolCall } from "../scope-enforcement.js";
import { extractTargetsFromArgs } from "../scope-target-extraction.js";
import { getRequiredScope } from "../scope-map.js";
import type { AuthenticatedContext } from "../transport-agnostic.js";
import { validateAstAndExtractOffset } from "../../codemode/ast-validator.js";
import { toJsonString } from "../../adapters/postgresql/tools/jsonb/read.js";
import { safeUnknownRecordSchema } from "../../adapters/postgresql/schemas/prototype-guard.js";
import { RoleAssignSchemaBase, UserRolesSchemaBase } from "../../adapters/postgresql/schemas/roles.js";
import { CreateTableSchemaBase, CreateTableSchema } from "../../adapters/postgresql/schemas/core/queries.js";
import { VectorSearchSchemaBase, VectorSearchSchema } from "../../adapters/postgresql/schemas/vector/input.js";
import { StatsDescriptiveSchemaBase } from "../../adapters/postgresql/schemas/stats/base-schemas.js";

function authWithScopes(scopes: string[]): AuthenticatedContext {
  return {
    authenticated: true,
    scopes,
    claims: { sub: "tester", exp: Math.floor(Date.now() / 1000) + 3600 },
  };
}

describe("Security Audit Remediation — H1/H3/H4/H5 Scope Isolation", () => {
  it("H1: blocks db:{name} tokens on unfiltered cluster-wide and ecosystem read tools", () => {
    const ctx = authWithScopes(["read", "db:tenant_a"]);
    const blocked = [
      "pg_bouncer_pools",
      "pg_bouncer_stats",
      "pg_bouncer_databases",
      "pg_bouncer_lists",
      "pg_bouncer_config",
      "pg_patroni_status",
      "pg_patroni_cluster",
      "pg_patroni_health",
      "pg_patroni_config",
      "pg_patroni_history",
      "pg_backrest_version",
      "pg_backrest_info",
      "pg_backrest_check",
      "pg_backrest_verify",
      "pg_backrest_archive_status",
      "pg_logical_replication",
      "pg_wal_receiver",
      "pg_wal_status",
      "pg_replication_status",
      "pg_recovery_status",
      "pg_replication_lag",
      "pg_role_list",
      "pg_role_grants",
      "pg_role_attributes",
      "pg_user_roles",
      "pg_show_settings",
      "pg_system_health",
      "pg_connection_pool_optimize",
      "pg_analyze_workload_indexes",
    ];
    for (const tool of blocked) {
      expect(() => authorizeToolCall(ctx, tool, {}, "tenant_a"), tool).toThrow(
        InsufficientScopeError,
      );
    }
  });

  it("H1: requires explicit matching database arg on pg_bouncer_clients and pg_bouncer_servers", () => {
    const ctx = authWithScopes(["read", "db:tenant_a"]);
    for (const tool of ["pg_bouncer_clients", "pg_bouncer_servers"]) {
      expect(() => authorizeToolCall(ctx, tool, {}, "tenant_a")).toThrow(
        InsufficientScopeError,
      );
      expect(() =>
        authorizeToolCall(ctx, tool, { database: "tenant_b" }, "tenant_a"),
      ).toThrow(InsufficientScopeError);
      expect(() =>
        authorizeToolCall(ctx, tool, { database: "tenant_a" }, "tenant_a"),
      ).not.toThrow();
    }
  });

  it("H4: gates pg_security_firewall_status and pg_security_ssl_status behind admin", () => {
    expect(getRequiredScope("pg_security_firewall_status")).toBe("admin");
    expect(getRequiredScope("pg_security_ssl_status")).toBe("admin");
    const readCtx = authWithScopes(["read"]);
    expect(() =>
      authorizeToolCall(readCtx, "pg_security_firewall_status", {}),
    ).toThrow(InsufficientScopeError);
    expect(() =>
      authorizeToolCall(readCtx, "pg_security_ssl_status", {}),
    ).toThrow(InsufficientScopeError);
  });

  it("H5: fails closed on pg_cascade_simulator under schema/table granular tokens", () => {
    expect(
      extractTargetsFromArgs("pg_cascade_simulator", {
        schema: "tenant_a",
        table: "users",
      }),
    ).toEqual([]);
    const ctx = authWithScopes(["read", "schema:tenant_a"]);
    expect(() =>
      authorizeToolCall(ctx, "pg_cascade_simulator", {
        schema: "tenant_a",
        table: "users",
      }),
    ).toThrow(InsufficientScopeError);
  });
});

describe("Security Audit Remediation — H2 regclass & L2 schema conflict", () => {
  it("H2: extracts relation targets from regclass metadata functions and ::regclass casts", () => {
    const viewDefTargets = extractTargetsFromArgs("pg_read_query", {
      sql: "SELECT pg_get_viewdef('secret.private_view') FROM public.allowed LIMIT 1",
    });
    expect(viewDefTargets).toContainEqual({
      schema: "secret",
      table: "private_view",
    });
    expect(viewDefTargets).toContainEqual({
      schema: "public",
      table: "allowed",
    });

    const castTargets = extractTargetsFromArgs("pg_read_query", {
      sql: "SELECT 'secret.payroll'::regclass FROM public.allowed LIMIT 1",
    });
    expect(castTargets).toContainEqual({
      schema: "secret",
      table: "payroll",
    });
  });

  it("H2: fails closed on non-literal regclass function arguments", () => {
    expect(
      extractTargetsFromArgs("pg_read_query", {
        sql: "SELECT pg_table_size(tbl) FROM public.allowed",
      }),
    ).toEqual([]);
  });

  it("L2: fails closed when schema and schemaName conflict", () => {
    expect(
      extractTargetsFromArgs("pg_describe_table", {
        schema: "public",
        schemaName: "secret",
        table: "users",
      }),
    ).toEqual([]);
  });

  it("H1: intercepts all regclass coercion forms and fails closed on non-literals", () => {
    // Non-literal / numeric OID / parenthesized / concat casts fail closed
    for (const sql of [
      "SELECT 16385::regclass::text FROM public.allowed LIMIT 1",
      "SELECT ('secret.tbl')::regclass FROM public.allowed",
      "SELECT ('secret' || '.tbl')::regclass FROM public.allowed",
      "SELECT 'secret' || '.tbl'::regclass FROM public.allowed",
      "SELECT CAST(16385 AS regclass) FROM public.allowed",
      "SELECT CAST('secret' || '.tbl' AS pg_catalog.regclass) FROM public.allowed",
      "SELECT regclass(16385) FROM public.allowed",
      "SELECT pg_catalog.regclass(tbl) FROM public.allowed",
    ]) {
      expect(extractTargetsFromArgs("pg_read_query", { sql })).toEqual([]);
    }

    // Standalone literal coercions extract their target relation
    expect(
      extractTargetsFromArgs("pg_read_query", {
        sql: "SELECT 'secret.users'::regclass FROM public.allowed",
      }),
    ).toEqual([
      { schema: "secret", table: "users" },
      { schema: "public", table: "allowed" },
    ]);
    expect(
      extractTargetsFromArgs("pg_read_query", {
        sql: "SELECT CAST('secret.users' AS pg_catalog.regclass) FROM public.allowed",
      }),
    ).toEqual([
      { schema: "secret", table: "users" },
      { schema: "public", table: "allowed" },
    ]);
    expect(
      extractTargetsFromArgs("pg_read_query", {
        sql: "SELECT regclass 'secret.users' FROM public.allowed",
      }),
    ).toEqual([
      { schema: "secret", table: "users" },
      { schema: "public", table: "allowed" },
    ]);
    expect(
      extractTargetsFromArgs("pg_read_query", {
        sql: "SELECT pg_catalog.regclass('secret.users') FROM public.allowed",
      }),
    ).toEqual([
      { schema: "secret", table: "users" },
      { schema: "public", table: "allowed" },
    ]);
  });
});

describe("Security Audit Remediation — M1/M4/M7/M12/L4", () => {
  it("M1: strips quotes and CRLF from InsufficientScopeError.wwwAuthenticate", () => {
    const err = new InsufficientScopeError(['db:a"\r\nX-Injected: 1']);
    expect(err.wwwAuthenticate).not.toContain("\r");
    expect(err.wwwAuthenticate).not.toContain("\n");
    expect(err.wwwAuthenticate).toBe(
      'Bearer error="insufficient_scope", scope="db:aX-Injected: 1"',
    );
  });

  it("M4: caps AST recursion depth", () => {
    const deep = `${"[".repeat(300)}1${"]".repeat(300)}`;
    const result = validateAstAndExtractOffset(deep);
    expect(result.error).not.toBeNull();
    expect(result.error?.error).toContain("depth");
  });

  it("L4: avoids raw vs sha256 AST cache-key collisions", () => {
    const longScript = `// ${"x".repeat(2100)}\nreturn 1;`;
    const digest = createHash("sha256").update(longScript, "utf8").digest("hex");
    expect(validateAstAndExtractOffset(longScript).error).toBeNull();
    const shortResult = validateAstAndExtractOffset(digest);
    // If digest collided with the cached long script entry, validation would falsely return error: null
    if (/^[0-9]/.test(digest)) {
      expect(shortResult.error).not.toBeNull();
    } else {
      expect(shortResult.autoReturnOffset).toBe(0);
    }
  });

  it("M7: rejects deeply nested raw JSON strings in toJsonString", () => {
    const deepJson = `${"[".repeat(80)}1${"]".repeat(80)}`;
    expect(() => toJsonString(deepJson)).toThrow(/depth/i);
  });

  it("M12: rejects own __proto__/constructor/prototype keys and keeps Base schemas relaxed", () => {
    const recordSchema = safeUnknownRecordSchema();
    const withProto = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    expect(recordSchema.safeParse(withProto).success).toBe(false);
    expect(recordSchema.safeParse({ constructor: {} }).success).toBe(false);
    expect(recordSchema.safeParse({ ok: 1 }).success).toBe(true);

    // Relaxed *SchemaBase accepts alias-only / out-of-range inputs for structured VALIDATION_ERROR
    expect(RoleAssignSchemaBase.safeParse({ role: "r", member: "u" }).success).toBe(true);
    expect(UserRolesSchemaBase.safeParse({ role: "r" }).success).toBe(true);
    expect(StatsDescriptiveSchemaBase.safeParse({ tableName: "t", col: "c" }).success).toBe(true);
    expect(CreateTableSchemaBase.safeParse({ table: "t", constraints: [{ type: "bad" }] }).success).toBe(true);
    expect(CreateTableSchema.safeParse({ table: "t", columns: [{ name: "a", type: "int" }], constraints: [{ type: "bad" }] }).success).toBe(false);
    expect(VectorSearchSchemaBase.safeParse({ vector: new Array<number>(16_001).fill(0) }).success).toBe(true);
    expect(VectorSearchSchema.safeParse({ vector: new Array<number>(16_001).fill(0) }).success).toBe(false);
  });
});
