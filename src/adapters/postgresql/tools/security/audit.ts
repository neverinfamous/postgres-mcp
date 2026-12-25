/**
 * PostgreSQL Security - Audit and Firewall Tools
 *
 * Tools for security auditing, HBA/firewall monitoring, and compliance.
 * 3 tools total.
 */

import {
  formatHandlerErrorResponse,
  getPgSqlState,
} from "../core/error-helpers.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnlySensitive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asString } from "../../../../utils/type-guards.js";
import { createResponseFenceNonce, fenceUntrustedContent, sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  SecurityAuditSchemaBase,
  SecurityAuditSchema,
  FirewallStatusSchemaBase,
  FirewallStatusSchema,
  FirewallRulesSchemaBase,
  FirewallRulesSchema,
  SecurityAuditOutputSchema,
  FirewallStatusOutputSchema,
  FirewallRulesOutputSchema,
} from "../../schemas/index.js";

// =============================================================================
// Types
// =============================================================================

interface AuditFinding {
  check: string;
  severity: "info" | "warning" | "critical";
  status: "pass" | "warn" | "fail";
  message: string;
  recommendation?: string | undefined;
}

// =============================================================================
// pg_security_audit
// =============================================================================

async function checkSecurityGucFindings(
  adapter: PostgresAdapter,
): Promise<AuditFinding[]> {
  try {
    const res = await adapter.executeQuery(`
      SELECT name, setting
      FROM pg_settings
      WHERE name IN ('ssl', 'password_encryption', 'log_connections', 'log_disconnections')
    `);
    const settings: Record<string, string> = {};
    for (const r of res.rows ?? []) {
      settings[asString(r["name"])] = asString(r["setting"]);
    }
    const sslEnabled = settings["ssl"] === "on";
    const method = settings["password_encryption"] ?? "unknown";
    const isScram = method === "scram-sha-256";
    const logConn = settings["log_connections"] === "on";
    const logDisconn = settings["log_disconnections"] === "on";
    return [
      {
        check: "SSL/TLS",
        severity: sslEnabled ? "info" : "critical",
        status: sslEnabled ? "pass" : "fail",
        message: sslEnabled
          ? "SSL is enabled"
          : "SSL is not enabled — connections are unencrypted",
        recommendation: sslEnabled
          ? undefined
          : "Enable SSL by setting ssl = on in postgresql.conf and configuring certificates",
      },
      {
        check: "Password Encryption",
        severity: isScram ? "info" : "warning",
        status: isScram ? "pass" : "warn",
        message: `Password encryption method: ${method}`,
        recommendation: isScram
          ? undefined
          : "Upgrade to scram-sha-256: ALTER SYSTEM SET password_encryption = 'scram-sha-256'",
      },
      {
        check: "Connection Logging",
        severity: logConn && logDisconn ? "info" : "warning",
        status: logConn && logDisconn ? "pass" : "warn",
        message: `log_connections: ${logConn ? "on" : "off"}, log_disconnections: ${logDisconn ? "on" : "off"}`,
        recommendation:
          logConn && logDisconn
            ? undefined
            : "Enable connection auditing: ALTER SYSTEM SET log_connections = on; ALTER SYSTEM SET log_disconnections = on",
      },
    ];
  } catch (err: unknown) {
    if (getPgSqlState(err) !== "42501") throw err;
    return [
      {
        check: "SSL/TLS",
        severity: "warning",
        status: "warn",
        message: "Could not determine SSL status",
      },
      {
        check: "Password Encryption",
        severity: "warning",
        status: "warn",
        message: "Could not determine password encryption method",
      },
      {
        check: "Connection Logging",
        severity: "info",
        status: "warn",
        message: "Cannot check connection logging settings. Skipped.",
      },
    ];
  }
}

async function checkSuperuserFinding(
  adapter: PostgresAdapter,
): Promise<AuditFinding | null> {
  try {
    const superResult = await adapter.executeQuery(`
      SELECT count(*) as cnt FROM pg_roles WHERE rolsuper = true
    `);
    const superCount = Number(superResult.rows?.[0]?.["cnt"] ?? 0);
    return {
      check: "Superuser Exposure",
      severity: superCount > 2 ? "warning" : "info",
      status: superCount > 2 ? "warn" : "pass",
      message: `${String(superCount)} superuser role(s) found`,
      recommendation:
        superCount > 2
          ? "Minimize superuser roles. Use GRANT for specific privileges instead."
          : undefined,
    };
  } catch (err: unknown) {
    if (getPgSqlState(err) !== "42501") throw err;
    return {
      check: "Superuser Exposure",
      severity: "info",
      status: "warn",
      message: "Cannot check superuser roles. Skipped.",
    };
  }
}

async function checkPasswordlessRolesFinding(
  adapter: PostgresAdapter,
): Promise<AuditFinding> {
  try {
    const noPwResult = await adapter.executeQuery(`
      SELECT count(*) as cnt
      FROM pg_authid
      WHERE rolcanlogin = true
        AND rolpassword IS NULL
    `);
    const noPwCount = Number(noPwResult.rows?.[0]?.["cnt"] ?? 0);
    if (noPwCount > 0) {
      return {
        check: "Passwordless Login Roles",
        severity: "critical",
        status: "fail",
        message: `${String(noPwCount)} login role(s) have no password set`,
        recommendation:
          "Set passwords for all login roles or disable login: ALTER ROLE rolename NOLOGIN",
      };
    }
    return {
      check: "Passwordless Login Roles",
      severity: "info",
      status: "pass",
      message: "All login roles have passwords set",
    };
  } catch (err: unknown) {
    if (getPgSqlState(err) !== "42501") throw err;
    // pg_authid requires superuser — skip gracefully
    return {
      check: "Passwordless Login Roles",
      severity: "info",
      status: "warn",
      message: "Cannot check pg_authid (requires superuser). Skipped.",
    };
  }
}

async function checkHbaTrustFinding(
  adapter: PostgresAdapter,
): Promise<AuditFinding> {
  try {
    const hbaResult = await adapter.executeQuery(`
      SELECT type, auth_method, count(*) as cnt
      FROM pg_hba_file_rules
      WHERE error IS NULL
      GROUP BY type, auth_method
      ORDER BY type, auth_method
    `);
    const trustRules = (hbaResult.rows ?? []).filter(
      (r: Record<string, unknown>) => r["auth_method"] === "trust",
    );
    const trustCount = trustRules.reduce(
      (sum: number, r: Record<string, unknown>) => sum + Number(r["cnt"] ?? 0),
      0,
    );
    if (trustCount > 0) {
      return {
        check: "HBA Trust Authentication",
        severity: "critical",
        status: "fail",
        message: `${String(trustCount)} pg_hba.conf rule(s) use 'trust' authentication (no password required)`,
        recommendation:
          "Replace 'trust' with 'scram-sha-256' or 'md5' in pg_hba.conf",
      };
    }
    return {
      check: "HBA Trust Authentication",
      severity: "info",
      status: "pass",
      message: "No 'trust' authentication rules found",
    };
  } catch (err: unknown) {
    if (getPgSqlState(err) !== "42501") throw err;
    return {
      check: "HBA Rules",
      severity: "info",
      status: "warn",
      message:
        "Cannot read pg_hba_file_rules (requires superuser or pg_read_all_settings). Skipped.",
    };
  }
}

async function handleSecurityAudit(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = SecurityAuditSchema.parse(params);
    const limit = parsed.limit ?? 20;
    const includeHba = parsed.includeHba ?? true;

    const [gucFindings, superFinding, noPwFinding, hbaFinding] =
      await Promise.all([
        checkSecurityGucFindings(adapter),
        checkSuperuserFinding(adapter),
        checkPasswordlessRolesFinding(adapter),
        includeHba ? checkHbaTrustFinding(adapter) : Promise.resolve(null),
      ]);

    const findings: AuditFinding[] = [...gucFindings];
    if (superFinding !== null) findings.push(superFinding);
    findings.push(noPwFinding);
    if (hbaFinding !== null) findings.push(hbaFinding);

    const limitedFindings = findings.slice(0, limit);
    return {
      success: true,
      findings: limitedFindings,
      summary: {
        total: findings.length,
        passed: findings.filter((f) => f.status === "pass").length,
        warnings: findings.filter((f) => f.status === "warn").length,
        critical: findings.filter((f) => f.status === "fail").length,
      },
    };
  } catch (err) {
    return formatHandlerErrorResponse(err, { tool: "pg_security_audit" });
  }
}

/**
 * Comprehensive security posture audit
 */
export function createSecurityAuditTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_security_audit",
    description:
      "Run a comprehensive security audit checking SSL, password encryption, superuser exposure, logging, and HBA rules.",
    group: "security",
    inputSchema: SecurityAuditSchemaBase,
    outputSchema: SecurityAuditOutputSchema,
    annotations: readOnlySensitive("Security Audit"),
    icons: getToolIcons("security", readOnlySensitive("Security Audit")),
    requiredScopes: ["admin"],
    handler: async (params: unknown, _context: RequestContext) =>
      handleSecurityAudit(adapter, params),
  };
}

// =============================================================================
// pg_security_firewall_status
// =============================================================================

/**
 * Get pg_hba.conf rules summary (firewall equivalent)
 */
export function createSecurityFirewallStatusTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_security_firewall_status",
    description:
      "Get PostgreSQL host-based authentication (pg_hba.conf) summary — the PostgreSQL equivalent of a firewall.",
    group: "security",
    inputSchema: FirewallStatusSchemaBase,
    outputSchema: FirewallStatusOutputSchema,
    annotations: readOnlySensitive("HBA/Firewall Status"),
    icons: getToolIcons("security", readOnlySensitive("HBA/Firewall Status")),
    requiredScopes: ["admin"],
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        FirewallStatusSchema.parse(_params);

        try {
          const hbaResult = await adapter.executeQuery(`
            SELECT type, auth_method, count(*) as cnt
            FROM pg_hba_file_rules
            WHERE error IS NULL
            GROUP BY type, auth_method
            ORDER BY type, auth_method
          `);

          const rows = hbaResult.rows ?? [];

          const rulesByType: Record<string, number> = {};
          const authMethods: Record<string, number> = {};
          let totalRules = 0;

          for (const row of rows) {
            const type = asString(row["type"]);
            const method = asString(row["auth_method"]);
            const cnt = Number(row["cnt"] ?? 0);

            rulesByType[type] = (rulesByType[type] ?? 0) + cnt;
            authMethods[method] = (authMethods[method] ?? 0) + cnt;
            totalRules += cnt;
          }

          const hostRules = rulesByType["host"] ?? 0;
          const hostsslRules = rulesByType["hostssl"] ?? 0;
          const hostsslEnforced = hostRules === 0 && hostsslRules > 0;

          return {
            success: true,
            available: true,
            totalRules,
            rulesByType,
            authMethods,
            hostsslEnforced,
          };
        } catch (err: unknown) {
          if (getPgSqlState(err) !== "42501") throw err;
          return formatHandlerErrorResponse(
            new Error(
              "pg_hba_file_rules not accessible. Requires superuser or pg_read_all_settings role.",
            ),
            { tool: "pg_security_firewall_status" },
          );
        }
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_security_firewall_status",
        });
      }
    },
  };
}

// =============================================================================
// pg_security_firewall_rules
// =============================================================================

const VALID_HBA_TYPES: readonly string[] = [
  "local",
  "host",
  "hostssl",
  "hostnossl",
  "hostgssenc",
  "hostnogssenc",
];

async function handleFirewallRules(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { user, type } = FirewallRulesSchema.parse(params);

    if (type && !VALID_HBA_TYPES.includes(type)) {
      return formatHandlerErrorResponse(
        new Error(
          `Invalid type: '${type}' — expected one of: ${VALID_HBA_TYPES.join(", ")}`,
        ),
        { tool: "pg_security_firewall_rules" },
      );
    }

    try {
      let query = `
        SELECT
          line_number,
          type,
          database,
          user_name,
          address,
          netmask,
          auth_method,
          options
        FROM pg_hba_file_rules
        WHERE error IS NULL
      `;

      const conditions: string[] = [];
      const queryParams: string[] = [];

      if (user) {
        queryParams.push(user);
        conditions.push(`$${String(queryParams.length)} = ANY(user_name)`);
      }
      if (type) {
        queryParams.push(type);
        conditions.push(`type = $${String(queryParams.length)}`);
      }

      if (conditions.length > 0) {
        query += " AND " + conditions.join(" AND ");
      }

      query += " ORDER BY line_number";

      const result = await adapter.executeQuery(query, queryParams);

      return {
        success: true,
        rules: sanitizeFirewallRulesRows(result.rows ?? []),
        count: result.rows?.length ?? 0,
      };
    } catch (err: unknown) {
      if (getPgSqlState(err) !== "42501") throw err;
      return formatHandlerErrorResponse(
        new Error(
          "pg_hba_file_rules not accessible. Requires superuser or pg_read_all_settings role.",
        ),
        { tool: "pg_security_firewall_rules" },
      );
    }
  } catch (err) {
    return formatHandlerErrorResponse(err, {
      tool: "pg_security_firewall_rules",
    });
  }
}

const HBA_STR_FIELDS = ["type", "address", "netmask", "auth_method"] as const;
const HBA_ARR_FIELDS = ["database", "user_name", "options"] as const;
function fenceRuleStr(val: unknown, nonce: string): unknown {
  return typeof val === "string" ? fenceUntrustedContent(sanitizeLogText(val), undefined, nonce) : val;
}
function sanitizeFirewallRulesRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const nonce = createResponseFenceNonce();
  return rows.map((row) => {
    const out: Record<string, unknown> = { ...row };
    for (const k of HBA_STR_FIELDS) if (out[k] !== undefined) out[k] = fenceRuleStr(out[k], nonce);
    for (const k of HBA_ARR_FIELDS) if (Array.isArray(out[k])) out[k] = out[k].map((item: unknown) => fenceRuleStr(item, nonce));
    return out;
  });
}

/**
 * List pg_hba.conf rules (detailed)
 */
export function createSecurityFirewallRulesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_security_firewall_rules",
    description:
      "List detailed pg_hba.conf authentication rules with optional filtering by user or rule type.",
    group: "security",
    inputSchema: FirewallRulesSchemaBase,
    outputSchema: FirewallRulesOutputSchema,
    annotations: readOnlySensitive("HBA/Firewall Rules"),
    icons: getToolIcons("security", readOnlySensitive("HBA/Firewall Rules")),
    requiredScopes: ["admin"],
    handler: async (params: unknown, _context: RequestContext) =>
      handleFirewallRules(adapter, params),
  };
}
