/**
 * postgres-mcp - CLI Server Starters
 *
 * Functions to start the MCP server with stdio or HTTP transport.
 * HTTP transport instantiates an isolated `PostgresMcpServer` per session/request
 * over a shared `PostgresAdapter` and fail-closes OAuth 2.1 initialization.
 */

import type { PostgresAdapter } from "../adapters/postgresql/index.js";
import { PostgresMcpServer } from "../server/mcp-server.js";
import { parseToolFilter } from "../filtering/tool-filter.js";
import { buildServerInstructions } from "../constants/server-instructions.js";
import type { ToolFilterConfig } from "../types/index.js";
import { loadBundledSkillCatalog } from "../server/bundled-skills.js";
import { SubscriptionManager } from "../server/subscription-manager.js";
import { startHealthSubscriptionPoller } from "../server/subscriptions.js";
import {
  createSnapshotAdapter,
  startBackgroundSystemDb,
} from "../server/observability.js";
import { preRegisterAdapterCatalog } from "../adapters/mcp-metrics-helpers.js";
import { type SystemDb } from "../observability/index.js";
import { logger } from "../utils/logger.js";
import {
  AuditLogger,
  BackupManager,
  createAuditInterceptor,
  type AuditConfig,
} from "../audit/index.js";
import {
  HttpTransport,
  type HttpTransportConfig,
} from "../transports/http/index.js";
import {
  OAuthResourceServer,
  TokenValidator,
  ALL_SCOPES,
} from "../auth/index.js";
import {
  ConfigurationError,
  ValidationError,
  type OAuthConfig,
} from "../types/index.js";
import { isAbsolute } from "node:path";
import { VERSION } from "../utils/version.js";
import { parseStrictCliInt, parseStrictEnvBoolean } from "./config.js";
import {
  registerHttpSignalShutdown,
  registerStdioSignalShutdown,
} from "./shutdown.js";

export interface ServerCliOptions {
  port?: number;
  serverHost?: string;
  authToken?: string;
  stateless?: boolean;
  enableHsts?: boolean;
  trustProxy?: boolean;
  allowedHosts?: string;
  allowedIoRoots?: readonly string[];
  allowUnauthenticatedNetwork?: boolean;
  openTelemetry?: boolean;
  metricsExport?: boolean | "prometheus";
  metricsPort?: number;
}

export async function startStdioServer(
  adapter: PostgresAdapter,
  toolFilter?: string,
  auditConfig?: AuditConfig,
  openTelemetry?: boolean,
  allowedIoRoots?: readonly string[],
  metricsOptions?: {
    metricsExport?: boolean | "prometheus";
    metricsPort?: number;
    metricsHost?: string;
    allowedHosts?: string[];
    authToken?: string;
  },
): Promise<void> {
  if (!allowedIoRoots || allowedIoRoots.length === 0) {
    logger.warn(
      "SECURITY WARNING: ALLOWED_IO_ROOTS is empty. Set ALLOWED_IO_ROOTS or --allowed-io-roots to confine host filesystem paths.",
    );
  }
  const server = new PostgresMcpServer({
    name: "postgres-mcp",
    version: VERSION,
    adapter,
    toolFilter,
    auditConfig,
    openTelemetry,
    ...(allowedIoRoots !== undefined ? { allowedIoRoots } : {}),
    ...(metricsOptions?.metricsExport !== undefined
      ? { metricsExport: metricsOptions.metricsExport }
      : {}),
    ...(metricsOptions?.metricsPort !== undefined
      ? { metricsPort: metricsOptions.metricsPort }
      : {}),
    ...(metricsOptions?.metricsHost !== undefined
      ? { metricsHost: metricsOptions.metricsHost }
      : {}),
    ...(metricsOptions?.allowedHosts !== undefined
      ? { allowedHosts: metricsOptions.allowedHosts }
      : {}),
    ...(metricsOptions?.authToken !== undefined
      ? { authToken: metricsOptions.authToken }
      : {}),
  });

  registerStdioSignalShutdown(server, adapter);

  await server.start();
}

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
  const resourceIdentifier =
    oauthConfig.resourceUri ?? `http://${host}:${String(port)}`;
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

function initSharedHttpAudit(
  adapter: PostgresAdapter,
  allowedIoRoots: readonly string[],
  auditConfig?: AuditConfig,
): {
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  systemDb: SystemDb | null;
  systemDbInitPromise: Promise<void> | null;
} {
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
  if (auditConfig.backup?.enabled && auditConfig.logPath !== "stderr") {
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
}

function parseAllowedHosts(raw: string | undefined): string[] | undefined {
  if (!raw || raw.trim() === "") return undefined;
  const list = raw
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  return list.length > 0 ? list : undefined;
}

function buildHttpTransportConfig(
  port: number,
  host: string,
  oauthConfig: OAuthConfig | undefined,
  options: ServerCliOptions,
  resourceServer: ReturnType<typeof initHttpOAuth>["resourceServer"],
  tokenValidator: ReturnType<typeof initHttpOAuth>["tokenValidator"],
): HttpTransportConfig {
  const resolvedToken = options.authToken ?? process.env["MCP_AUTH_TOKEN"];
  const allowedHosts = parseAllowedHosts(
    options.allowedHosts ??
      process.env["MCP_ALLOWED_HOSTS"] ??
      process.env["ALLOWED_HOSTS"],
  );
  const enableHsts =
    options.enableHsts ??
    parseStrictEnvBoolean(process.env["MCP_ENABLE_HSTS"], "MCP_ENABLE_HSTS");
  const allowUnauthenticatedNetwork =
    options.allowUnauthenticatedNetwork ??
    parseStrictEnvBoolean(
      process.env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"],
      "MCP_ALLOW_UNAUTHENTICATED_NETWORK",
    );
  const transportConfig: HttpTransportConfig = {
    port,
    host,
    ...(resolvedToken !== undefined ? { authToken: resolvedToken } : {}),
    stateless: options.stateless ?? false,
    ...(enableHsts !== undefined ? { enableHSTS: enableHsts } : {}),
    publicPaths: oauthConfig?.publicPaths ?? ["/health", "/.well-known/*"],
    trustProxy:
      options.trustProxy ??
      (parseStrictEnvBoolean(process.env["TRUST_PROXY"], "TRUST_PROXY") ??
        false),
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
    ...(allowUnauthenticatedNetwork !== undefined
      ? { allowUnauthenticatedNetwork }
      : {}),
    ...(options.metricsExport === true ||
    options.metricsExport === "prometheus"
      ? { enableMetrics: true }
      : {}),
  };
  if (resourceServer) transportConfig.resourceServer = resourceServer;
  if (tokenValidator) transportConfig.tokenValidator = tokenValidator;
  return transportConfig;
}

interface HttpSessionFactoryDeps {
  adapter: PostgresAdapter;
  toolFilter: string | undefined;
  precomputedFilter: ToolFilterConfig;
  precomputedInstructions: string;
  stateless: boolean;
  openTelemetry: boolean | undefined;
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  sharedSkillCatalog: Awaited<ReturnType<typeof loadBundledSkillCatalog>> | null;
  sharedSubscriptionManager: SubscriptionManager;
  activeSessionServers: Set<PostgresMcpServer>;
}

function createHttpTransportInstance(
  transportConfig: HttpTransportConfig,
  deps: HttpSessionFactoryDeps,
): HttpTransport {
  const connectedDbName = deps.adapter.getConnectedDatabaseName();
  const effectiveConfig =
    connectedDbName !== undefined
      ? { ...transportConfig, databaseName: connectedDbName }
      : transportConfig;
  return new HttpTransport(effectiveConfig, async (transport) => {
    const sessionMcpServer = new PostgresMcpServer({
      name: "postgres-mcp",
      version: VERSION,
      adapter: deps.adapter,
      toolFilter: deps.toolFilter,
      precomputedFilter: deps.precomputedFilter,
      precomputedInstructions: deps.precomputedInstructions,
      stateless: deps.stateless,
      openTelemetry: deps.openTelemetry,
      bindGlobalLogger: false,
      sharedAuditLogger: deps.auditLogger,
      sharedBackupManager: deps.backupManager,
      sharedSkillCatalog: deps.sharedSkillCatalog ?? null,
      sharedSubscriptionManager: deps.sharedSubscriptionManager,
    });
    sessionMcpServer.registerComponents();
    if (!deps.stateless) {
      deps.activeSessionServers.add(sessionMcpServer);
    }
    const origOnClose = transport.onclose;
    transport.onclose = () => {
      origOnClose?.();
      if (!deps.stateless) {
        deps.activeSessionServers.delete(sessionMcpServer);
      }
      void sessionMcpServer.stop();
    };
    try {
      await sessionMcpServer.getMcpServer().connect(transport);
    } catch (err: unknown) {
      if (!deps.stateless) {
        deps.activeSessionServers.delete(sessionMcpServer);
      }
      await sessionMcpServer.stop();
      throw err;
    }
  });
}

function initHttpSubscriptionLifecycle(
  adapter: PostgresAdapter,
  stateless: boolean,
): {
  sharedSubscriptionManager: SubscriptionManager;
  stopHealthPoller: (() => void) | null;
} {
  const sharedSubscriptionManager = new SubscriptionManager();
  if (stateless) {
    return {
      sharedSubscriptionManager,
      stopHealthPoller: null,
    };
  }
  adapter.setSchemaChangeListener((event) => {
    void sharedSubscriptionManager.notifySchemaSubscribers(event);
  });
  const stopHealthPoller = startHealthSubscriptionPoller(
    adapter,
    sharedSubscriptionManager,
  );
  return { sharedSubscriptionManager, stopHealthPoller };
}

function initHttpFilterAndInstructions(
  adapter: PostgresAdapter,
  toolFilter: string | undefined,
): { precomputedFilter: ToolFilterConfig; precomputedInstructions: string } {
  const precomputedFilter = parseToolFilter(toolFilter);
  adapter.setToolFilterPolicy(
    precomputedFilter.enabledTools,
    precomputedFilter.forceReadonlyCodeMode === true,
  );
  return {
    precomputedFilter,
    precomputedInstructions: buildServerInstructions(
      precomputedFilter.enabledTools,
    ),
  };
}

async function startHttpTransportOrCleanup(deps: {
  httpTransport: HttpTransport;
  activeSessionServers: Set<PostgresMcpServer>;
  adapter: PostgresAdapter;
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  systemDb: SystemDb | null;
  systemDbInitPromise: Promise<void> | null;
  stopHealthPoller: (() => void) | null;
  sharedSubscriptionManager: SubscriptionManager;
}): Promise<void> {
  const unregisterSignals = registerHttpSignalShutdown(deps);
  try {
    await deps.httpTransport.start();
  } catch (err: unknown) {
    unregisterSignals();
    deps.stopHealthPoller?.();
    deps.adapter.setSchemaChangeListener(null);
    deps.sharedSubscriptionManager.dispose();
    await deps.httpTransport.stop().catch(() => undefined);
    if (deps.systemDbInitPromise) {
      await deps.systemDbInitPromise.catch(() => undefined);
    }
    if (deps.systemDb) {
      deps.systemDb.close();
    }
    if (deps.auditLogger) {
      await deps.auditLogger.close().catch(() => undefined);
    }
    throw err;
  }
}

export async function startHttpServer(
  adapter: PostgresAdapter,
  toolFilter: string | undefined,
  oauthConfig: OAuthConfig | undefined,
  options: ServerCliOptions,
  auditConfig?: AuditConfig,
): Promise<void> {
  const envPort = process.env["PORT"];
  const port =
    options.port ??
    (envPort !== undefined && envPort.trim() !== ""
      ? parseStrictCliInt(envPort, "PORT", { min: 1, max: 65535 })
      : 3000);
  if (port < 1 || port > 65535) {
    throw new ValidationError(`HTTP port out of valid range (1-65535): ${String(port)}`);
  }
  const host =
    options.serverHost ??
    process.env["MCP_HOST"] ??
    process.env["HOST"] ??
    "127.0.0.1";

  const validIoRoots = (options.allowedIoRoots ?? []).filter(
    (root) => root.trim() !== "" && isAbsolute(root.trim()),
  );
  if (validIoRoots.length === 0) {
    throw new ConfigurationError(
      "CRITICAL SECURITY ERROR: HTTP transport requires ALLOWED_IO_ROOTS (--allowed-io-roots) to be configured with at least one absolute directory path.",
    );
  }

  const { resourceServer, tokenValidator } = initHttpOAuth(oauthConfig, host, port);
  const { auditLogger, backupManager, systemDb, systemDbInitPromise } =
    initSharedHttpAudit(adapter, validIoRoots, auditConfig);
  const transportConfig = buildHttpTransportConfig(
    port,
    host,
    oauthConfig,
    options,
    resourceServer,
    tokenValidator,
  );

  const stateless = options.stateless === true;
  const { precomputedFilter, precomputedInstructions } =
    initHttpFilterAndInstructions(adapter, toolFilter);
  preRegisterAdapterCatalog(adapter);
  const sharedSkillCatalog = (await loadBundledSkillCatalog()) ?? null;
  const { sharedSubscriptionManager, stopHealthPoller } =
    initHttpSubscriptionLifecycle(adapter, stateless);

  const activeSessionServers = new Set<PostgresMcpServer>();
  const httpTransport = createHttpTransportInstance(transportConfig, {
    adapter,
    toolFilter,
    precomputedFilter,
    precomputedInstructions,
    stateless,
    openTelemetry: options.openTelemetry,
    auditLogger,
    backupManager,
    sharedSkillCatalog,
    sharedSubscriptionManager,
    activeSessionServers,
  });

  await startHttpTransportOrCleanup({
    httpTransport,
    activeSessionServers,
    adapter,
    auditLogger,
    backupManager,
    systemDb,
    systemDbInitPromise,
    stopHealthPoller,
    sharedSubscriptionManager,
  });
  logger.info(`PostgreSQL MCP Server started on http://${host}:${String(port)}`);
  if (oauthConfig?.enabled) {
    logger.info(
      "OAuth 2.1 protected resource metadata available at /.well-known/oauth-protected-resource",
    );
  }
}
