/**
 * postgres-mcp - Fresh Full-Repo Security Audit Regression Tests (2026-12-25)
 *
 * Covers H1-H2, M1-M2, and L1-L4 security invariants.
 */

import { describe, expect, it, vi } from "vitest";
import { InsufficientScopeError } from "../auth/errors.js";
import { authorizeToolCall } from "../auth/scope-enforcement.js";
import type { AuthenticatedContext } from "../auth/transport-agnostic.js";
import {
  redactInlineSecrets,
  redactPgSettingValue,
  sanitizeLogText,
} from "../utils/log-sanitizer.js";
import { CodeModeSandbox } from "../codemode/sandbox.js";
import { CodeModeSecurityManager } from "../codemode/security.js";
import {
  createSecurityAuditTool,
  createSecurityFirewallRulesTool,
} from "../adapters/postgresql/tools/security/audit.js";
import {
  createSecurityEncryptionStatusTool,
  createSecuritySSLStatusTool,
} from "../adapters/postgresql/tools/security/encryption.js";
import {
  createSecurityMaskDataTool,
  createSecuritySensitiveTablesTool,
} from "../adapters/postgresql/tools/security/data-protection.js";
import { createSecurityUserPrivilegesTool } from "../adapters/postgresql/tools/security/user-privileges.js";
import { createRoleGrantsTool } from "../adapters/postgresql/tools/roles/privileges.js";
import { createUserRolesTool } from "../adapters/postgresql/tools/roles/session.js";
import type { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import type { RequestContext } from "../types/index.js";

function authWithScopes(scopes: string[]): AuthenticatedContext {
  return {
    authenticated: true,
    claims: {
      sub: "user-1",
      scopes,
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    scopes,
  };
}

function makeMockAdapter(
  queryImpl: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
): PostgresAdapter {
  return {
    executeQuery: vi.fn(queryImpl),
    getPgBouncerConfig: vi.fn(() => ({
      connectionString: "postgres://admin@127.0.0.1:6432/pgbouncer",
      maxConnections: 2,
      queryTimeoutMs: 5000,
    })),
    getPgBouncerPool: vi.fn(() => ({
      query: queryImpl,
    })),
  } as unknown as PostgresAdapter;
}

const dummyCtx = {} as RequestContext;

describe("H1: regtype, regnamespace & composite-type cast scope enforcement", () => {
  const publicOnly = authWithScopes(["read", "schema:public"]);
  const tableOnly = authWithScopes(["read", "table:public:allowed"]);
  const secretSchema = authWithScopes(["read", "schema:secret"]);
  const secretTable = authWithScopes(["read", "table:secret:users"]);

  const blockedCrossSchemaQueries = [
    "SELECT (NULL::secret.users).* FROM public.allowed LIMIT 1",
    "SELECT CAST(NULL AS secret.users) FROM public.allowed LIMIT 1",
    "SELECT to_regtype('secret.users') FROM public.allowed LIMIT 1",
    "SELECT to_regnamespace('secret') FROM public.allowed LIMIT 1",
    "SELECT pg_input_is_valid('secret.users', 'regtype') FROM public.allowed LIMIT 1",
    "SELECT pg_input_error_info('secret', 'regnamespace') FROM public.allowed LIMIT 1",
    "SELECT 'secret.users'::regtype FROM public.allowed LIMIT 1",
    "SELECT regtype 'secret.users' FROM public.allowed LIMIT 1",
    "SELECT CAST('secret.users' AS regtype) FROM public.allowed LIMIT 1",
    "SELECT 'secret'::regnamespace FROM public.allowed LIMIT 1",
    "SELECT pg_catalog.regtype('secret.users') FROM public.allowed LIMIT 1",
  ];

  for (const sql of blockedCrossSchemaQueries) {
    it(`blocks cross-schema probe under schema:public: ${sql}`, () => {
      expect(() => authorizeToolCall(publicOnly, "pg_read_query", { sql })).toThrow(
        InsufficientScopeError,
      );
    });
  }

  it("blocks (NULL::secret.users).* under table:public:allowed", () => {
    expect(() =>
      authorizeToolCall(tableOnly, "pg_read_query", {
        sql: "SELECT (NULL::secret.users).* FROM public.allowed LIMIT 1",
      }),
    ).toThrow(InsufficientScopeError);
  });

  it("allows matching schema:secret and table:secret:users scopes", () => {
    expect(() =>
      authorizeToolCall(secretSchema, "pg_read_query", {
        sql: "SELECT (NULL::secret.users).*, to_regtype('secret.users'), to_regnamespace('secret')",
      }),
    ).not.toThrow();
    expect(() =>
      authorizeToolCall(secretTable, "pg_read_query", {
        sql: "SELECT (NULL::secret.users).*, to_regtype('secret.users')",
      }),
    ).not.toThrow();
  });

  it("still allows pg_catalog and built-in casts", () => {
    expect(() =>
      authorizeToolCall(publicOnly, "pg_read_query", {
        sql: "SELECT 'abc'::pg_catalog.text, 42::integer, CAST(1 AS pg_catalog.int4) FROM public.allowed",
      }),
    ).not.toThrow();
  });

  it("fails closed on non-literal or adjacent-string regtype casts", () => {
    expect(() =>
      authorizeToolCall(publicOnly, "pg_read_query", {
        sql: "SELECT to_regtype(current_setting('x')) FROM public.allowed",
      }),
    ).toThrow(InsufficientScopeError);
    expect(() =>
      authorizeToolCall(publicOnly, "pg_read_query", {
        sql: "SELECT 'secret.'\n'users'::regtype FROM public.allowed",
      }),
    ).toThrow(InsufficientScopeError);
  });
});

describe("H2: KV secret redaction (secrets?) and pg_security_firewall_rules fencing", () => {
  it("redacts plural radiussecrets and ldapbindpasswd in redactInlineSecrets", () => {
    const out = redactInlineSecrets(
      "ldapbindpasswd=SuperSecretBind123 radiussecrets=SharedRadiusKey99",
    );
    expect(out).not.toContain("SuperSecretBind123");
    expect(out).not.toContain("SharedRadiusKey99");
    expect(out).toContain("[REDACTED]");
  });

  it("redacts and fences pg_security_firewall_rules options with a single nonce", async () => {
    const adapter = makeMockAdapter(async () => ({
      rows: [
        {
          line_number: 1,
          type: "host",
          database: ["all"],
          user_name: ["app_user"],
          address: "10.0.0.1",
          netmask: "255.255.255.0",
          auth_method: "ldap",
          options: [
            "ldapbindpasswd=SuperSecretBind123",
            "radiussecrets=SharedRadiusKey99",
          ],
        },
      ],
    }));
    const tool = createSecurityFirewallRulesTool(adapter);
    const res = (await tool.handler({}, dummyCtx)) as {
      success: boolean;
      rules: Array<Record<string, unknown>>;
    };
    expect(res.success).toBe(true);
    const serialized = JSON.stringify(res.rules);
    expect(serialized).not.toContain("SuperSecretBind123");
    expect(serialized).not.toContain("SharedRadiusKey99");
    expect(serialized).toContain("[REDACTED]");
    const nonces = new Set(
      [...serialized.matchAll(/<untrusted_remote_content_([0-9a-f]{32})>/g)].map(
        (m) => m[1],
      ),
    );
    expect(nonces.size).toBe(1);
  });
});

describe("M1 & L1: Code Mode control/BiDi stripping and isolate secret preview redaction", () => {
  it("strips C0/C1/BiDi characters from sandbox error egress", async () => {
    const sandbox = CodeModeSandbox.create();
    try {
      const res = await sandbox.execute(
        'throw new Error("bad\\u202Emsg\\u001b[31m\\u2028next");',
        {},
      );
      expect(res.success).toBe(false);
      expect(res.error?.includes("\u202E")).toBe(false);
      expect(res.error?.includes("\u001b")).toBe(false);
      expect(res.error?.includes("\u2028")).toBe(false);
    } finally {
      sandbox.dispose();
    }
  });

  it("strips C0/C1/BiDi characters in CodeModeSecurityManager audit preview & error log", () => {
    const mgr = new CodeModeSecurityManager();
    const record = mgr.createExecutionRecord(
      'const x = "a\u202Eb\u001b[31mc";',
      {
        success: false,
        error: "err\u202E\u2029tail",
        metrics: { wallTimeMs: 1, cpuTimeMs: 1, memoryUsedMb: 1 },
      },
      true,
      "client-1",
    );
    expect(record.codePreview.includes("\u202E")).toBe(false);
    expect(record.codePreview.includes("\u001b")).toBe(false);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mgr.auditLog(record);
      const logged = spy.mock.calls.flat().map(String).join(" ");
      expect(logged.includes("\u202E")).toBe(false);
      expect(logged.includes("\u2029")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("redacts prefixed secrets in isolate-truncated (>100KB) previews", async () => {
    const sandbox = CodeModeSandbox.create();
    try {
      const res = await sandbox.execute(
        'return "db_password=TopSecretDb99 radiussecrets=RadSecret42 " + "x".repeat(120000);',
        {},
      );
      expect(res.success).toBe(true);
      const serialized = JSON.stringify(res.result);
      expect(serialized).not.toContain("TopSecretDb99");
      expect(serialized).not.toContain("RadSecret42");
      expect(serialized).toContain("[REDACTED]");
    } finally {
      sandbox.dispose();
    }
  });
});

describe("M2: redactPgSettingValue parity in SSL & encryption status tools", () => {
  it("redacts ssl_*_file paths in pg_security_ssl_status and pg_security_encryption_status", async () => {
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes("pg_stat_ssl")) {
        return { rows: [{ pid: 1, ssl: true, version: "TLSv1.3", cipher: "TLS_AES_256_GCM_SHA384", client_dn: "CN=ok" }] };
      }
      if (sql.includes("pg_extension")) {
        return { rows: [{ "?column?": 1 }] };
      }
      return {
        rows: [
          { name: "ssl", setting: "on" },
          { name: "password_encryption", setting: "scram-sha-256" },
          { name: "ssl_ca_file", setting: "/etc/ssl/private/ca.pem" },
          { name: "ssl_cert_file", setting: "/etc/ssl/private/server.crt" },
          { name: "ssl_key_file", setting: "/etc/ssl/private/server.key" },
          { name: "ssl_crl_file", setting: "/etc/ssl/private/crl.pem" },
        ],
      };
    });

    const sslRes = (await createSecuritySSLStatusTool(adapter).handler({}, dummyCtx)) as {
      configuration: Record<string, string>;
    };
    expect(sslRes.configuration["ssl_key_file"]).toBe("[REDACTED]");
    expect(sslRes.configuration["ssl_cert_file"]).toBe("[REDACTED]");
    expect(sslRes.configuration["ssl_ca_file"]).toBe("[REDACTED]");
    expect(sslRes.configuration["ssl_crl_file"]).toBe("[REDACTED]");

    const encRes = (await createSecurityEncryptionStatusTool(adapter).handler({}, dummyCtx)) as {
      certificates: Record<string, string>;
    };
    expect(encRes.certificates["ssl_key_file"]).toBe("[REDACTED]");
    expect(encRes.certificates["ssl_cert_file"]).toBe("[REDACTED]");
    expect(encRes.certificates["ssl_ca_file"]).toBe("[REDACTED]");
    expect(encRes.certificates["ssl_crl_file"]).toBe("[REDACTED]");
  });
});

describe("L2, L3 & L4: metadata fencing, requiredScopes, and shared pgbouncer nonce", () => {
  it("declares explicit requiredScopes: ['admin'] on all 4 security tools (L3)", () => {
    const adapter = makeMockAdapter(async () => ({ rows: [] }));
    expect(createSecurityEncryptionStatusTool(adapter).requiredScopes).toEqual(["admin"]);
    expect(createSecurityAuditTool(adapter).requiredScopes).toEqual(["admin"]);
    expect(createSecurityFirewallRulesTool(adapter).requiredScopes).toEqual(["admin"]);
    expect(createSecurityUserPrivilegesTool(adapter).requiredScopes).toEqual(["admin"]);
  });

  it("fences non-simple catalog identifiers in sensitive_tables, role_grants, user_roles, and user_privileges (L2)", async () => {
    const evil = 'evil"role<script>';
    const adapter = makeMockAdapter(async (sql) => {
      if (sql.includes("matched AS")) {
        return {
          rows: [
            {
              table_name: evil,
              column_name: "email_bad name",
              data_type: "custom type",
              udt_name: "udt bad",
              is_nullable: "YES",
              column_default: null,
              table_rank: 1,
              _total_columns: 1,
            },
          ],
        };
      }
      if (sql.includes("FROM pg_roles WHERE rolname = $1")) {
        return { rows: [{ "?column?": 1 }] };
      }
      if (sql.includes("information_schema.role_table_grants")) {
        return {
          rows: [
            {
              grantee: evil,
              schema: "bad schema",
              table_schema: "bad schema",
              table_name: evil,
              privilege_type: "SELECT",
              is_grantable: "NO",
            },
          ],
        };
      }
      if (sql.includes("pg_auth_members")) {
        return {
          rows: [
            {
              role: evil,
              member_name: evil,
              granted_role: evil,
              adminOption: false,
              setOption: true,
            },
          ],
        };
      }
      return {
        rows: [
          {
            role_name: evil,
            is_superuser: false,
            inherits: true,
            can_create_role: false,
            can_create_db: false,
            can_login: true,
            is_replication: false,
            bypass_rls: false,
            connection_limit: -1,
            valid_until: null,
            cnt: 1,
          },
        ],
      };
    });

    const stRes = JSON.stringify(
      await createSecuritySensitiveTablesTool(adapter).handler({}, dummyCtx),
    );
    expect(stRes).toContain("<untrusted_remote_content_");

    const rgRes = JSON.stringify(
      await createRoleGrantsTool(adapter).handler({ role: evil }, dummyCtx),
    );
    expect(rgRes).toContain("<untrusted_remote_content_");

    const urRes = JSON.stringify(
      await createUserRolesTool(adapter).handler({ user: evil }, dummyCtx),
    );
    expect(urRes).toContain("<untrusted_remote_content_");

    const upRes = JSON.stringify(
      await createSecurityUserPrivilegesTool(adapter).handler({ user: evil }, dummyCtx),
    );
    expect(upRes).toContain("<untrusted_remote_content_");
  });
});

describe("Backtick template-literal and PG 18 setting redaction", () => {
  it("redacts backtick-quoted secrets with spaces in redactInlineSecrets and sanitizeLogText", () => {
    const pw = redactInlineSecrets("const password = `my secret token`");
    expect(pw).toBe("const password=[REDACTED]");
    expect(pw).not.toContain("secret");

    const apiKey = sanitizeLogText("const api_key = `key with spaces`");
    expect(apiKey).toBe("const api_key=[REDACTED]");
    expect(apiKey).not.toContain("spaces");

    const escaped = redactInlineSecrets("const secret: `part \\`still secret\\` end`");
    expect(escaped).toBe("const secret:[REDACTED]");
    expect(escaped).not.toContain("still secret");
  });

  it("redacts PostgreSQL 18 oauth_validator_libraries via redactPgSettingValue", () => {
    expect(
      redactPgSettingValue(
        "oauth_validator_libraries",
        "/usr/lib/postgresql/oauth_val.so",
      ),
    ).toBe("[REDACTED]");
  });
});

describe("Code-quality audit regressions (2026-12-30)", () => {
  it("sanitizes echoed invalid type values in pg_security_firewall_rules and pg_security_mask_data", async () => {
    const adapter = makeMockAdapter(async () => ({ rows: [] }));
    const dirtyType = "\u001b[31mfoo\r\nbar\u202e";

    const fwRes = (await createSecurityFirewallRulesTool(adapter).handler(
      { type: dirtyType },
      dummyCtx,
    )) as { success: boolean; code: string; error: string };
    expect(fwRes.success).toBe(false);
    expect(fwRes.code).toBe("VALIDATION_ERROR");
    expect(fwRes.error.includes("\u001b")).toBe(false);
    expect(fwRes.error.includes("\r")).toBe(false);
    expect(fwRes.error.includes("\n")).toBe(false);
    expect(fwRes.error.includes("\u202e")).toBe(false);

    const maskRes = (await createSecurityMaskDataTool(adapter).handler(
      { value: "hello", type: dirtyType },
      dummyCtx,
    )) as { success: boolean; code: string; error: string };
    expect(maskRes.success).toBe(false);
    expect(maskRes.code).toBe("VALIDATION_ERROR");
    expect(maskRes.error.includes("\u001b")).toBe(false);
    expect(maskRes.error.includes("\r")).toBe(false);
    expect(maskRes.error.includes("\n")).toBe(false);
    expect(maskRes.error.includes("\u202e")).toBe(false);
  });

  it("aligns isolate KV_SECRET_RE backtick boundary and escaped-newline parity", async () => {
    const sandbox = CodeModeSandbox.create();
    try {
      const res = await sandbox.execute(
        'return "password=secret`tail " + "x".repeat(120000);',
        {},
      );
      expect(res.success).toBe(true);
      const preview = (res.result as { preview: string }).preview;
      expect(preview).not.toContain("secret");
      expect(preview).toContain("password=[REDACTED]`tail");
    } finally {
      sandbox.dispose();
    }

    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const bootstrapSrc = readFileSync(
      resolve("src/codemode/sandbox-ivm-bootstrap.ts"),
      "utf8",
    );
    const sanitizerSrc = readFileSync(
      resolve("src/utils/log-sanitizer.ts"),
      "utf8",
    );
    const bootMatch = /const KV_SECRET_RE = pinRegex\(\s*(\/[^\n]+\/gi),/.exec(
      bootstrapSrc,
    );
    const hostMatch = /const KV_SECRET_RE =\s*(\/[^\n]+\/gi);/.exec(
      sanitizerSrc,
    );
    expect(bootMatch?.[1]).toBeDefined();
    expect(hostMatch?.[1]).toBeDefined();
    const normalizedBoot = bootMatch?.[1]
      ?.replaceAll("\\\\", "\\")
      .replaceAll("\\`", "`");
    // [INTENT]: Isolate KV_SECRET_RE intentionally adds (?!\\") before the unquoted branch to skip escaped quotes already handled by KV_ESC_PREFIX_RE.
    expect(normalizedBoot).toContain('|(?!\\\\")[^\\s,;)"\'`]+');
    expect(normalizedBoot?.replace('|(?!\\\\")', "|")).toBe(hostMatch?.[1]);
  });
});
