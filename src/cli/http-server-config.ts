/**
 * postgres-mcp - HTTP Server Config, OAuth & Shared Audit Builders
 *
 * Dynamically reached only via `server.ts` / `startup-helpers.ts` -> `http-server-helpers.ts` so
 * `jose` / `../auth/index.js` remain unloaded on non-HTTP or `--help` paths.
 */

import { isAbsolute } from "node:path";
import type { PostgresAdapter } from "../adapters/postgresql/index.js";
import {
  ALL_SCOPES,
  OAuthResourceServer,
  TokenValidator,
} from "../auth/index.js";
import {
  AuditLogger,
  BackupManager,
  createAuditInterceptor,
  type AuditConfig,
} from "../audit/index.js";
import type { SystemDb } from "../observability/index.js";
import {
  createSnapshotAdapter,
  startBackgroundSystemDb,
} from "../server/observability.js";
import type { HttpTransportConfig } from "../transports/http/index.js";
import {
  ConfigurationError,
  ValidationError,
  type OAuthConfig,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { getUnsafeWin32PathReason } from "../utils/validate-path.js";
import {
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
  resolveTrustProxyHopsOption,
} from "./config.js";
import { getInvalidRawCliPathReason } from "./option-parsers.js";
import type { ServerCliOptions } from "./server.js";
import { resolveAllowedHostsOption } from "./startup-helpers.js";

export interface HttpBindAndIoConfig {
  port: number;
  host: string;
  validIoRoots: string[];
}

/** [BOUNDARY]: Validates `PORT` bounds, blank `--server-host`/`--auth-token`, and mandatory absolute `ALLOWED_IO_ROOTS`. */
export function resolveHttpBindAndIoConfig(
  options: ServerCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): HttpBindAndIoConfig {
  const envPort = nonEmptyEnv(env["PORT"]);
  const port =
    options.port ??
    (envPort !== undefined
      ? parseStrictCliInt(envPort, "PORT", { min: 1, max: 65535 })
      : 3000);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new ValidationError(
      `HTTP port out of valid range (1-65535): ${String(port)}`,
    );
  }
  const host =
    rejectBlankCliOption(options.serverHost, "--server-host") ??
    nonEmptyEnv(env["MCP_HOST"]) ??
    nonEmptyEnv(env["HOST"]) ??
    "127.0.0.1";

  rejectBlankCliOption(options.authToken, "--auth-token");

  const validIoRoots = (options.allowedIoRoots ?? []).map((root) => {
    const invalidReason = getInvalidRawCliPathReason(root);
    if (invalidReason !== undefined) {
      throw new ConfigurationError(
        `CRITICAL SECURITY ERROR: ALLOWED_IO_ROOTS (--allowed-io-roots) entry ${invalidReason}.`,
      );
    }
    const trimmed = root.trim();
    if (trimmed === "" || !isAbsolute(trimmed)) {
      throw new ConfigurationError(
        "CRITICAL SECURITY ERROR: Every ALLOWED_IO_ROOTS (--allowed-io-roots) entry must be a non-empty absolute directory path.",
      );
    }
    const unsafeWin32 = getUnsafeWin32PathReason(trimmed);
    if (unsafeWin32 !== undefined) {
      throw new ConfigurationError(
        `CRITICAL SECURITY ERROR: ALLOWED_IO_ROOTS (--allowed-io-roots) entry ${unsafeWin32}.`,
      );
    }
    return trimmed;
  });
  if (validIoRoots.length === 0) {
    throw new ConfigurationError(
      "CRITICAL SECURITY ERROR: HTTP transport requires ALLOWED_IO_ROOTS (--allowed-io-roots) to be configured with at least one absolute directory path.",
    );
  }
  return { port, host, validIoRoots };
}

/** [BOUNDARY]: Fail-closed OAuth 2.1 resource/token validator builder requiring issuer, audience, and jwksUri. */
export function initHttpOAuth(
  oauthConfig: OAuthConfig | undefined,
  host: string,
  port: number,
): {
  resourceServer?: OAuthResourceServer | undefined;
  tokenValidator?: TokenValidator | undefined;
} {
  if (!oauthConfig?.enabled) {
    return {};
  }
  if (!oauthConfig.issuer || !oauthConfig.jwksUri || !oauthConfig.audience) {
    throw new ValidationError(
      "OAuth 2.1 is enabled, but issuer, audience, or jwksUri is missing. Refusing to start unauthenticated HTTP server.",
    );
  }
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const resourceIdentifier =
    oauthConfig.resourceUri ?? `http://${urlHost}:${String(port)}`;
  return {
    resourceServer: new OAuthResourceServer({
      resource: resourceIdentifier,
      authorizationServers: [oauthConfig.issuer],
      scopesSupported: [...ALL_SCOPES],
    }),
    tokenValidator: new TokenValidator({
      jwksUri: oauthConfig.jwksUri,
      issuer: oauthConfig.issuer,
      audience: oauthConfig.audience,
      clockTolerance: oauthConfig.clockTolerance,
    }),
  };
}

/** [SIDE-EFFECT]: Mutates `adapter` I/O roots and opens shared `AuditLogger`/`BackupManager`/`SystemDb` with rollback on error. */
export async function initSharedHttpAudit(
  adapter: PostgresAdapter,
  allowedIoRoots: readonly string[],
  auditConfig?: AuditConfig,
): Promise<{
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  systemDb: SystemDb | null;
  systemDbInitPromise: Promise<void> | null;
}> {
  adapter.setAllowedIoRoots(allowedIoRoots);
  if (!auditConfig?.enabled) {
    return {
      auditLogger: null,
      backupManager: null,
      systemDb: null,
      systemDbInitPromise: null,
    };
  }
  const auditLogger = new AuditLogger(auditConfig, allowedIoRoots);
  let backupManager: BackupManager | null = null;
  try {
    if (
      auditConfig.backup?.enabled &&
      auditConfig.logPath.toLowerCase() !== "stderr"
    ) {
      backupManager = new BackupManager(
        auditConfig.backup,
        auditConfig.logPath,
        allowedIoRoots,
      );
      adapter.setBackupManager(backupManager);
    }
    const interceptor = createAuditInterceptor(
      auditLogger,
      backupManager ?? undefined,
      createSnapshotAdapter(adapter),
    );
    adapter.setAuditInterceptor(interceptor);
    adapter.setAuditLogger(auditLogger);
    const sidecar = startBackgroundSystemDb(
      auditConfig,
      auditLogger,
      allowedIoRoots,
    );
    return {
      auditLogger,
      backupManager,
      systemDb: sidecar?.systemDb ?? null,
      systemDbInitPromise: sidecar?.initPromise ?? null,
    };
  } catch (err: unknown) {
    adapter.setAuditLogger(null);
    adapter.setAuditInterceptor(null);
    adapter.setBackupManager(null);
    try {
      await auditLogger.close();
    } catch (closeErr: unknown) {
      const msg =
        closeErr instanceof Error ? closeErr.message : String(closeErr);
      logger.error("Failed to close audit logger after init error", {
        error: sanitizeLogText(msg),
      });
    }
    throw err;
  }
}

/** [BOUNDARY]: Validates blank HTTP flags and defaults `trustProxy` and `allowUnauthenticatedNetwork` to `false`. */
export function buildHttpTransportConfig(
  port: number,
  host: string,
  oauthConfig: OAuthConfig | undefined,
  options: ServerCliOptions,
  resourceServer: ReturnType<typeof initHttpOAuth>["resourceServer"],
  tokenValidator: ReturnType<typeof initHttpOAuth>["tokenValidator"],
  env: NodeJS.ProcessEnv = process.env,
): HttpTransportConfig {
  const resolvedToken =
    rejectBlankCliOption(options.authToken, "--auth-token") ??
    nonEmptyEnv(env["MCP_AUTH_TOKEN"]);
  const allowedHosts = resolveAllowedHostsOption(options.allowedHosts, env);
  const enableHsts =
    options.enableHsts ??
    parseStrictEnvBoolean(env["MCP_ENABLE_HSTS"], "MCP_ENABLE_HSTS");
  const allowUnauthenticatedNetwork =
    options.allowUnauthenticatedNetwork ??
    parseStrictEnvBoolean(
      env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"],
      "MCP_ALLOW_UNAUTHENTICATED_NETWORK",
    ) ??
    false;
  const trustProxyHops = resolveTrustProxyHopsOption(
    options.trustProxyHops,
    env,
  );
  const transportConfig: HttpTransportConfig = {
    port,
    host,
    ...(resolvedToken !== undefined ? { authToken: resolvedToken } : {}),
    stateless: options.stateless ?? false,
    ...(enableHsts !== undefined ? { enableHSTS: enableHsts } : {}),
    publicPaths: oauthConfig?.publicPaths ?? ["/", "/health", "/.well-known/*"],
    trustProxy:
      options.trustProxy ??
      (parseStrictEnvBoolean(env["TRUST_PROXY"], "TRUST_PROXY") ?? false),
    ...(trustProxyHops !== undefined ? { trustProxyHops } : {}),
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
    allowUnauthenticatedNetwork,
    ...(options.metricsExport === true ||
    options.metricsExport === "prometheus"
      ? { enableMetrics: true }
      : {}),
  };
  if (resourceServer) transportConfig.resourceServer = resourceServer;
  if (tokenValidator) transportConfig.tokenValidator = tokenValidator;
  return transportConfig;
}
