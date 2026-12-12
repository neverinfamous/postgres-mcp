/**
 * postgres-mcp - MCP Server Wrapper
 *
 * Wraps the MCP SDK server with database adapter integration,
 * tool filtering, logging capabilities, and graceful shutdown support.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { DatabaseAdapter } from "../adapters/database-adapter.js";
import type { ToolFilterConfig } from "../types/index.js";
import {
  parseToolFilter,
  getEnabledGroups,
  isToolGroup,
} from "../filtering/tool-filter.js";
import { logger } from "../utils/logger.js";
import {
  generateInstructions,
  HELP_CONTENT,
} from "../constants/server-instructions.js";
import type { InstructionLevel } from "../constants/server-instructions.js";
import {
  AuditLogger,
  createAuditInterceptor,
  BackupManager,
} from "../audit/index.js";
import type { AuditConfig, SnapshotQueryAdapter } from "../audit/index.js";
import { getAuthContext } from "../auth/auth-context.js";
import { authorizeResourceRead } from "../auth/scope-enforcement.js";

export interface ServerConfig {
  name: string;
  version: string;
  adapter: DatabaseAdapter;
  toolFilter?: string | undefined;
  instructionLevel?: InstructionLevel | undefined;
  auditConfig?: AuditConfig | undefined;
  /** Bind global MCP protocol logger (`true` for stdio, `false` for multi-client HTTP sessions) */
  bindGlobalLogger?: boolean | undefined;
  /** Shared audit logger for per-session HTTP McpServer instances */
  sharedAuditLogger?: AuditLogger | null | undefined;
  /** Shared backup manager for per-session HTTP McpServer instances */
  sharedBackupManager?: BackupManager | null | undefined;
}

export function createSnapshotAdapter(
  adapter: DatabaseAdapter,
): SnapshotQueryAdapter {
  return {
    executeQuery: async (sql: string, params?: unknown[]) => {
      const res = await adapter.executeQuery(sql, params);
      return res.rows ? { rows: res.rows } : {};
    },
    describeTable: async (tableName: string, schemaName?: string) => {
      const info = await adapter.describeTable(tableName, schemaName);
      return {
        ...(info.columns
          ? {
              columns: info.columns.map((c) => ({
                name: c.name,
                type: c.type,
                nullable: c.nullable ?? true,
                ...(c.defaultValue !== undefined
                  ? { defaultValue: c.defaultValue }
                  : {}),
              })),
            }
          : {}),
        ...(info.primaryKey !== undefined
          ? { primaryKey: info.primaryKey }
          : {}),
      };
    },
  };
}

function hasSetBackupManager(
  adapter: DatabaseAdapter,
): adapter is DatabaseAdapter & {
  setBackupManager: (m: BackupManager) => void;
} {
  return (
    "setBackupManager" in adapter &&
    typeof adapter.setBackupManager === "function"
  );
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
  private ownsAuditLifecycle = false;

  constructor(config: ServerConfig) {
    this.adapter = config.adapter;
    this.filterConfig = parseToolFilter(config.toolFilter);
    this.adapter.setToolFilterPolicy(
      this.filterConfig.enabledTools,
      this.filterConfig.forceReadonlyCodeMode === true,
    );

    const enabledGroups = getEnabledGroups(this.filterConfig.enabledTools);
    const level = config.instructionLevel ?? "standard";
    const instructions = generateInstructions(
      enabledGroups,
      level,
      this.filterConfig.enabledTools.size,
    );

    this.mcpServer = new McpServer(
      {
        name: config.name,
        version: config.version,
      },
      {
        capabilities: {
          logging: {},
        },
        instructions,
      },
    );

    if (config.bindGlobalLogger !== false) {
      logger.setMcpServer(this.mcpServer);
      logger.setLoggerName(config.name);
      logger.info("MCP Server initialized", {
        name: config.name,
        version: config.version,
        toolFilter: config.toolFilter ?? "none",
        instructionLevel: level,
        capabilities: ["logging"],
      });
    }

    if (config.sharedAuditLogger !== undefined) {
      this.auditLogger = config.sharedAuditLogger;
      this.backupManager = config.sharedBackupManager ?? null;
      this.ownsAuditLifecycle = false;
    } else if (config.auditConfig?.enabled) {
      this.ownsAuditLifecycle = true;
      this.auditLogger = new AuditLogger(config.auditConfig);

      if (
        config.auditConfig.backup?.enabled &&
        config.auditConfig.logPath !== "stderr"
      ) {
        this.backupManager = new BackupManager(
          config.auditConfig.backup,
          config.auditConfig.logPath,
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
      logger.info("Audit logging enabled", {
        path: config.auditConfig.logPath,
        redact: config.auditConfig.redact,
        backup: config.auditConfig.backup?.enabled ?? false,
        backupData: config.auditConfig.backup?.includeData ?? false,
      });
    }
  }

  /**
   * Register all tools, resources, and prompts
   */
  public registerComponents(): void {
    // Register tools (with filtering)
    this.adapter.registerTools(this.mcpServer, this.filterConfig.enabledTools);

    // Register resources
    this.adapter.registerResources(this.mcpServer);

    // Register help resources (filtered by enabled tool groups)
    this.registerHelpResources();

    // Register audit resource
    this.registerAuditResource();

    // Register prompts
    this.adapter.registerPrompts(this.mcpServer);

    const toolCount = this.filterConfig.enabledTools.size;
    const resourceCount = this.adapter.getResourceDefinitions().length;
    const promptCount = this.adapter.getPromptDefinitions().length;

    logger.info("Components registered", {
      tools: toolCount,
      resources: resourceCount,
      prompts: promptCount,
    });
  }

  /**
   * Register postgres://help resources for on-demand reference documentation.
   * Always registers postgres://help (gotchas). Group-specific help is filtered
   * by the tool filter configuration.
   */
  private registerHelpResources(): void {
    // Derive enabled groups using the centralized utility
    const enabledGroups = getEnabledGroups(this.filterConfig.enabledTools);

    const helpContent = HELP_CONTENT;

    // Always register postgres://help (gotchas + response structures + Code Mode API)
    const gotchasContent = helpContent.get("gotchas");
    if (gotchasContent) {
      this.mcpServer.registerResource(
        "postgres_help",
        "postgres://help",
        {
          description:
            "Critical gotchas, response structures, and Code Mode API reference",
          mimeType: "text/markdown",
        },
        () => {
          const authCtx = getAuthContext();
          if (authCtx?.authenticated) {
            authorizeResourceRead(
              authCtx,
              "postgres://help",
              this.adapter.getConnectedDatabaseName(),
            );
          }
          return {
            contents: [
              {
                uri: "postgres://help",
                mimeType: "text/markdown",
                text: gotchasContent,
              },
            ],
          };
        },
      );
    }

    const registeredHelp = ["postgres://help"];
    for (const [key, content] of helpContent) {
      if (key === "gotchas") continue;
      if (!isToolGroup(key) || !enabledGroups.has(key)) continue;

      this.mcpServer.registerResource(
        `postgres_help_${key}`,
        `postgres://help/${key}`,
        {
          description: `Tool reference for the ${key} tool group`,
          mimeType: "text/markdown",
        },
        () => {
          const authCtx = getAuthContext();
          if (authCtx?.authenticated) {
            authorizeResourceRead(
              authCtx,
              `postgres://help/${key}`,
              this.adapter.getConnectedDatabaseName(),
            );
          }
          return {
            contents: [
              {
                uri: `postgres://help/${key}`,
                mimeType: "text/markdown",
                text: content,
              },
            ],
          };
        },
      );
      registeredHelp.push(`postgres://help/${key}`);
    }

    logger.info(`Help resources: ${registeredHelp.join(", ")}`);
  }

  /**
   * Start the server with stdio transport
   */
  async start(): Promise<void> {
    // Register all components
    this.registerComponents();

    // Create and connect transport
    this.transport = new StdioServerTransport();

    await this.mcpServer.connect(this.transport);

    logger.info("MCP Server started with stdio transport");
  }

  /**
   * Gracefully stop the server
   */
  async stop(): Promise<void> {
    logger.info("Stopping MCP Server...");

    try {
      if (this.ownsAuditLifecycle) {
        if (this.backupManager) {
          await this.backupManager.flush();
        }
        if (this.auditLogger) {
          await this.auditLogger.close();
        }
      }
      await this.mcpServer.close();
      logger.info("MCP Server stopped");
    } catch (error: unknown) {
      logger.error("Error stopping server", {
        error: error instanceof Error ? error.message : "Unknown error",
      });
    }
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

  private buildAuditResourceSummary(
    entries: Awaited<ReturnType<AuditLogger["recent"]>>,
  ): Record<string, unknown> {
    const totalTokenEstimate = entries.reduce(
      (sum, e) => sum + (e.tokenEstimate ?? 0),
      0,
    );
    const callCount = entries.length;
    const toolTokenMap = new Map<string, { calls: number; tokens: number }>();
    for (const e of entries) {
      const existing = toolTokenMap.get(e.tool) ?? { calls: 0, tokens: 0 };
      existing.calls++;
      existing.tokens += e.tokenEstimate ?? 0;
      toolTokenMap.set(e.tool, existing);
    }
    const topToolsByTokens = [...toolTokenMap.entries()]
      .sort((a, b) => b[1].tokens - a[1].tokens)
      .slice(0, 5)
      .map(([tool, stats]) => ({
        tool,
        calls: stats.calls,
        tokens: stats.tokens,
      }));
    return {
      totalTokenEstimate,
      callCount,
      topToolsByTokens,
      note: `Last ${String(callCount)} tool calls consumed ~${totalTokenEstimate.toLocaleString()} tokens`,
    };
  }

  /**
   * Register the postgres://audit resource for agent-readable audit trail.
   */
  private registerAuditResource(): void {
    const auditLogger = this.auditLogger;
    const backupMgr = this.backupManager;

    this.mcpServer.registerResource(
      "postgres_audit",
      "postgres://audit",
      {
        description:
          "Audit trail with token estimates — all tool invocations with user identity, timing, outcome, and per-call token consumption",
        mimeType: "application/json",
      },
      async () => {
        const authCtx = getAuthContext();
        if (authCtx?.authenticated) {
          authorizeResourceRead(
            authCtx,
            "postgres://audit",
            this.adapter.getConnectedDatabaseName(),
          );
        }
        if (!auditLogger) {
          return {
            contents: [
              {
                uri: "postgres://audit",
                mimeType: "application/json",
                text: JSON.stringify({
                  entries: [],
                  message:
                    "Audit logging not enabled. Start with --audit-log <path> to enable.",
                }),
              },
            ],
          };
        }

        const entries = await auditLogger.recent();
        const backups = backupMgr ? await backupMgr.getStats() : undefined;

        return {
          contents: [
            {
              uri: "postgres://audit",
              mimeType: "application/json",
              text: JSON.stringify({
                summary: this.buildAuditResourceSummary(entries),
                entries,
                total: entries.length,
                ...(backups && { backups }),
              }),
            },
          ],
        };
      },
    );
  }
}
