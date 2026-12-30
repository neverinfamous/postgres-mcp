/**
 * Regression tests for the fresh full-repo code-quality audit remediation.
 */

import { describe, expect, it, vi } from "vitest";
import { splitSchemaTable } from "../adapters/postgresql/tools/schema/catalog-helpers.js";
import { createVectorResource } from "../adapters/postgresql/resources/vector.js";
import { createSecurityUserPrivilegesTool } from "../adapters/postgresql/tools/security/user-privileges.js";
import { findLastTopLevelSemicolon } from "../utils/pg-sql-lexer.js";
import { parseToolFilter } from "../filtering/tool-filter.js";
import { checkBearerAuth } from "../transports/http/request-guards.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "./mocks/index.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HttpTransportConfig } from "../transports/http/types.js";

describe("fresh full-repo code-quality audit regressions", () => {
  it("fails closed on malformed or conflicting qualified names in splitSchemaTable", () => {
    expect(splitSchemaTable("public.users", undefined)).toEqual({
      schema: "public",
      table: "users",
    });
    expect(splitSchemaTable("public.users", "public")).toEqual({
      schema: "public",
      table: "users",
    });
    expect(() => splitSchemaTable("public.users", "other")).toThrow(
      /conflicting schema/i,
    );
    expect(() => splitSchemaTable("a.b.c", undefined)).toThrow(
      /invalid qualified table name/i,
    );
    expect(() => splitSchemaTable("public.", undefined)).toThrow(
      /invalid qualified table name/i,
    );
  });

  it("uses 0-based indkey slice in postgres://vector resource query", async () => {
    const adapter = createMockPostgresAdapter();
    adapter.executeQuery.mockImplementation((sql: string) => {
      if (sql.includes("pg_extension")) {
        return Promise.resolve({ rows: [{ extversion: "0.8.0" }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const resource = createVectorResource(adapter);
    await resource.handler(
      "postgres://vector",
      createMockRequestContext(),
    );
    const indexSql = adapter.executeQuery.mock.calls
      .map((c) => String(c[0]))
      .find((s) => s.includes("pg_index idx"));
    expect(indexSql).toBeDefined();
    expect(indexSql).toContain(
      "ANY((idx.indkey::int2[])[0 : idx.indnkeyatts - 1])",
    );
    expect(indexSql).not.toContain("ANY(idx.indkey)");
  });

  it("reports tableGrantsTruncated when a role exceeds 100 table grants", async () => {
    const adapter = createMockPostgresAdapter();
    const grantRows = Array.from({ length: 101 }, (_, i) => ({
      grantee: "app_user",
      schema: "public",
      table_name: `t_${String(i)}`,
      privilege_type: "SELECT",
      is_grantable: "NO",
    }));
    adapter.executeQuery.mockImplementation((sql: string) => {
      if (sql.includes("FROM pg_roles")) {
        return Promise.resolve({
          rows: [
            {
              role_name: "app_user",
              is_superuser: false,
              inherits: true,
              can_create_role: false,
              can_create_db: false,
              can_login: true,
              is_replication: false,
              bypass_rls: false,
              connection_limit: -1,
              valid_until: null,
            },
          ],
        });
      }
      if (sql.includes("information_schema.role_table_grants")) {
        return Promise.resolve({ rows: grantRows });
      }
      return Promise.resolve({ rows: [] });
    });

    const tool = createSecurityUserPrivilegesTool(adapter);
    const result = (await tool.handler(
      { includeRoles: false, includeGrants: true },
      createMockRequestContext(),
    )) as {
      users: Array<{ tableGrants: unknown[]; tableGrantsTruncated?: boolean }>;
    };
    expect(result.users).toHaveLength(1);
    expect(result.users[0]?.tableGrants).toHaveLength(100);
    expect(result.users[0]?.tableGrantsTruncated).toBe(true);
  });

  it("finds last top-level semicolon while ignoring strings, comments, and dollar quotes", () => {
    const sql = "SELECT 'a;b', $tag$c;d$tag$ /* ; */ -- ;\n;";
    expect(findLastTopLevelSemicolon(sql)).toBe(sql.length - 1);
    expect(findLastTopLevelSemicolon("SELECT ';'; -- trailing")).toBe(10);
    expect(findLastTopLevelSemicolon("SELECT ';'")).toBe(-1);
    const dollarIdent = "SELECT a$b$ FROM items;";
    expect(findLastTopLevelSemicolon(dollarIdent)).toBe(dollarIdent.length - 1);
    const wordSuffixedQuote = "SELECT colE'\\';";
    expect(findLastTopLevelSemicolon(wordSuffixedQuote)).toBe(
      wordSuffixedQuote.length - 1,
    );
  });

  it("sanitizes control characters in unknown tool-filter error messages", () => {
    expect(() => parseToolFilter("bad\x1b[31mtoken")).toThrow(
      /Unknown tool, group, or preset in tool filter:/,
    );
    try {
      parseToolFilter("bad\n\r\x1b[31mtoken");
      expect.unreachable("expected parseToolFilter to throw");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain("\x1b");
      expect(msg).not.toContain("\n");
      expect(msg).not.toContain("\r");
    }
  });

  it("accepts case-insensitive bearer scheme in HTTP static bearer auth guard", () => {
    const req = {
      headers: { authorization: "bearer secret-token" },
    } as IncomingMessage;
    const res = {
      writeHead: vi.fn(),
      end: vi.fn(),
    } as unknown as ServerResponse;
    const config = {
      port: 3000,
      host: "127.0.0.1",
      authToken: "secret-token",
    } as HttpTransportConfig;

    expect(checkBearerAuth(req, res, "/mcp", config, false)).toBe(false);
    expect(res.writeHead).not.toHaveBeenCalled();
  });
});
