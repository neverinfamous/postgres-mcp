/**
 * postgres-mcp - PostgreSQL Adapter
 *
 * Main PostgreSQL database adapter with connection pooling,
 * query execution, and tool registration.
 *
 * Transaction operations are in ./transaction-operations.ts.
 */

import type { PoolClient } from "pg";
import { DatabaseAdapter } from "../database-adapter.js";
import {
  DEFAULT_CACHE_TTL_MS,
  type MetadataCache,
  describeCacheKey,
  getCached,
  setCache,
  invalidateTableCache,
  invalidateSchemaCache,
  invalidateCacheForDdl,
  analyzeDdlStatement,
} from "./adapter-cache.js";
import { ConnectionPool } from "../../pool/connection-pool.js";
import { redactPgSqlLiterals, sanitizeLogText } from "../../utils/log-sanitizer.js";
import { sanitizePgErrorCause } from "./tools/core/error-helpers.js";
import type {
  DatabaseConfig,
  QueryResult,
  SchemaInfo,
  TableInfo,
  IndexInfo,
  HealthStatus,
  AdapterCapabilities,
  ToolDefinition,
  ResourceDefinition,
  PromptDefinition,
  ToolGroup,
  DdlTableTarget,
  SchemaChangeEvent,
  EcosystemConfig,
} from "../../types/index.js";

function mergeTransactionDdlTargets(
  current: Map<string, DdlTableTarget> | "all" | null,
  ddlChange: SchemaChangeEvent,
): Map<string, DdlTableTarget> | "all" {
  if (ddlChange.targets === "all" || current === "all") {
    return "all";
  }
  const targetMap = current ?? new Map<string, DdlTableTarget>();
  for (const t of ddlChange.targets) {
    targetMap.set(`${t.schema}.${t.table}`, t);
  }
  return targetMap;
}
import { ConnectionError, QueryError } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { VERSION } from "../../utils/version.js";
import { asRecordArray } from "../../utils/type-guards.js";
import {
  assertWriteAllowedInContext,
  isReadonlyContextActive,
  isReadOnlyPostgresStatement,
} from "../../codemode/readonly-context.js";
import {
  getSchemaInfo, queryAllIndexes, queryIndexesPage, queryListTables,
  queryDescribeTable, queryListSchemas, queryTableIndexes, queryIsExtensionAvailable,
} from "./schema-operations/index.js";
import type { CacheHelpers } from "./schema-operations/index.js";
import {
  beginTransaction as txBegin,
  commitTransaction as txCommit,
  rollbackTransaction as txRollback,
  createSavepoint as txCreateSavepoint,
  releaseSavepoint as txReleaseSavepoint,
  rollbackToSavepoint as txRollbackToSavepoint,
  cleanupTransaction as txCleanup,
  getAuthorizedTransactionRecord,
  reapExpiredTransactions,
  rollbackAllTransactions,
  mapPgQueryResult,
  DEFAULT_TX_IDLE_TIMEOUT_MS,
  type TransactionRecord,
} from "./transaction-operations.js";
import { assertNoCopyProgram } from "../../utils/pg-sql-classifier.js";
import {
  getSupportedPostgresToolGroups,
  buildPostgresToolDefinitions,
  buildPostgresResourceDefinitions,
  buildPostgresPromptDefinitions,
} from "./tool-registry.js";
import { closePgBouncerPool } from "./tools/pgbouncer/index.js";
import type { BackupManager } from "../../audit/backup-manager.js";

export class PostgresAdapter extends DatabaseAdapter {
  readonly type = "postgresql" as const;
  readonly name = "PostgreSQL Adapter";
  readonly version = VERSION;

  private pool: ConnectionPool | null = null;
  private activeTransactions = new Map<string, TransactionRecord>();
  private txReaperTimer: NodeJS.Timeout | null = null;
  private backupManager: BackupManager | null = null;
  private ecosystemConfig: EcosystemConfig | undefined;
  private connectedDatabaseName = "postgres";
  private cachedToolDefinitions: ToolDefinition[] | null = null;
  private metadataCache: MetadataCache = new Map();
  private cacheTtlMs = DEFAULT_CACHE_TTL_MS;

  invalidateTableCache(tableName: string, schemaName = "public"): void {
    invalidateTableCache(this.metadataCache, tableName, schemaName);
  }

  invalidateSchemaCache(): void {
    invalidateSchemaCache(this.metadataCache);
  }

  async connect(config: DatabaseConfig): Promise<void> {
    if (this.connected) {
      logger.warn("Already connected");
      return;
    }
    const poolConfig = {
      host: config.host ?? "localhost",
      port: config.port ?? 5432,
      user: config.username ?? "postgres",
      password: config.password ?? "",
      database: config.database ?? "postgres",
      pool: config.pool,
      ssl: config.options?.ssl,
      statementTimeout: config.options?.statementTimeout,
      applicationName: config.options?.applicationName ?? "postgres-mcp",
    };
    this.connectedDatabaseName = poolConfig.database;
    this.pool = new ConnectionPool(poolConfig);

    try {
      await this.pool.initialize();
      this.connected = true;
      logger.info("PostgreSQL adapter connected", {
        host: poolConfig.host,
        port: poolConfig.port,
        database: poolConfig.database,
      });
    } catch (error: unknown) {
      this.pool = null;
      throw new ConnectionError(`Failed to connect: ${sanitizeLogText(String(error))}`);
    }
  }

  override getConnectedDatabaseName(): string {
    return this.pool?.getDatabaseName() ?? this.connectedDatabaseName;
  }

  private syncTxReaperTimer(): void {
    if (this.activeTransactions.size === 0) {
      if (this.txReaperTimer !== null) {
        clearInterval(this.txReaperTimer);
        this.txReaperTimer = null;
      }
      return;
    }
    if (this.txReaperTimer === null) {
      this.txReaperTimer = setInterval(() => {
        void reapExpiredTransactions(this.activeTransactions).finally(() => {
          this.syncTxReaperTimer();
        });
      }, Math.min(60_000, DEFAULT_TX_IDLE_TIMEOUT_MS));
      this.txReaperTimer.unref();
    }
  }

  async disconnect(): Promise<void> {
    if (this.txReaperTimer !== null) {
      clearInterval(this.txReaperTimer);
      this.txReaperTimer = null;
    }
    await closePgBouncerPool(this);
    if (!this.connected || !this.pool) {
      return;
    }
    await rollbackAllTransactions(this.activeTransactions);
    await this.pool.shutdown();
    this.pool = null;
    this.connected = false;
    logger.info("PostgreSQL adapter disconnected");
  }

  async getHealth(): Promise<HealthStatus> {
    if (!this.pool) {
      return { connected: false, error: "Not connected" };
    }
    return this.pool.checkHealth();
  }

  async executeReadQuery(sql: string, params?: unknown[]): Promise<QueryResult> {
    this.validateQuery(sql, true);
    return this.executeReadOnlyPoolQuery(sql, params);
  }

  async executeReadOnlyPoolQuery(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult> {
    assertNoCopyProgram(sql);
    if (!this.pool) {
      throw new ConnectionError("Not connected to database");
    }
    const startTime = Date.now();
    try {
      const result =
        typeof this.pool.executeReadOnly === "function"
          ? await this.pool.executeReadOnly(sql, params)
          : await this.pool.query(sql, params);
      return mapPgQueryResult(result, Date.now() - startTime);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new QueryError(
        `Query failed: ${sanitizeLogText(message)}`,
        { sql: sanitizeLogText(redactPgSqlLiterals(sql)) },
        error instanceof Error ? { cause: sanitizePgErrorCause(error) } : undefined,
      );
    }
  }

  async executeWriteQuery(sql: string, params?: unknown[]): Promise<QueryResult> {
    assertWriteAllowedInContext("write query");
    this.validateQuery(sql, false);
    const result = await this.executeQuery(sql, params);
    return result;
  }

  async executeQuery(sql: string, params?: unknown[]): Promise<QueryResult> {
    // [BOUNDARY]: Active Code Mode readonly contexts force executeReadOnlyPoolQuery; assertNoCopyProgram blocks COPY ... PROGRAM.
    if (isReadonlyContextActive()) {
      if (!isReadOnlyPostgresStatement(sql)) {
        assertWriteAllowedInContext("write query");
      }
      return this.executeReadOnlyPoolQuery(sql, params);
    }
    assertNoCopyProgram(sql);
    if (!this.pool) {
      throw new ConnectionError("Not connected to database");
    }
    const startTime = Date.now();
    try {
      const result = await this.pool.query(sql, params);
      const ddlChange = invalidateCacheForDdl(this.metadataCache, sql);
      if (ddlChange !== null) {
        this.notifySchemaChanged(ddlChange);
      }
      return mapPgQueryResult(result, Date.now() - startTime);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new QueryError(
        `Query failed: ${sanitizeLogText(message)}`,
        { sql: sanitizeLogText(redactPgSqlLiterals(sql)) },
        error instanceof Error ? { cause: sanitizePgErrorCause(error) } : undefined,
      );
    }
  }

  /**
   * Execute a query on a specific connection (for transactions)
   */
  async executeOnConnection(
    client: PoolClient,
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult> {
    if (isReadonlyContextActive() && !isReadOnlyPostgresStatement(sql)) {
      assertWriteAllowedInContext("transaction write query");
    }
    assertNoCopyProgram(sql);
    const ddlChange = analyzeDdlStatement(sql);
    if (ddlChange !== null) {
      for (const record of this.activeTransactions.values()) {
        if (record.client === client) {
          record.hasDdl = true;
          record.ddlTargets = mergeTransactionDdlTargets(
            record.ddlTargets,
            ddlChange,
          );
        }
      }
    }
    const startTime = Date.now();
    try {
      const result = await client.query(sql, params);
      return {
        rows: asRecordArray(result.rows),
        rowsAffected: result.rowCount ?? undefined,
        command: result.command,
        executionTimeMs: Date.now() - startTime,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new QueryError(
        `Query failed: ${sanitizeLogText(message)}`,
        { sql: sanitizeLogText(redactPgSqlLiterals(sql)) },
        error instanceof Error ? { cause: sanitizePgErrorCause(error) } : undefined,
      );
    }
  }

  // =========================================================================
  // Transaction Support (delegated to transaction-operations.ts)
  // =========================================================================

  async beginTransaction(
    isolationLevel?: string,
    readOnly?: boolean,
  ): Promise<string> {
    if (readOnly !== true) assertWriteAllowedInContext("beginTransaction");
    const txId = await txBegin(
      this.pool,
      this.activeTransactions,
      isolationLevel,
      readOnly,
    );
    this.syncTxReaperTimer();
    return txId;
  }

  async commitTransaction(transactionId: string): Promise<void> {
    const rec = this.getTransactionRecord(transactionId);
    const hadDdl = rec?.hasDdl === true;
    const ddlTargets = rec?.ddlTargets ?? null;
    if (rec?.readOnly !== true) {
      assertWriteAllowedInContext("commitTransaction");
    }
    try {
      await txCommit(this.activeTransactions, transactionId, this.metadataCache);
      if (hadDdl) {
        this.notifySchemaChanged({
          targets:
            ddlTargets === "all" || ddlTargets === null
              ? "all"
              : Array.from(ddlTargets.values()),
        });
      }
    } finally {
      this.syncTxReaperTimer();
    }
  }

  async rollbackTransaction(transactionId: string): Promise<void> {
    try {
      await txRollback(this.activeTransactions, transactionId);
    } finally {
      this.syncTxReaperTimer();
    }
  }

  async createSavepoint(transactionId: string, savepointName: string): Promise<void> {
    return txCreateSavepoint(this.activeTransactions, transactionId, savepointName);
  }

  async releaseSavepoint(transactionId: string, savepointName: string): Promise<void> {
    return txReleaseSavepoint(this.activeTransactions, transactionId, savepointName);
  }

  async rollbackToSavepoint(transactionId: string, savepointName: string): Promise<void> {
    return txRollbackToSavepoint(this.activeTransactions, transactionId, savepointName);
  }

  getTransactionRecord(transactionId: string): TransactionRecord | undefined {
    return getAuthorizedTransactionRecord(this.activeTransactions, transactionId);
  }

  getTransactionConnection(transactionId: string): PoolClient | undefined {
    return this.getTransactionRecord(transactionId)?.client;
  }

  getActiveTransactionIds(): string[] {
    return Array.from(this.activeTransactions.keys());
  }

  async cleanupTransaction(transactionId: string): Promise<boolean> {
    try {
      return await txCleanup(this.activeTransactions, transactionId);
    } finally {
      this.syncTxReaperTimer();
    }
  }

  private readonly cachedHelpers: CacheHelpers = {
    getCached: (key: string) => getCached(this.metadataCache, key, this.cacheTtlMs),
    setCache: (key: string, data: unknown) => {
      setCache(this.metadataCache, key, data);
    },
  };

  isTableCached(tableName: string, schemaName = "public"): boolean {
    return (
      getCached(
        this.metadataCache,
        describeCacheKey(schemaName, tableName),
        this.cacheTtlMs,
      ) !== undefined
    );
  }

  async getSchema(): Promise<SchemaInfo> {
    return getSchemaInfo((sql, params) => this.executeReadOnlyPoolQuery(sql, params), this.cachedHelpers);
  }

  async getAllIndexes(schema?: string): Promise<IndexInfo[]> {
    return queryAllIndexes((sql, params) => this.executeReadOnlyPoolQuery(sql, params), this.cachedHelpers, schema);
  }
  async getIndexesPage(schema: string | undefined, limit: number): Promise<{ indexes: IndexInfo[]; totalCount: number }> {
    return queryIndexesPage((sql, params) => this.executeReadOnlyPoolQuery(sql, params), this.cachedHelpers, schema, limit);
  }

  async listTables(): Promise<TableInfo[]> {
    return queryListTables((sql, params) => this.executeReadOnlyPoolQuery(sql, params), this.cachedHelpers);
  }

  async describeTable(tableName: string, schemaName = "public"): Promise<TableInfo> {
    return queryDescribeTable((sql, params) => this.executeReadOnlyPoolQuery(sql, params), this.cachedHelpers, tableName, schemaName);
  }

  async listSchemas(): Promise<string[]> {
    return queryListSchemas((sql, params) => this.executeReadOnlyPoolQuery(sql, params));
  }

  async getTableIndexes(tableName: string, schemaName = "public"): Promise<IndexInfo[]> {
    return queryTableIndexes((sql, params) => this.executeReadOnlyPoolQuery(sql, params), tableName, schemaName);
  }

  async isExtensionAvailable(extensionName: string): Promise<boolean> {
    return queryIsExtensionAvailable((sql, params) => this.executeReadOnlyPoolQuery(sql, params), extensionName);
  }

  getCapabilities(): AdapterCapabilities {
    return {
      json: true,
      fullTextSearch: true,
      vector: true,
      geospatial: true,
      transactions: true,
      preparedStatements: true,
      connectionPooling: true,
      partitioning: true,
      replication: true,
      cte: true,
      windowFunctions: true,
    };
  }

  getSupportedToolGroups(): ToolGroup[] {
    return getSupportedPostgresToolGroups();
  }

  getToolDefinitions(): ToolDefinition[] {
    this.cachedToolDefinitions ??= buildPostgresToolDefinitions(this, this.backupManager);
    return this.cachedToolDefinitions;
  }

  private cachedResourceDefinitions: ResourceDefinition[] | null = null;
  private cachedPromptDefinitions: PromptDefinition[] | null = null;

  getResourceDefinitions(): ResourceDefinition[] {
    this.cachedResourceDefinitions ??= buildPostgresResourceDefinitions(this);
    return this.cachedResourceDefinitions;
  }

  getPromptDefinitions(): PromptDefinition[] {
    this.cachedPromptDefinitions ??= buildPostgresPromptDefinitions(this);
    return this.cachedPromptDefinitions;
  }

  getPool(): ConnectionPool | null {
    return this.pool;
  }

  setBackupManager(manager: BackupManager | null): void {
    this.backupManager = manager;
    this.cachedToolDefinitions = null;
    this.cachedPromptDefinitions = null;
  }

  override setToolFilterPolicy(
    enabledTools: ReadonlySet<string>,
    forceReadonly = false,
  ): void {
    super.setToolFilterPolicy(enabledTools, forceReadonly);
    this.cachedPromptDefinitions = null;
  }

  setEcosystemConfig(config: EcosystemConfig | undefined): void {
    this.ecosystemConfig = config;
  }

  getEcosystemConfig(): EcosystemConfig | undefined {
    return this.ecosystemConfig;
  }
}
