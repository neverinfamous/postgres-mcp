/**
 * PostgreSQL Security - Encryption and SSL Tools
 *
 * Tools for SSL/TLS monitoring, encryption status, and password validation.
 * 3 tools total.
 */

import {
  formatHandlerErrorResponse,
  getPgSqlState,
} from "../core/error-helpers.js";
import { logger } from "../../../../utils/logger.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, readOnlySensitive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSettingValue,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { asNullableString, asString } from "../../../../utils/type-guards.js";
import {
  SSLStatusSchemaBase,
  SSLStatusSchema,
  EncryptionStatusSchemaBase,
  EncryptionStatusSchema,
  PasswordValidateSchemaBase,
  PasswordValidateSchema,
  SSLStatusOutputSchema,
  EncryptionStatusOutputSchema,
  PasswordValidateOutputSchema,
} from "../../schemas/index.js";

// =============================================================================
// pg_security_ssl_status
// =============================================================================

function fenceSslConnections(
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  const nonce = createResponseFenceNonce();
  return rows.map((r) => {
    const clientDn = asNullableString(r["client_dn"]);
    return {
      ...r,
      ...(clientDn !== null
        ? {
            client_dn: fenceUntrustedContent(
              sanitizeLogText(clientDn),
              512,
              nonce,
            ),
          }
        : {}),
    };
  });
}

async function handleSslStatus(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    SSLStatusSchema.parse(params);

    try {
      const [sslResult, configResult] = await Promise.all([
        adapter.executeQuery(`
          SELECT
            s.pid,
            s.ssl,
            s.version,
            s.cipher,
            s.client_dn
          FROM pg_stat_ssl s
          JOIN pg_stat_activity a ON s.pid = a.pid
          WHERE a.state IS NOT NULL
          ORDER BY s.ssl DESC, s.pid
          LIMIT 50
        `),
        adapter.executeQuery(`
          SELECT name, setting
          FROM pg_settings
          WHERE name IN (
            'ssl', 'ssl_ca_file', 'ssl_cert_file', 'ssl_key_file',
            'ssl_crl_file', 'ssl_ciphers', 'ssl_min_protocol_version',
            'ssl_max_protocol_version'
          )
          ORDER BY name
        `),
      ]);

      const connections = fenceSslConnections(sslResult.rows ?? []);
      const sslCount = connections.filter(
        (r: Record<string, unknown>) => r["ssl"] === true,
      ).length;

      const configuration: Record<string, unknown> = Object.fromEntries(
        (configResult.rows ?? []).map((r: Record<string, unknown>) => {
          const name = asString(r["name"]);
          return [name, redactPgSettingValue(name, asString(r["setting"]))];
        }),
      );
      const sslEnabled = configuration["ssl"] === "on";

      return {
        success: true,
        sslEnabled,
        sslConnections: connections,
        configuration,
        totalConnections: connections.length,
        sslConnectionCount: sslCount,
      };
    } catch (innerErr: unknown) {
      if (getPgSqlState(innerErr) !== "42501") {
        throw innerErr;
      }
      const sslSettingResult = await adapter.executeQuery(
        `SELECT current_setting('ssl', true) as ssl_enabled`,
      );
      const sslEnabled = sslSettingResult.rows?.[0]?.["ssl_enabled"] === "on";
      return {
        success: true,
        sslEnabled,
        sslConnections: [],
        configuration: {},
        totalConnections: 0,
        sslConnectionCount: 0,
        message:
          "pg_stat_ssl not accessible. SSL is " +
          (sslEnabled ? "enabled" : "disabled") +
          " at the server level.",
      };
    }
  } catch (err) {
    return formatHandlerErrorResponse(err, { tool: "pg_security_ssl_status" });
  }
}

/**
 * Get SSL/TLS connection status
 */
export function createSecuritySSLStatusTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_security_ssl_status",
    description:
      "Get SSL/TLS connection and certificate status for active connections.",
    group: "security",
    inputSchema: SSLStatusSchemaBase,
    outputSchema: SSLStatusOutputSchema,
    annotations: readOnlySensitive("SSL Status"),
    icons: getToolIcons("security", readOnlySensitive("SSL Status")),
    requiredScopes: ["admin"],
    handler: async (params: unknown, _context: RequestContext) =>
      handleSslStatus(adapter, params),
  };
}

// =============================================================================
// pg_security_encryption_status
// =============================================================================

async function handleEncryptionStatus(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    EncryptionStatusSchema.parse(params);

    const [settingsResult, pgcryptoResult] = await Promise.all([
      adapter.executeQuery(`
        SELECT name, setting
        FROM pg_settings
        WHERE name IN (
          'ssl', 'password_encryption',
          'ssl_ca_file', 'ssl_cert_file', 'ssl_key_file', 'ssl_crl_file',
          'ssl_ciphers', 'ssl_min_protocol_version', 'ssl_max_protocol_version'
        )
        ORDER BY name
      `),
      adapter
        .executeQuery(`SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto'`)
        .catch((err: unknown) => {
          if (getPgSqlState(err) !== "42501") {
            logger.warn("pg_security_encryption_status failed to probe pgcrypto extension", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return null;
        }),
    ]);

    const settings: Record<string, unknown> = Object.fromEntries(
      (settingsResult.rows ?? []).map((r: Record<string, unknown>) => {
        const name = asString(r["name"]);
        return [name, redactPgSettingValue(name, asString(r["setting"]))];
      }),
    );

    const sslEnabled = settings["ssl"] === "on";
    const passwordEncryption = asString(
      settings["password_encryption"],
      "unknown",
    );
    const certificates = {
      ssl_ca_file: asString(settings["ssl_ca_file"]),
      ssl_cert_file: asString(settings["ssl_cert_file"]),
      ssl_key_file: asString(settings["ssl_key_file"]),
      ssl_crl_file: asString(settings["ssl_crl_file"]),
    };

    const pgcryptoAvailable = (pgcryptoResult?.rows?.length ?? 0) > 0;

    return {
      success: true,
      sslEnabled,
      passwordEncryption,
      pgcryptoAvailable,
      encryptionSettings: {
        ssl: settings["ssl"],
        password_encryption: passwordEncryption,
        ssl_ciphers: settings["ssl_ciphers"],
        ssl_min_protocol_version: settings["ssl_min_protocol_version"],
        ssl_max_protocol_version: settings["ssl_max_protocol_version"],
      },
      certificates,
    };
  } catch (err) {
    return formatHandlerErrorResponse(err, {
      tool: "pg_security_encryption_status",
    });
  }
}

/**
 * Check encryption and certificate configuration
 */
export function createSecurityEncryptionStatusTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_security_encryption_status",
    description:
      "Get encryption status including SSL configuration, password encryption method, and pgcrypto availability.",
    group: "security",
    inputSchema: EncryptionStatusSchemaBase,
    outputSchema: EncryptionStatusOutputSchema,
    annotations: readOnlySensitive("Encryption Status"),
    icons: getToolIcons("security", readOnlySensitive("Encryption Status")),
    requiredScopes: ["admin"],
    handler: async (params: unknown, _context: RequestContext) =>
      handleEncryptionStatus(adapter, params),
  };
}

// =============================================================================
// pg_security_password_validate
// =============================================================================

/**
 * Common password patterns to check against
 */
const COMMON_PASSWORDS = new Set([
  "password",
  "123456",
  "12345678",
  "qwerty",
  "abc123",
  "monkey",
  "master",
  "dragon",
  "111111",
  "baseball",
  "iloveyou",
  "trustno1",
  "sunshine",
  "letmein",
  "welcome",
  "admin",
  "login",
  "princess",
  "football",
  "shadow",
]);

function handlePasswordValidate(params: unknown): Promise<unknown> {
  try {
    const { password } = PasswordValidateSchema.parse(params);

    if (password.length === 0) {
      return Promise.resolve({
        success: false,
        error: "Validation error: Password cannot be empty",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      });
    }

    const policy = {
      minLength: 8,
      requireUppercase: true,
      requireLowercase: true,
      requireDigit: true,
      requireSpecial: true,
    };

    const checks: Record<string, boolean> = {
      minLength: password.length >= policy.minLength,
      hasUppercase: /[A-Z]/.test(password),
      hasLowercase: /[a-z]/.test(password),
      hasDigit: /\d/.test(password),
      hasSpecial: /[^A-Za-z0-9]/.test(password),
      notCommon: !COMMON_PASSWORDS.has(password.toLowerCase()),
      noRepeatingChars: !/(.)\1{2,}/.test(password),
      noSequentialChars: !hasSequentialChars(password),
    };

    let strength = Math.min(30, password.length * 3);
    if (checks["hasUppercase"]) strength += 10;
    if (checks["hasLowercase"]) strength += 10;
    if (checks["hasDigit"]) strength += 10;
    if (checks["hasSpecial"]) strength += 10;
    if (!checks["notCommon"]) strength -= 30;
    if (!checks["noRepeatingChars"]) strength -= 10;
    if (!checks["noSequentialChars"]) strength -= 10;
    if (password.length > 12) strength += 10;
    if (password.length > 16) strength += 10;
    strength = Math.max(0, Math.min(100, strength));

    let interpretation: string;
    if (strength >= 80) interpretation = "Very Strong";
    else if (strength >= 60) interpretation = "Strong";
    else if (strength >= 40) interpretation = "Medium";
    else if (strength >= 20) interpretation = "Weak";
    else interpretation = "Very Weak";

    return Promise.resolve({
      success: true,
      strength,
      interpretation,
      meetsPolicy:
        Boolean(checks["minLength"]) &&
        Boolean(checks["hasUppercase"]) &&
        Boolean(checks["hasLowercase"]) &&
        Boolean(checks["hasDigit"]) &&
        Boolean(checks["hasSpecial"]) &&
        Boolean(checks["notCommon"]),
      policy,
      checks,
    });
  } catch (error) {
    return Promise.resolve(
      formatHandlerErrorResponse(error, {
        tool: "pg_security_password_validate",
      }),
    );
  }
}

/**
 * Validate password strength (pure JS, no database)
 */
export function createSecurityPasswordValidateTool(
  _adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_security_password_validate",
    description:
      "Validate password strength against built-in policy. Uses local analysis (no database query).",
    group: "security",
    inputSchema: PasswordValidateSchemaBase,
    outputSchema: PasswordValidateOutputSchema,
    annotations: readOnly("Password Validate"),
    icons: getToolIcons("security", readOnly("Password Validate")),
    handler: (params: unknown, _context: RequestContext): Promise<unknown> =>
      handlePasswordValidate(params),
  };
}

/**
 * Check for sequential character patterns (e.g., "abc", "123")
 */
function hasSequentialChars(password: string): boolean {
  const lower = password.toLowerCase();
  for (let i = 0; i < lower.length - 2; i++) {
    const c1 = lower.charCodeAt(i);
    const c2 = lower.charCodeAt(i + 1);
    const c3 = lower.charCodeAt(i + 2);
    if (c2 === c1 + 1 && c3 === c2 + 1) return true;
    if (c2 === c1 - 1 && c3 === c2 - 1) return true;
  }
  return false;
}
