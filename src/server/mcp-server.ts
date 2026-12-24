/**
 * postgres-mcp - MCP Server Wrapper
 *
 * Wraps the MCP SDK server with database adapter integration,
 * tool filtering, logging capabilities, and graceful shutdown support.
 */

import type { Server } from "node:http";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import type { DatabaseAdapter } from "../adapters/database-adapter.js";
import type { ToolFilterConfig } from "../types/index.js";
import { parseToolFilter } from "../filtering/tool-filter.js";
import { logger } from "../utils/logger.js";
import { buildServerInstructions } from "../constants/server-instructions.js";
import {
  AuditLogger,
  createAuditInterceptor,
  BackupManager,
} from "../audit/index.js";
import type { AuditConfig } from "../audit/index.js";
import { buildSdkServerOptions } from "./sdk-options.js";
import {
  closeOwnedAuditResources,
  hasSetBackupManager,
  rollbackPartialServerInit,
  runStopStep,
} from "./mcp-server-lifecycle.js";
import { loadBundledSkillCatalog } from "./bundled-skills.js";
import { SubscriptionManager } from "./subscription-manager.js";
import {
  setupSubscriptions,
  startHealthSubscriptionPoller,
} from "./subscriptions.js";
import { preRegisterAdapterCatalog } from "../adapters/mcp-metrics-helpers.js";
import {
  registerAuditResource,
  registerDynamicTableResource,
  registerHelpResources,
} from "./resources.js";
import {
  createSnapshotAdapter,
  registerMetricsResource,
  startBackgroundSystemDb,
} from "./observability.js";
import { metrics, type SystemDb } from "../observability/index.js";
import { startStdioMetricsServer } from "../transports/http/metrics-endpoint.js";

export { createSnapshotAdapter } from "./observability.js";

export interface ServerConfig {
  name: string;
  version: string;
  adapter: DatabaseAdapter;
  toolFilter?: string | undefined;
  auditConfig?: AuditConfig | undefined;
  /** Disable stateful capabilities (`resources/subscribe`) for stateless HTTP */
  stateless?: boolean | undefined;
  /** Enable MCP SDK v2.5.0 OpenTelemetry spans, metrics, and `_meta` trace propagation */
  openTelemetry?: boolean | undefined;
  /** Allowed absolute filesystem roots for host file I/O */
  allowedIoRoots?: readonly string[] | undefined;
  /** Expose Prometheus `/metrics` exporter (true | "prometheus") */
  metricsExport?: boolean | "prometheus" | undefined;
  /** Standalone Prometheus exporter port in stdio mode (default: 9464) */
  metricsPort?: number | undefined;
  /** Standalone Prometheus exporter bind host in stdio mode (default: 127.0.0.1) */
  metricsHost?: string | undefined;
  /** Allowed Host headers for standalone stdio `/metrics` listener */
  allowedHosts?: string[] | undefined;
  /** Optional bearer token protecting standalone `/metrics` */
  authToken?: string | undefined;
  /** Bind global MCP protocol logger (`true` for stdio, `false` for multi-client HTTP sessions) */
  bindGlobalLogger?: boolean | undefined;
  /** Shared audit logger for per-session HTTP McpServer instances */
  sharedAuditLogger?: AuditLogger | null | undefined;
  /** Shared backup manager for per-session HTTP McpServer instances */
  sharedBackupManager?: BackupManager | null | undefined;
  /** Preloaded SEP-2640 skill catalog shared across HTTP sessions */
  sharedSkillCatalog?: SkillCatalog | null | undefined;
  /** Shared subscription manager across stateful HTTP sessions */
  sharedSubscriptionManager?: SubscriptionManager | undefined;
  /** Pre-parsed tool filter (avoids redundant parsing on per-session/per-request HTTP instances) */
  precomputedFilter?: ToolFilterConfig | undefined;
  /** Pre-built server instructions (avoids redundant markdown assembly on HTTP instances) */
  precomputedInstructions?: string | undefined;
}

/**
 * PostgreSQL MCP Server
 */
export class PostgresMcpServer {
  private mcpServer: McpServer;
  private adapter: DatabaseAdapter;
  private filterConfig: ToolFilterConfig;
  private transport: StdioServerTransport | null = null;
  private auditLogger: AuditLogger | null = null;
  private backupManager: BackupManager | null = null;
  private systemDb: SystemDb | null = null;
  private systemDbInitPromise: Promise<void> | null = null;
  private metricsHttpServer: Server | null = null;
  private readonly metricsExportEnabled: boolean;
  private readonly metricsPort: number | undefined;
  private readonly metricsHost: string | undefined;
  private readonly metricsAllowedHosts: string[] | undefined;
  private readonly metricsAuthToken: string | undefined;
  private skillCatalog: SkillCatalog | null = null;
  private skillsAttached = false;
  private ownsAuditLifecycle = false;
  private ownsSubscriptionLifecycle = false;
  private stopHealthPoller: (() => void) | null = null;
  private readonly quietRegistration: boolean;
  private stopped = false;
  public readonly subscriptionManager: SubscriptionManager;

  constructor(config: ServerConfig) {
    this.adapter = config.adapter;
    this.quietRegistration = config.bindGlobalLogger === false;
    this.metricsExportEnabled =
      config.metricsExport === true || config.metricsExport === "prometheus";
    this.metricsPort = config.metricsPort;
    this.metricsHost = config.metricsHost;
    this.metricsAllowedHosts = config.allowedHosts;
    this.metricsAuthToken = config.authToken;
    if (config.precomputedFilter !== undefined) {
      this.filterConfig = config.precomputedFilter;
    } else {
      this.filterConfig = parseToolFilter(config.toolFilter);
      this.adapter.setToolFilterPolicy(
        this.filterConfig.enabledTools,
        this.filterConfig.forceReadonlyCodeMode === true,
      );
    }
    if (config.allowedIoRoots !== undefined) {
      this.adapter.setAllowedIoRoots(config.allowedIoRoots);
    }

    const instructions =
      config.precomputedInstructions ??
      buildServerInstructions(this.filterConfig.enabledTools);
    const stateless = config.stateless === true;

    this.mcpServer = new McpServer(
      {
        name: config.name,
        version: config.version,
      },
      buildSdkServerOptions({
        instructions,
        stateless,
        openTelemetry: config.openTelemetry,
      }),
    );

    if (config.sharedSkillCatalog !== undefined) {
      this.skillCatalog = config.sharedSkillCatalog;
    }

    this.subscriptionManager = this.initSubscriptionSubsystem(
      config.sharedSubscriptionManager,
      stateless,
    );

    if (config.bindGlobalLogger !== false) {
      logger.setMcpServer(this.mcpServer);
      logger.setLoggerName(config.name);
      logger.info("MCP Server initialized", {
        name: config.name,
        version: config.version,
        toolFilter: config.toolFilter ?? "none",
        openTelemetry: config.openTelemetry === true,
        capabilities: stateless ? ["logging"] : ["logging", "resources.subscribe"],
      });
    }

    try {
      this.initAuditSubsystem(config);
      if (config.precomputedFilter === undefined) {
        preRegisterAdapterCatalog(this.adapter);
      }
    } catch (err: unknown) {
      this.rollbackPartialInit();
      throw err;
    }
  }

  private rollbackPartialInit(): void {
    rollbackPartialServerInit({
      adapter: this.adapter,
      subscriptionManager: this.subscriptionManager,
      ownsSubscriptionLifecycle: this.ownsSubscriptionLifecycle,
      ownsAuditLifecycle: this.ownsAuditLifecycle,
      stopHealthPoller: this.stopHealthPoller,
      auditLogger: this.auditLogger,
      backupManager: this.backupManager,
      systemDb: this.systemDb,
      systemDbInitPromise: this.systemDbInitPromise,
    });
    this.stopHealthPoller = null;
    if (this.ownsAuditLifecycle) {
      this.auditLogger = null;
      this.systemDb = null;
      this.systemDbInitPromise = null;
    }
  }

  private initSubscriptionSubsystem(
    shared: SubscriptionManager | undefined,
    stateless: boolean,
  ): SubscriptionManager {
    let mgr: SubscriptionManager;
    if (shared !== undefined) {
      mgr = shared;
      this.ownsSubscriptionLifecycle = false;
    } else {
      mgr = new SubscriptionManager(this.mcpServer);
      this.ownsSubscriptionLifecycle = true;
    }
    try {
      if (shared === undefined && !stateless) {
        this.adapter.setSchemaChangeListener((event) => {
          void mgr.notifySchemaSubscribers(event);
        });
        this.stopHealthPoller = startHealthSubscriptionPoller(this.adapter, mgr);
      }
      if (!stateless) {
        setupSubscriptions(this.mcpServer, mgr, () => this.adapter.getConnectedDatabaseName(), {
          requireSessionId: shared !== undefined,
        });
      }
    } catch (err: unknown) {
      if (this.stopHealthPoller !== null) {
        this.stopHealthPoller();
        this.stopHealthPoller = null;
      }
      if (this.ownsSubscriptionLifecycle) {
        this.adapter.setSchemaChangeListener(null);
        mgr.dispose();
      }
      throw err;
    }
    return mgr;
  }

  private initAuditSubsystem(config: ServerConfig): void {
    if (config.sharedAuditLogger !== undefined) {
      this.auditLogger = config.sharedAuditLogger;
      this.backupManager = config.sharedBackupManager ?? null;
      this.ownsAuditLifecycle = false;
      return;
    }
    if (!config.auditConfig?.enabled) return;

    this.ownsAuditLifecycle = true;
    this.auditLogger = new AuditLogger(
      config.auditConfig,
      config.allowedIoRoots,
    );
    this.adapter.setAuditLogger(this.auditLogger);

    if (
      config.auditConfig.backup?.enabled &&
      config.auditConfig.logPath.toLowerCase() !== "stderr"
    ) {
      this.backupManager = new BackupManager(
        config.auditConfig.backup,
        config.auditConfig.logPath,
        config.allowedIoRoots,
      );
      if (hasSetBackupManager(this.adapter)) {
        this.adapter.setBackupManager(this.backupManager);
      }
    }

    const interceptor = createAuditInterceptor(
      this.auditLogger,
      this.backupManager ?? undefined,
      createSnapshotAdapter(this.adapter),
    );
    this.adapter.setAuditInterceptor(interceptor);
    const sidecar = startBackgroundSystemDb(
      config.auditConfig,
      this.auditLogger,
      config.allowedIoRoots,
    );
    if (sidecar) {
      this.systemDb = sidecar.systemDb;
      this.systemDbInitPromise = sidecar.initPromise;
    }
    logger.info("Audit logging enabled", {
      path: config.auditConfig.logPath,
      redact: config.auditConfig.redact,
      backup: config.auditConfig.backup?.enabled ?? false,
      backupData: config.auditConfig.backup?.includeData ?? false,
    });
  }

  private attachSkillsIfReady(): void {
    if (!this.skillsAttached && this.skillCatalog !== null) {
      this.skillCatalog.attach(this.mcpServer);
      this.skillsAttached = true;
    }
  }

  /**
   * Register all tools, resources, prompts, and bundled SEP-2640 skills
   */
  public registerComponents(): void {
    this.adapter.registerTools(this.mcpServer, this.filterConfig.enabledTools);
    this.adapter.registerResources(this.mcpServer);

    registerHelpResources(
      this.mcpServer,
      this.adapter,
      this.filterConfig.enabledTools,
      this.quietRegistration,
    );
    registerDynamicTableResource(
      this.mcpServer,
      this.adapter,
      this.quietRegistration,
    );
    registerAuditResource(
      this.mcpServer,
      this.adapter,
      this.auditLogger,
      this.backupManager,
    );
    registerMetricsResource(
      this.mcpServer,
      this.adapter,
      this.quietRegistration,
    );

    this.adapter.registerPrompts(this.mcpServer);
    this.attachSkillsIfReady();

    if (!this.quietRegistration) {
      logger.info("Components registered", {
        tools: this.filterConfig.enabledTools.size,
        resources: this.adapter.getResourceDefinitions().length,
        prompts: this.adapter.getPromptDefinitions().length,
        skills: this.skillCatalog !== null,
      });
    }
  }

  /**
   * Start the server with stdio transport
   */
  async start(): Promise<void> {
    try {
      this.skillCatalog ??= (await loadBundledSkillCatalog()) ?? null;
      if (this.stopped) return;
      this.registerComponents();

      this.transport = new StdioServerTransport();
      await this.mcpServer.connect(this.transport);
      if (this.stopped) return;

      if (this.metricsExportEnabled) {
        this.metricsHttpServer = startStdioMetricsServer({
          ...(this.metricsPort !== undefined ? { port: this.metricsPort } : {}),
          ...(this.metricsHost !== undefined ? { host: this.metricsHost } : {}),
          ...(this.metricsAllowedHosts !== undefined
            ? { allowedHosts: this.metricsAllowedHosts }
            : {}),
          ...(this.metricsAuthToken !== undefined
            ? { authToken: this.metricsAuthToken }
            : {}),
        });
      }

      logger.info("MCP Server started with stdio transport");
    } catch (error: unknown) {
      await this.stop();
      throw error;
    }
  }

  /**
   * Gracefully stop the server
   */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (!this.quietRegistration) {
      logger.info("Stopping MCP Server...");
    }

    try {
      if (this.stopHealthPoller !== null) {
        const stopPoller = this.stopHealthPoller;
        this.stopHealthPoller = null;
        await runStopStep("stopping health poller", () => {
          stopPoller();
        });
      }
      await runStopStep("unregistering server from subscription manager", () => {
        this.subscriptionManager.unregisterServer(this.mcpServer);
      });
      if (this.ownsSubscriptionLifecycle) {
        await runStopStep("clearing schema change listener", () => {
          this.adapter.setSchemaChangeListener(null);
        });
        await runStopStep("disposing subscription lifecycle", () => {
          this.subscriptionManager.dispose();
        });
      }
      if (this.metricsHttpServer !== null) {
        const srv = this.metricsHttpServer;
        this.metricsHttpServer = null;
        await runStopStep("closing stdio metrics server", async () => {
          await new Promise<void>((resolve) => {
            srv.close(() => {
              resolve();
            });
            srv.closeIdleConnections?.();
          });
        });
      }
      if (this.ownsAuditLifecycle) {
        await runStopStep("detaching audit hooks from adapter", () => {
          this.adapter.setAuditLogger(null);
          this.adapter.setAuditInterceptor(null);
          if (hasSetBackupManager(this.adapter)) {
            this.adapter.setBackupManager(null);
          }
        });
        await runStopStep("closing owned audit resources", async () => {
          await this.closeOwnedAuditLifecycle();
        });
      }
      await runStopStep("closing MCP server", async () => {
        await this.mcpServer.close();
      });
      if (!this.quietRegistration) {
        logger.info("MCP Server stopped");
      }
    } finally {
      if (this.ownsAuditLifecycle) {
        try {
          metrics.close();
        } catch {
          // Best-effort metrics teardown
        }
        if (this.systemDb !== null) {
          try {
            this.systemDb.close();
          } catch {
            // Best-effort SQLite close
          }
          this.systemDb = null;
        }
      }
    }
  }

  private async closeOwnedAuditLifecycle(): Promise<void> {
    await closeOwnedAuditResources({
      backupManager: this.backupManager,
      systemDbInitPromise: this.systemDbInitPromise,
      auditLogger: this.auditLogger,
    });
    this.systemDbInitPromise = null;
  }

  /**
   * Get the underlying MCP server instance
   */
  getMcpServer(): McpServer {
    return this.mcpServer;
  }

  /**
   * Get the database adapter
   */
  getAdapter(): DatabaseAdapter {
    return this.adapter;
  }

  /**
   * Get filter configuration
   */
  getFilterConfig(): ToolFilterConfig {
    return this.filterConfig;
  }

  /**
   * Get loaded SEP-2640 skill catalog (if available)
   */
  getSkillCatalog(): SkillCatalog | null {
    return this.skillCatalog;
  }
}
