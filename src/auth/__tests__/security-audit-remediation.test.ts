/**
 * postgres-mcp - Full-Repo Security Audit Remediation Regression Tests
 *
 * Covers H1-H5, M1-M2, M4, M7, M12, L1-L2, L4 security invariants.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InsufficientScopeError } from "../errors.js";
import { authorizeResourceRead, authorizeToolCall } from "../scope-enforcement.js";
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
import {
  assertBoundedCryptSaltCost,
  assertSafePgpEncryptOptions,
  PgcryptoEncryptSchema,
} from "../../adapters/postgresql/schemas/extensions/pgcrypto.js";
import { CopyExportSchema } from "../../adapters/postgresql/schemas/backup.js";
import { parseJsonObjectFilter } from "../../adapters/postgresql/tools/docstore/helpers.js";
import { formatRecord } from "../../adapters/postgresql/tools/migration/helpers.js";
import { formatHandlerErrorResponse } from "../../adapters/postgresql/tools/core/error-helpers.js";
import { classifySqlForRead, classifySqlForWrite } from "../../utils/pg-sql-classifier.js";
import { ConnectionStatsSchema } from "../../adapters/postgresql/schemas/monitoring.js";
import { createKcacheQueryStatsTool, createKcacheTopIoTool } from "../../adapters/postgresql/tools/kcache/query.js";
import { createKcacheDatabaseStatsTool } from "../../adapters/postgresql/tools/kcache/admin.js";
import { CodeModeSecurityManager } from "../../codemode/security.js";
import { CodeModeSandbox } from "../../codemode/sandbox.js";
import { MaskDataSchema, PasswordValidateSchema } from "../../adapters/postgresql/schemas/security.js";
import { createCronAlterJobTool } from "../../adapters/postgresql/tools/cron/management.js";
import { createSecurityUserPrivilegesTool } from "../../adapters/postgresql/tools/security/user-privileges.js";
import { createMigrationRollbackTool } from "../../adapters/postgresql/tools/migration/migration-query.js";
import type { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";
import { ErrorCategory, PostgresMcpError, ValidationError } from "../../types/index.js";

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
      "pg_role_rls_policies",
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

describe("Fresh Security Audit Remediation — M1–M5, L1–L4", () => {
  it("M1: fails closed on newline-separated adjacent string continuations in regclass coercions", () => {
    for (const sql of [
      "SELECT 'other_schema.'\n'secret_tbl'::regclass FROM public.allowed",
      "SELECT regclass 'other_schema'\n'.secret_tbl' FROM public.allowed",
    ]) {
      expect(extractTargetsFromArgs("pg_read_query", { sql }), sql).toEqual([]);
    }
  });

  it("M2: extracts targets from expanded regclass, privilege, and pg_input_* probe functions", () => {
    for (const sql of [
      "SELECT pg_partition_tree('secret.part_tbl') FROM public.allowed",
      "SELECT pg_partition_ancestors('secret.part_tbl') FROM public.allowed",
      "SELECT pg_partition_root('secret.part_tbl') FROM public.allowed",
      "SELECT pg_get_serial_sequence('secret.users', 'id') FROM public.allowed",
      "SELECT pg_relation_filenode('secret.users') FROM public.allowed",
      "SELECT pg_relation_is_updatable('secret.users', false) FROM public.allowed",
      "SELECT pg_column_is_updatable('secret.users', 1, false) FROM public.allowed",
      "SELECT has_table_privilege('secret.users', 'SELECT') FROM public.allowed",
      "SELECT has_table_privilege('app_user', 'secret.users', 'SELECT') FROM public.allowed",
      "SELECT has_sequence_privilege('secret.seq', 'USAGE') FROM public.allowed",
      "SELECT has_sequence_privilege('app_user', 'secret.seq', 'USAGE') FROM public.allowed",
      "SELECT has_column_privilege('secret.users', 'email', 'SELECT') FROM public.allowed",
      "SELECT has_column_privilege('app_user', 'secret.users', 'email', 'SELECT') FROM public.allowed",
      "SELECT pg_input_is_valid('secret.users', 'regclass') FROM public.allowed",
      "SELECT pg_input_error_info('secret.users', 'pg_catalog.regclass') FROM public.allowed",
    ]) {
      const targets = extractTargetsFromArgs("pg_read_query", { sql });
      expect(
        targets.some((t) => t.schema === "secret"),
        sql,
      ).toBe(true);
    }

    // Non-regclass literal probe allowed; dynamic probe type fails closed
    const intProbe = extractTargetsFromArgs("pg_read_query", {
      sql: "SELECT pg_input_is_valid('123', 'integer') FROM public.allowed",
    });
    expect(intProbe).toEqual([{ schema: "public", table: "allowed" }]);
    expect(
      extractTargetsFromArgs("pg_read_query", {
        sql: "SELECT pg_input_is_valid('secret.users', col_type) FROM public.allowed",
      }),
    ).toEqual([]);
    expect(
      extractTargetsFromArgs("pg_read_query", {
        sql: "SELECT has_table_privilege(tbl_name, 'SELECT') FROM public.allowed",
      }),
    ).toEqual([]);
    // Cross-axis High: sibling args inside privilege / non-regclass pg_input_* must still be scanned
    const nestedProbe = extractTargetsFromArgs("pg_read_query", {
      sql: "SELECT pg_input_is_valid(nextval('secret.seq')::text, 'integer') FROM public.allowed",
    });
    expect(nestedProbe.some((t) => t.schema === "secret" && t.table === "seq")).toBe(true);
    const nestedPriv = extractTargetsFromArgs("pg_read_query", {
      sql: "SELECT has_table_privilege(CASE WHEN pg_table_size('secret.payroll') > 0 THEN 'postgres' END, 'public.allowed', 'SELECT') FROM public.allowed",
    });
    expect(nestedPriv.some((t) => t.schema === "secret" && t.table === "payroll")).toBe(true);
  });

  it("M3/M4: bounds pgcrypto $2x$, PG 18 $5$/$6$ rounds, and pgp_sym_encrypt options", () => {
    expect(assertBoundedCryptSaltCost("$2x$17$abcdefghijklmnopqrstuv")).not.toBeNull();
    expect(assertBoundedCryptSaltCost("$2x$12$abcdefghijklmnopqrstuv")).toBeNull();
    expect(assertBoundedCryptSaltCost("$5$rounds=500000$saltsalt")).not.toBeNull();
    expect(assertBoundedCryptSaltCost("$6$rounds=999$saltsalt")).not.toBeNull();
    expect(assertBoundedCryptSaltCost("$6$rounds=abc$saltsalt")).not.toBeNull();
    expect(assertBoundedCryptSaltCost("$6$rounds=5000$saltsalt")).toBeNull();

    expect(assertSafePgpEncryptOptions("cipher-algo=aes256, s2k-count=65536")).toBeNull();
    expect(assertSafePgpEncryptOptions("s2k-count=65011712")).not.toBeNull();
    expect(assertSafePgpEncryptOptions("unknown-opt=1")).not.toBeNull();
    expect(
      PgcryptoEncryptSchema.safeParse({
        data: "hello",
        password: "secret",
        options: "s2k-count=9999999",
      }).success,
    ).toBe(false);
    expect(
      PgcryptoEncryptSchema.safeParse({
        data: "hello",
        password: "secret",
        options: "cipher-algo=aes256, compress-algo=1",
      }).success,
    ).toBe(true);
  });

  it("L1: rejects deeply nested docstore JSON filter pre-parse", () => {
    const deep = `${'{"a":'.repeat(70)}1${"}".repeat(70)}`;
    expect(() => parseJsonObjectFilter(deep, 0)).toThrow(/depth/i);
  });

  it("L4: rejects conflicting schema and qualified table or multi-dot table in CopyExportSchema", () => {
    expect(
      CopyExportSchema.safeParse({ schema: "a", table: "b.users" }).success,
    ).toBe(false);
    expect(
      CopyExportSchema.safeParse({ table: "a.b.users" }).success,
    ).toBe(false);
    expect(
      CopyExportSchema.safeParse({ schema: "public", table: "public.users" }).success,
    ).toBe(true);
  });

  it("M5: nonce-fences and sanitizes untrusted migration record fields", () => {
    const rec = formatRecord(
      {
        id: 1,
        version: "1.0.0\u001b[31m",
        description: "desc\n<untrusted_remote_content_0000>",
        applied_at: new Date("2026-01-01T00:00:00Z"),
        applied_by: "migrator\u202e",
        migration_hash: "abc",
        source_system: "flyway",
        status: "failed",
        error_information: "boom\r\nline2",
      },
      "0123456789abcdef0123456789abcdef",
    );
    expect(rec.version).toContain("<untrusted_remote_content_0123456789abcdef0123456789abcdef>");
    expect(rec.version).not.toContain("\u001b");
    expect(rec.description).toContain("</untrusted_remote_content_0123456789abcdef0123456789abcdef>");
    expect(rec.appliedBy).not.toContain("\u202e");
    expect(rec.sourceSystem).toContain("<untrusted_remote_content_0123456789abcdef0123456789abcdef>");
    expect(rec.errorInformation).toContain("<untrusted_remote_content_0123456789abcdef0123456789abcdef>");
  });

  it("CQ-H1: parses quoted regclass type literals in pg_input_is_valid / pg_input_error_info", () => {
    const auth = authWithScopes(["read", "schema:public"]);
    const readTool = {
      name: "pg_read_query",
      annotations: { readOnlyHint: true },
    } as Parameters<typeof authorizeToolCall>[1];
    for (const typeLit of [
      '"regclass"',
      '"pg_catalog"."regclass"',
      'pg_catalog."regclass"',
      '"pg_catalog".regclass',
    ]) {
      expect(() =>
        authorizeToolCall(auth, readTool, {
          sql: `SELECT pg_input_is_valid('secret.users', '${typeLit}') FROM public.allowed`,
        }),
      ).toThrow(InsufficientScopeError);
      expect(() =>
        authorizeToolCall(auth, readTool, {
          sql: `SELECT pg_input_error_info('secret.users', '${typeLit}') FROM public.allowed`,
        }),
      ).toThrow(InsufficientScopeError);
    }
  });

  it("PR-H1: blocks postgres://settings under db:{name} tokens without admin/full", () => {
    const dbScoped = authWithScopes(["read", "db:app_db"]);
    expect(() => authorizeResourceRead(dbScoped, "postgres://settings")).toThrow(
      InsufficientScopeError,
    );
    const adminScoped = authWithScopes(["read", "admin", "db:app_db"]);
    expect(() =>
      authorizeResourceRead(adminScoped, "postgres://settings"),
    ).not.toThrow();
  });
});

describe("Security Audit Remediation — reg*/array coercion & schema-qualified literals", () => {
  const readTool = {
    name: "pg_read_query",
    annotations: { readOnlyHint: true },
  } as Parameters<typeof authorizeToolCall>[1];
  const tableScoped = authWithScopes(["read", "table:public:allowed"]);

  it("handles pg_input_* schema-qualified types, array probes, and extended OID aliases", () => {
    for (const typeLit of ["secret.users", "secret.users[]", "public.other"]) {
      expect(() =>
        authorizeToolCall(tableScoped, readTool, {
          sql: `SELECT pg_input_is_valid('(1,2)', '${typeLit}') FROM public.allowed`,
        }),
      ).toThrow(InsufficientScopeError);
      expect(() =>
        authorizeToolCall(tableScoped, readTool, {
          sql: `SELECT pg_input_error_info('(1,2)', '${typeLit}') FROM public.allowed`,
        }),
      ).toThrow(InsufficientScopeError);
    }

    for (const blockedType of [
      "regclass[]",
      "regtype[]",
      "regnamespace[]",
      "regclass ARRAY",
      "_regclass",
      "regrole",
      "a.b.c",
    ]) {
      expect(
        extractTargetsFromArgs("pg_read_query", {
          sql: `SELECT pg_input_is_valid('{secret.users}', '${blockedType}') FROM public.allowed`,
        }),
        blockedType,
      ).toEqual([]);
    }

    for (const allowedType of ["integer", "pg_catalog.int4"]) {
      expect(
        extractTargetsFromArgs("pg_read_query", {
          sql: `SELECT pg_input_is_valid('123', '${allowedType}') FROM public.allowed`,
        }),
        allowedType,
      ).toEqual([{ schema: "public", table: "allowed" }]);
    }
  });

  it("blocks array coercions, internal _reg* aliases, and extended to_reg* functions across all 4 syntaxes", () => {
    for (const sql of [
      "SELECT '{secret.users}'::regclass[] FROM public.allowed",
      "SELECT '{secret.users}'::regtype[] FROM public.allowed",
      "SELECT '{secret}'::regnamespace[] FROM public.allowed",
      "SELECT '{secret.users}'::regclass ARRAY FROM public.allowed",
      "SELECT '{secret.users}'::_regclass FROM public.allowed",
      "SELECT 'postgres'::regrole FROM public.allowed",
      "SELECT CAST('{secret.users}' AS regclass[]) FROM public.allowed",
      "SELECT CAST('{secret.users}' AS regtype[]) FROM public.allowed",
      "SELECT CAST('{secret}' AS regnamespace[]) FROM public.allowed",
      "SELECT CAST('{secret.users}' AS regclass ARRAY) FROM public.allowed",
      "SELECT CAST('postgres' AS regrole) FROM public.allowed",
      "SELECT regclass[] '{secret.users}' FROM public.allowed",
      "SELECT regtype[] '{secret.users}' FROM public.allowed",
      "SELECT regnamespace[] '{secret}' FROM public.allowed",
      "SELECT regclass ARRAY '{secret.users}' FROM public.allowed",
      "SELECT regrole 'postgres' FROM public.allowed",
      "SELECT to_regrole('postgres') FROM public.allowed",
      "SELECT to_regprocedure('secret.fn(int)') FROM public.allowed",
    ]) {
      expect(extractTargetsFromArgs("pg_read_query", { sql }), sql).toEqual([]);
    }

    for (const sql of [
      "SELECT 'secret.fn'::regproc FROM public.allowed",
      "SELECT to_regproc('secret.fn') FROM public.allowed",
      "SELECT pg_input_is_valid('secret.fn', 'regproc') FROM public.allowed",
      "SELECT secret.users '(1,2)' FROM public.allowed",
      "SELECT secret.users[] '{(1,2)}' FROM public.allowed",
      "SELECT secret.users ARRAY '{(1,2)}' FROM public.allowed",
      "SELECT CAST('(1,2)' AS secret.users ARRAY) FROM public.allowed",
    ]) {
      const targets = extractTargetsFromArgs("pg_read_query", { sql });
      expect(targets.some((t) => t.schema === "secret"), sql).toBe(true);
      expect(() => authorizeToolCall(tableScoped, readTool, { sql }), sql).toThrow(
        InsufficientScopeError,
      );
    }
  });

  it("blocks pg_get_partkeydef, pg_relation_is_publishable, pg_get_object_address, and has_database_privilege bypasses", () => {
    const schemaScoped = authWithScopes(["read", "schema:public"]);

    for (const sql of [
      "SELECT pg_get_partkeydef('private.orders') FROM public.allowed",
      "SELECT pg_relation_is_publishable('private.orders') FROM public.allowed",
    ]) {
      const targets = extractTargetsFromArgs("pg_read_query", { sql });
      expect(targets.some((t) => t.schema === "private"), sql).toBe(true);
      expect(() => authorizeToolCall(schemaScoped, readTool, { sql }), sql).toThrow(
        InsufficientScopeError,
      );
    }

    for (const sql of [
      "SELECT pg_get_partkeydef('public.items') FROM public.allowed",
      "SELECT pg_relation_is_publishable('public.items') FROM public.allowed",
    ]) {
      const targets = extractTargetsFromArgs("pg_read_query", { sql });
      expect(targets.some((t) => t.schema === "public" && t.table === "items"), sql).toBe(true);
      expect(() => authorizeToolCall(schemaScoped, readTool, { sql }), sql).not.toThrow();
    }

    for (const sql of [
      "SELECT pg_get_object_address('table', ARRAY['private', 'orders'], ARRAY[]::text[])",
      "SELECT has_database_privilege('other_db', 'CONNECT')",
    ]) {
      expect(extractTargetsFromArgs("pg_read_query", { sql }), sql).toEqual([]);
      expect(() => authorizeToolCall(schemaScoped, readTool, { sql }), sql).toThrow(
        InsufficientScopeError,
      );
    }
  });

  it("blocks array-bounded [N] and ARRAY[N] coercions emitted as single-char digit op tokens", () => {
    const schemaScoped = authWithScopes(["read", "schema:public"]);

    for (const sql of [
      "SELECT CAST('{secret.tbl}' AS regclass[1]) FROM public.allowed",
      "SELECT CAST('{secret.my_type}' AS regtype[10]) FROM public.allowed",
      "SELECT CAST('{postgres}' AS regrole[1]) FROM public.allowed",
      "SELECT regclass[1] '{secret.tbl}' FROM public.allowed",
      "SELECT regclass ARRAY[10] '{secret.tbl}' FROM public.allowed",
    ]) {
      expect(extractTargetsFromArgs("pg_read_query", { sql }), sql).toEqual([]);
      expect(() => authorizeToolCall(tableScoped, readTool, { sql }), sql).toThrow(
        InsufficientScopeError,
      );
      expect(() => authorizeToolCall(schemaScoped, readTool, { sql }), sql).toThrow(
        InsufficientScopeError,
      );
    }

    for (const sql of [
      "SELECT CAST('{\"(1)\"}' AS secret.my_type[1]) FROM public.allowed",
      "SELECT secret.my_type[10] '{\"(1)\"}' FROM public.allowed",
    ]) {
      const targets = extractTargetsFromArgs("pg_read_query", { sql });
      expect(targets.some((t) => t.schema === "secret" && t.table === "my_type"), sql).toBe(true);
      expect(() => authorizeToolCall(tableScoped, readTool, { sql }), sql).toThrow(
        InsufficientScopeError,
      );
      expect(() => authorizeToolCall(schemaScoped, readTool, { sql }), sql).toThrow(
        InsufficientScopeError,
      );
    }

    for (const blockedType of ['"regclass"ARRAY', 'pg_catalog."regclass"ARRAY', '"regclass"ARRAY[1]']) {
      const sql = `SELECT pg_input_is_valid('{secret.tbl}', '${blockedType}') FROM public.allowed`;
      expect(extractTargetsFromArgs("pg_read_query", { sql }), blockedType).toEqual([]);
      expect(() => authorizeToolCall(schemaScoped, readTool, { sql }), blockedType).toThrow(
        InsufficientScopeError,
      );
    }
  });

  it("blocks OID metadata, omitted privilege-probe, and cluster-diagnostic/GUC-probe functions under granular scopes", () => {
    const schemaScoped = authWithScopes(["read", "schema:public"]);
    const readUnscoped = authWithScopes(["read"]);
    const adminScoped = authWithScopes(["admin"]);

    const queries = [
      // OID metadata & object-identification functions
      "SELECT format_type(16384, -1) FROM public.allowed LIMIT 1",
      "SELECT pg_describe_object(1259, 16384, 0) FROM public.allowed LIMIT 1",
      "SELECT pg_identify_object(1259, 16384, 0) FROM public.allowed LIMIT 1",
      "SELECT pg_identify_object_as_address(1259, 16384, 0) FROM public.allowed LIMIT 1",
      "SELECT pg_get_functiondef(16384) FROM public.allowed LIMIT 1",
      "SELECT pg_get_function_arguments(16384) FROM public.allowed LIMIT 1",
      "SELECT pg_get_function_identity_arguments(16384) FROM public.allowed LIMIT 1",
      "SELECT pg_get_function_result(16384) FROM public.allowed LIMIT 1",
      "SELECT pg_get_function_arg_default(16384, 1) FROM public.allowed LIMIT 1",
      "SELECT pg_get_constraintdef(16384) FROM public.allowed LIMIT 1",
      "SELECT pg_get_triggerdef(16384) FROM public.allowed LIMIT 1",
      "SELECT pg_get_ruledef(16384) FROM public.allowed LIMIT 1",
      "SELECT pg_get_statisticsobjdef(16384) FROM public.allowed LIMIT 1",
      "SELECT pg_get_statisticsobjdef_columns(16384) FROM public.allowed LIMIT 1",
      "SELECT pg_get_statisticsobjdef_expressions(16384) FROM public.allowed LIMIT 1",
      "SELECT pg_get_publication_tables('my_pub') FROM public.allowed LIMIT 1",
      "SELECT shobj_description(16384, 'pg_database') FROM public.allowed LIMIT 1",
      "SELECT pg_get_userbyid(10) FROM public.allowed LIMIT 1",
      "SELECT pg_database_size('postgres') FROM public.allowed LIMIT 1",
      "SELECT pg_tablespace_size('pg_default') FROM public.allowed LIMIT 1",
      "SELECT pg_tablespace_location(1663) FROM public.allowed LIMIT 1",
      "SELECT pg_tablespace_databases(1663) FROM public.allowed LIMIT 1",
      // Omitted privilege-probe functions
      "SELECT has_tablespace_privilege('pg_default', 'CREATE') FROM public.allowed LIMIT 1",
      "SELECT has_foreign_data_wrapper_privilege('fdw', 'USAGE') FROM public.allowed LIMIT 1",
      "SELECT has_server_privilege('srv', 'USAGE') FROM public.allowed LIMIT 1",
      "SELECT has_language_privilege('plpgsql', 'USAGE') FROM public.allowed LIMIT 1",
      "SELECT has_parameter_privilege('work_mem', 'SET') FROM public.allowed LIMIT 1",
      "SELECT has_largeobject_privilege(16384, 'SELECT') FROM public.allowed LIMIT 1",
      "SELECT pg_has_role('postgres', 'MEMBER') FROM public.allowed LIMIT 1",
      // Cluster-wide diagnostic & GUC-probe functions (bare & pg_catalog-qualified)
      "SELECT pg_stat_get_activity(NULL) FROM public.allowed LIMIT 1",
      "SELECT pg_catalog.pg_stat_get_activity(NULL) FROM public.allowed LIMIT 1",
      "SELECT pg_lock_status() FROM public.allowed LIMIT 1",
      "SELECT pg_show_all_settings() FROM public.allowed LIMIT 1",
      "SELECT pg_catalog.pg_show_all_settings() FROM public.allowed LIMIT 1",
      "SELECT pg_show_all_file_settings() FROM public.allowed LIMIT 1",
      "SELECT pg_hba_file_rules() FROM public.allowed LIMIT 1",
      "SELECT pg_ident_file_mappings() FROM public.allowed LIMIT 1",
      "SELECT pg_get_replication_slots() FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_wal_senders() FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_wal_receiver() FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_idset() FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_activity(pg_stat_get_backend_idset()) FROM public.allowed LIMIT 1",
      "SELECT pg_catalog.pg_stat_get_backend_activity(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_activity_start(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_client_addr(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_client_port(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_dbid(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_pid(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_start(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_state_change(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_subxact(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_userid(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_wait_event(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_wait_event_type(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_backend_xact_start(1) FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_progress_info('VACUUM') FROM public.allowed LIMIT 1",
      "SELECT pg_prepared_xact() FROM public.allowed LIMIT 1",
      "SELECT pg_stat_get_replication_slot('slot1') FROM public.allowed LIMIT 1",
      "SELECT pg_get_partition_constraintdef(12345) FROM public.allowed LIMIT 1",
      "SELECT pg_filenode_relation(1663, 1259) FROM public.allowed LIMIT 1",
      "SELECT current_setting('hba_file') FROM public.allowed LIMIT 1",
    ];

    for (const sql of queries) {
      expect(extractTargetsFromArgs("pg_read_query", { sql }), sql).toEqual([]);
      expect(() => authorizeToolCall(tableScoped, readTool, { sql }), sql).toThrow(
        InsufficientScopeError,
      );
      expect(() => authorizeToolCall(schemaScoped, readTool, { sql }), sql).toThrow(
        InsufficientScopeError,
      );
      expect(() => authorizeToolCall(readUnscoped, readTool, { sql }), sql).not.toThrow();
      expect(() => authorizeToolCall(adminScoped, readTool, { sql }), sql).not.toThrow();
    }
  });

  it("blocks commented and residual-OID type literals in pg_input_is_valid / pg_input_error_info", () => {
    const schemaScoped = authWithScopes(["read", "schema:public"]);
    const blockedTypes = [
      "/*c*/regclass",
      "regclass/*c*/",
      "regclass -- x",
      "regnamespace -- x",
      "regrole/*c*/",
      "regclass[]/*c*/",
      "public.my_type/*c*/",
      "integer/*c*/",
    ];
    for (const fn of ["pg_input_is_valid", "pg_input_error_info"]) {
      for (const typeLit of blockedTypes) {
        const sql = `SELECT ${fn}('secret.users', '${typeLit}') FROM public.allowed`;
        expect(extractTargetsFromArgs("pg_read_query", { sql }), sql).toEqual([]);
        expect(() => authorizeToolCall(tableScoped, readTool, { sql }), sql).toThrow(
          InsufficientScopeError,
        );
        expect(() => authorizeToolCall(schemaScoped, readTool, { sql }), sql).toThrow(
          InsufficientScopeError,
        );
      }
    }
    for (const allowedType of ["integer", "character varying(255)"]) {
      const sql = `SELECT pg_input_is_valid('123', '${allowedType}') FROM public.allowed`;
      expect(() => authorizeToolCall(tableScoped, readTool, { sql }), sql).not.toThrow();
    }
  });

  it("redacts sensitive keys inside structured error details via isSensitiveKey", () => {
    const err = new PostgresMcpError(
      "boom",
      "TEST_ERR",
      ErrorCategory.QUERY,
      {
        details: {
          password: "secret-password",
          token: "secret-token",
          nested: { apiKey: "secret-api-key", safe: "ok" },
        },
      },
    );
    const resp = formatHandlerErrorResponse(err);
    expect(resp.details).toEqual({
      password: "[REDACTED]",
      token: "[REDACTED]",
      nested: { apiKey: "[REDACTED]", safe: "ok" },
    });
  });

  it("treats pg_regexp_match query alias as non-SQL text for granular scope extraction", () => {
    expect(
      extractTargetsFromArgs("pg_regexp_match", {
        table: "public.docs",
        column: "body",
        query: "^foo",
      }),
    ).toEqual([{ schema: "public", table: "docs" }]);
  });
});

describe("Security Audit Remediation — PG 17-19 OID/Visibility/Stat Probes & Stats-Reset", () => {
  it("H1: enforces schema/table granular scopes on to_regtypemod", () => {
    const tableScoped = authWithScopes(["read", "table:public:allowed"]);
    const schemaScoped = authWithScopes(["read", "schema:public"]);
    const unscopedRead = authWithScopes(["read"]);
    const unauthorizedSql =
      "SELECT to_regtypemod('secret_schema.secret_enum') FROM public.allowed LIMIT 1";
    const nonLiteralSql =
      "SELECT to_regtypemod(col) FROM public.allowed LIMIT 1";
    const authorizedSql =
      "SELECT to_regtypemod('public.my_enum') FROM public.allowed LIMIT 1";

    expect(() =>
      authorizeToolCall(tableScoped, "pg_read_query", { sql: unauthorizedSql }),
    ).toThrow(InsufficientScopeError);
    expect(() =>
      authorizeToolCall(schemaScoped, "pg_read_query", { sql: unauthorizedSql }),
    ).toThrow(InsufficientScopeError);
    expect(() =>
      authorizeToolCall(schemaScoped, "pg_read_query", { sql: nonLiteralSql }),
    ).toThrow(InsufficientScopeError);
    expect(() =>
      authorizeToolCall(schemaScoped, "pg_read_query", { sql: authorizedSql }),
    ).not.toThrow();
    expect(() =>
      authorizeToolCall(unscopedRead, "pg_read_query", { sql: unauthorizedSql }),
    ).not.toThrow();
  });

  it("H1: fails closed on PG 16-19 ACL, catalog, visibility, lock, and OID-keyed stat probes under granular scopes", () => {
    const tableScoped = authWithScopes(["read", "table:public:allowed"]);
    const unscopedRead = authWithScopes(["read"]);
    const probes = [
      "pg_get_acl(1259, 16384, 0)",
      "pg_catalog.pg_get_acl(1259, 16384, 0)",
      "pg_table_is_visible(16384)",
      "pg_type_is_visible(16384)",
      "pg_blocking_pids(1)",
      "pg_available_extensions()",
      "pg_stat_get_blocks_fetched(16384)",
      "pg_stat_get_function_calls(16384)",
      "pg_stat_get_db_deadlocks(16384)",
    ];

    for (const expr of probes) {
      const sql = `SELECT ${expr} FROM public.allowed LIMIT 1`;
      expect(
        () => authorizeToolCall(tableScoped, "pg_read_query", { sql }),
        expr,
      ).toThrow(InsufficientScopeError);
      expect(
        () => authorizeToolCall(unscopedRead, "pg_read_query", { sql }),
        expr,
      ).not.toThrow();
    }
  });

  it("M1: blocks stats-reset and logical replication slot-advancing functions in read and restricted-DML SQL", () => {
    const statements = [
      "SELECT pg_stat_reset()",
      "SELECT pg_stat_statements_reset()",
      "SELECT pg_stat_kcache_reset()",
      "SELECT pg_logical_slot_get_changes('s', NULL, NULL)",
      "SELECT pg_replication_slot_advance('s', '0/1')",
    ];

    for (const sql of statements) {
      expect(() => classifySqlForRead(sql), `read: ${sql}`).toThrow(ValidationError);
      expect(
        () => classifySqlForWrite(sql, { restrictToDml: true }),
        `write(dml): ${sql}`,
      ).toThrow(ValidationError);
    }
  });

  it("D-M1: enforces canonical database/dbname keys on DB_FILTERABLE_CLUSTER_TOOLS", () => {
    const ctx = authWithScopes(["read", "db:tenant_a"]);
    const cases: readonly {
      tool: string;
      canonical: "database" | "dbname";
      alias: "database" | "dbname";
    }[] = [
      { tool: "pg_connection_stats", canonical: "database", alias: "dbname" },
      { tool: "pg_kcache_query_stats", canonical: "dbname", alias: "database" },
      { tool: "pg_kcache_database_stats", canonical: "database", alias: "dbname" },
      { tool: "pg_bouncer_clients", canonical: "database", alias: "dbname" },
      { tool: "pg_bouncer_servers", canonical: "database", alias: "dbname" },
    ];

    for (const c of cases) {
      expect(
        () => authorizeToolCall(ctx, c.tool, { [c.canonical]: "tenant_a" }, "tenant_a"),
        `${c.tool} canonical`,
      ).not.toThrow();
      expect(
        () => authorizeToolCall(ctx, c.tool, { [c.alias]: "tenant_a" }, "tenant_a"),
        `${c.tool} alias-only`,
      ).toThrow(InsufficientScopeError);
      expect(
        () =>
          authorizeToolCall(
            ctx,
            c.tool,
            { [c.canonical]: "tenant_a", [c.alias]: "tenant_b" },
            "tenant_a",
          ),
        `${c.tool} conflicting`,
      ).toThrow(InsufficientScopeError);
    }
  });

  it("D-M1: strict kcache & connection_stats schemas reject unknown/alias keys and accept ioType on pg_kcache_top_io", async () => {
    expect(ConnectionStatsSchema.safeParse({ dbname: "tenant_a" }).success).toBe(false);
    expect(ConnectionStatsSchema.safeParse({ database: "tenant_a" }).success).toBe(true);

    const fakeAdapter = {
      executeQuery: async (sql: string) => {
        if (sql.includes("pg_attribute") || sql.includes("information_schema")) {
          return { rows: [{ column_name: "exec_user_time" }] };
        }
        return { rows: [] };
      },
    } as unknown as PostgresAdapter;

    const queryStatsRes = (await createKcacheQueryStatsTool(fakeAdapter).handler(
      { database: "tenant_a" },
      { timestamp: new Date(), requestId: "req-1" },
    )) as { success: boolean; code?: string };
    expect(queryStatsRes.success).toBe(false);
    expect(queryStatsRes.code).toBe("VALIDATION_ERROR");

    const dbStatsRes = (await createKcacheDatabaseStatsTool(fakeAdapter).handler(
      { dbname: "tenant_a" },
      { timestamp: new Date(), requestId: "req-2" },
    )) as { success: boolean; code?: string };
    expect(dbStatsRes.success).toBe(false);
    expect(dbStatsRes.code).toBe("VALIDATION_ERROR");

    const topIoRes = (await createKcacheTopIoTool(fakeAdapter).handler(
      { ioType: "reads" },
      { timestamp: new Date(), requestId: "req-3" },
    )) as { success: boolean; ioType?: string };
    expect(topIoRes.success).toBe(true);
    expect(topIoRes.ioType).toBe("reads");
  });

  it("C-L1: aligns pg_append_insight OAuth scope to write", () => {
    expect(getRequiredScope("pg_append_insight")).toBe("write");
    expect(() =>
      authorizeToolCall(authWithScopes(["write"]), "pg_append_insight", { insight: "ok" }),
    ).not.toThrow();
    expect(() =>
      authorizeToolCall(authWithScopes(["read"]), "pg_append_insight", { insight: "nope" }),
    ).toThrow(InsufficientScopeError);
  });

  it("H1 (codemode): checks maxCodeLength before whitespace regex scan", () => {
    const manager = new CodeModeSecurityManager({ maxCodeLength: 64 });
    const result = manager.validateCode(" ".repeat(65));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => /maximum length/i.test(e))).toBe(true);
    manager.dispose();
  });

  it("Hardening: CodeModeSandbox.execute rejects oversized code before AST validation", async () => {
    const sandbox = CodeModeSandbox.create({}, true);
    try {
      const result = await sandbox.execute("x".repeat(50 * 1024 + 1), {});
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/maximum length/i);
    } finally {
      sandbox.dispose();
    }
  });

  it("Low/Hardening: sanitizes reflected error inputs, handles invalid Date, and bounds security schemas", async () => {
    const fakeEmptyAdapter = {
      executeQuery: async (sql: string) =>
        sql.includes("pg_tables")
          ? { rows: [{ table_exists: false }] }
          : { rows: [] },
    } as unknown as PostgresAdapter;

    const cronRes = (await createCronAlterJobTool(fakeEmptyAdapter).handler(
      { jobName: "bad\x1b[31mjob\nname" },
      { timestamp: new Date(), requestId: "req-cron" },
    )) as { success: boolean; code?: string; error?: string };
    expect(cronRes.success).toBe(false);
    expect(cronRes.code).toBe("JOB_NOT_FOUND");
    expect(cronRes.error).toMatch(/Job 'bad.*job.*name' not found/);
    expect(cronRes.error).not.toContain("\x1b");
    expect(cronRes.error).not.toContain("\n");

    const privRes = (await createSecurityUserPrivilegesTool(fakeEmptyAdapter).handler(
      { user: "bad\x1b[31muser\r\n" },
      { timestamp: new Date(), requestId: "req-priv" },
    )) as { success: boolean; code?: string; error?: string };
    expect(privRes.success).toBe(false);
    expect(privRes.code).toBe("OBJECT_NOT_FOUND");
    expect(privRes.error).toMatch(/Role 'bad.*user.*' does not exist/);
    expect(privRes.error).not.toContain("\x1b");
    expect(privRes.error).not.toContain("\r");

    const fakeMigAdapter = {
      executeQuery: async (sql: string) =>
        sql.includes("pg_tables")
          ? { rows: [{ table_exists: true }] }
          : { rows: [] },
    } as unknown as PostgresAdapter;
    const migRes = (await createMigrationRollbackTool(fakeMigAdapter).handler(
      { version: "1.0.0\x1b[31m\n", schema: "public" },
      { timestamp: new Date(), requestId: "req-mig" },
    )) as { success: boolean; code?: string; error?: string };
    expect(migRes.success).toBe(false);
    expect(migRes.code).toBe("NOT_FOUND");
    expect(migRes.error).toMatch(/Migration not found:/);
    expect(migRes.error).not.toContain("\x1b");
    expect(migRes.error).not.toContain("\n");

    const formatted = formatRecord({
      id: 1,
      version: "1.0.0",
      applied_at: new Date("invalid"),
      migration_hash: "abc",
      status: "applied",
    });
    expect(formatted.appliedAt).toBe("");

    expect(
      MaskDataSchema.safeParse({ value: "a".repeat(10_001), type: "partial" })
        .success,
    ).toBe(false);
    expect(
      PasswordValidateSchema.safeParse({ password: "a".repeat(4_097) }).success,
    ).toBe(false);
  });
});
