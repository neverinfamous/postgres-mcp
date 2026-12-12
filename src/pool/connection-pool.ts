/**
 * postgres-mcp - Connection Pool Manager
 *
 * Wraps pg connection pooling with health monitoring, engine-enforced
 * read-only transaction execution, dirty-client scrubbing, and graceful shutdown.
 */

import pg from "pg";
import type { PoolClient, QueryResult as PgQueryResult } from "pg";
import type { PoolConfig, PoolStats, HealthStatus } from "../types/index.js";
import { PoolError, ConnectionError } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { asOptionalString, isRecord } from "../utils/type-guards.js";
import { runSequential } from "../utils/async-helpers.js";
import { detectsSessionDirtyingSql } from "../utils/pg-sql-classifier.js";

/** Default statement timeout in milliseconds (0 disables). */
const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;

export interface ConnectionPoolConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  initializationSql?: string[];
  pool?: PoolConfig | undefined;
  ssl?: pg.ConnectionConfig["ssl"] | undefined;
  statementTimeout?: number | undefined;
  applicationName?: string | undefined;
}

/**
 * Connection pool wrapper with statistics and health monitoring
 */
export class ConnectionPool {
  private pool: pg.Pool | null = null;
  private config: ConnectionPoolConfig;
  private initializedConnections = new WeakSet<PoolClient>();
  private stats: PoolStats = {
    total: 0,
    active: 0,
    idle: 0,
    waiting: 0,
    totalQueries: 0,
  };
  private shuttingDown = false;

  constructor(config: ConnectionPoolConfig) {
    this.config = config;
  }

  private attachPoolEventHandlers(pool: pg.Pool): void {
    pool.on("connect", () => {
      this.stats.total++;
      logger.debug("New connection established");
    });
    pool.on("acquire", () => {
      this.stats.active++;
      this.stats.idle = Math.max(0, this.stats.idle - 1);
    });
    pool.on("release", () => {
      this.stats.active = Math.max(0, this.stats.active - 1);
      this.stats.idle++;
    });
    pool.on("remove", () => {
      this.stats.total = Math.max(0, this.stats.total - 1);
      this.stats.idle = Math.max(0, this.stats.idle - 1);
    });
    pool.on("error", (err) => {
      logger.error("Pool error", { error: err.message });
    });
  }

  /**
   * Initialize the connection pool
   */
  async initialize(): Promise<void> {
    if (this.pool !== null) {
      logger.warn("Connection pool already initialized");
      return;
    }

    logger.info("Initializing PostgreSQL connection pool", {
      host: this.config.host,
      port: this.config.port,
      database: this.config.database,
    });

    try {
      const poolConfig: pg.PoolConfig = {
        host: this.config.host,
        port: this.config.port,
        user: this.config.user,
        password: this.config.password,
        database: this.config.database,
        max: this.config.pool?.max ?? 10,
        min: this.config.pool?.min ?? 0,
        idleTimeoutMillis: this.config.pool?.idleTimeoutMillis ?? 10000,
        connectionTimeoutMillis:
          this.config.pool?.connectionTimeoutMillis ?? 10000,
        allowExitOnIdle: this.config.pool?.allowExitOnIdle ?? true,
        application_name: this.config.applicationName ?? "postgres-mcp",
      };

      if (this.config.ssl === true) {
        poolConfig.ssl = { rejectUnauthorized: true };
      } else if (this.config.ssl !== undefined && this.config.ssl !== false) {
        poolConfig.ssl = this.config.ssl;
      }

      const timeout =
        this.config.statementTimeout ?? DEFAULT_STATEMENT_TIMEOUT_MS;
      if (timeout > 0) {
        poolConfig.statement_timeout = timeout;
      }

      this.pool = new pg.Pool(poolConfig);
      this.attachPoolEventHandlers(this.pool);

      // Test connection & inspect role privilege posture
      const client = await this.pool.connect();
      let result: PgQueryResult;
      try {
        result = await client.query("SELECT version()");
        await this.warnIfOverPrivilegedRole(client);
      } finally {
        client.release();
      }

      const firstRow: unknown = result.rows[0];
      logger.info("PostgreSQL connection pool initialized", {
        version: isRecord(firstRow)
          ? (asOptionalString(firstRow["version"]) ?? "unknown")
          : "unknown",
      });
    } catch (error: unknown) {
      // Clean up pool on initialization failure
      if (this.pool !== null) {
        try {
          await this.pool.end();
        } catch {
          // Ignore cleanup errors
        }
        this.pool = null;
      }
      const message = error instanceof Error ? error.message : "Unknown error";
      logger.error("Failed to initialize connection pool", { error: message });
      throw new ConnectionError(`Failed to connect to PostgreSQL: ${message}`);
    }
  }

  /**
   * Get a connection from the pool
   */
  async getConnection(): Promise<PoolClient> {
    if (this.pool === null) {
      throw new PoolError("Connection pool not initialized");
    }

    if (this.shuttingDown) {
      throw new PoolError("Connection pool is shutting down");
    }

    try {
      this.stats.waiting++;
      const client = await this.pool.connect();
      this.stats.waiting = Math.max(0, this.stats.waiting - 1);

      // Run initialization SQL if configured and not already initialized
      await this.applyInitializationSql(client);

      return client;
    } catch (error: unknown) {
      this.stats.waiting = Math.max(0, this.stats.waiting - 1);
      const message = error instanceof Error ? error.message : "Unknown error";
      throw new PoolError(`Failed to acquire connection: ${message}`);
    }
  }

  /**
   * Release a connection back to the pool (or destroy if `destroy === true`)
   */
  releaseConnection(client: PoolClient, destroy = false): void {
    try {
      client.release(destroy);
    } catch (error: unknown) {
      logger.warn("Error releasing connection", {
        error: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }

  getMaxConnections(): number {
    return this.config.pool?.max ?? 10;
  }

  getDatabaseName(): string {
    return this.config.database;
  }

  /**
   * Execute a query inside an engine-enforced `BEGIN TRANSACTION READ ONLY ... ROLLBACK`
   * envelope on a dedicated `PoolClient`. Guarantees PostgreSQL rejects any data/schema/sequence
   * mutation (`25006 read_only_sql_transaction`) even if an unknown function has write side effects.
   */
  async executeReadOnly<T extends Record<string, unknown>[]>(
    sql: string,
    params?: unknown[],
  ): Promise<PgQueryResult<T[number]>> {
    if (this.pool === null) {
      throw new PoolError("Connection pool not initialized");
    }

    const startTime = Date.now();
    this.stats.totalQueries++;

    const client = await this.getConnection();
    let destroyClient = false;
    try {
      await client.query("BEGIN TRANSACTION READ ONLY");
      const result = await client.query<T[number]>(sql, params);

      logger.debug("Read-only query executed", {
        sql: sql.substring(0, 100),
        rowCount: result.rowCount,
        durationMs: Date.now() - startTime,
      });

      return result;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Unknown error";
      logger.error("Read-only query failed", {
        sql: sql.substring(0, 100),
        error: message,
      });
      throw error;
    } finally {
      try {
        await client.query("ROLLBACK");
      } catch {
        destroyClient = true;
      }
      this.releaseConnection(client, destroyClient);
    }
  }

  /**
   * Execute a query using a pooled connection.
   * Routes through getConnection() to ensure initializationSql is applied,
   * and scrubs aborted transactions or session-dirtying GUC/role/lock state before release.
   */
  async query<T extends Record<string, unknown>[]>(
    sql: string,
    params?: unknown[],
  ): Promise<PgQueryResult<T[number]>> {
    if (this.pool === null) {
      throw new PoolError("Connection pool not initialized");
    }

    const startTime = Date.now();
    this.stats.totalQueries++;
    const mayDirtySession = detectsSessionDirtyingSql(sql);

    const client = await this.getConnection();
    let hadError = false;
    let destroyClient = false;
    try {
      const result = await client.query<T[number]>(sql, params);

      logger.debug("Query executed", {
        sql: sql.substring(0, 100),
        rowCount: result.rowCount,
        durationMs: Date.now() - startTime,
      });

      return result;
    } catch (error: unknown) {
      hadError = true;
      const message = error instanceof Error ? error.message : "Unknown error";
      logger.error("Query failed", {
        sql: sql.substring(0, 100),
        error: message,
      });
      throw error;
    } finally {
      if (hadError || mayDirtySession) {
        destroyClient = await this.scrubDirtyClient(client, mayDirtySession);
      }
      this.releaseConnection(client, destroyClient);
    }
  }

  /**
   * Get pool statistics
   */
  getStats(): PoolStats {
    if (this.pool !== null) {
      // Update stats from pool if available
      this.stats.total = this.pool.totalCount;
      this.stats.idle = this.pool.idleCount;
      this.stats.waiting = this.pool.waitingCount;
      this.stats.active = this.stats.total - this.stats.idle;
    }
    return { ...this.stats };
  }

  /**
   * Check pool health
   */
  async checkHealth(): Promise<HealthStatus> {
    if (this.pool === null || this.shuttingDown) {
      return {
        connected: false,
        error: this.shuttingDown
          ? "Pool is shutting down"
          : "Pool not initialized",
      };
    }

    const startTime = Date.now();

    try {
      const result = await this.pool.query(
        "SELECT version(), current_database()",
      );
      const latencyMs = Date.now() - startTime;
      const firstRow: unknown = result.rows[0];
      const row = isRecord(firstRow) ? firstRow : undefined;

      return {
        connected: true,
        latencyMs,
        version: asOptionalString(row?.["version"]),
        poolStats: this.getStats(),
        details: {
          database: asOptionalString(row?.["current_database"]),
        },
      };
    } catch (error: unknown) {
      return {
        connected: false,
        error: error instanceof Error ? error.message : "Unknown error",
        latencyMs: Date.now() - startTime,
      };
    }
  }

  /**
   * Gracefully shutdown the pool
   */
  async shutdown(): Promise<void> {
    if (this.pool === null) {
      return;
    }

    logger.info("Shutting down connection pool...");
    this.shuttingDown = true;

    try {
      await this.pool.end();
      this.pool = null;
      logger.info("Connection pool shut down successfully");
    } catch (error: unknown) {
      logger.error("Error during pool shutdown", {
        error: error instanceof Error ? error.message : "Unknown error",
      });
      throw error;
    }
  }

  /**
   * Check if pool is initialized
   */
  isInitialized(): boolean {
    return this.pool !== null && !this.shuttingDown;
  }

  /**
   * Check if pool is shutting down
   */
  isClosing(): boolean {
    return this.shuttingDown;
  }

  private async scrubDirtyClient(
    client: PoolClient,
    discardSessionState: boolean,
  ): Promise<boolean> {
    try {
      await client.query("ROLLBACK");
      if (discardSessionState) {
        await client.query("DISCARD ALL");
        this.initializedConnections.delete(client);
      }
      return false;
    } catch {
      return true;
    }
  }

  private async warnIfOverPrivilegedRole(client: PoolClient): Promise<void> {
    try {
      const privRes = await client.query(
        `SELECT
           r.rolsuper AS is_superuser,
           pg_has_role(current_user, 'pg_execute_server_program', 'MEMBER') AS can_exec_program,
           pg_has_role(current_user, 'pg_read_server_files', 'MEMBER') AS can_read_files
         FROM pg_roles r
         WHERE r.rolname = current_user`,
      );
      const row: unknown = privRes.rows[0];
      if (!isRecord(row)) return;
      const flags: string[] = [];
      if (row["is_superuser"] === true) flags.push("SUPERUSER");
      if (row["can_exec_program"] === true) {
        flags.push("pg_execute_server_program");
      }
      if (row["can_read_files"] === true) flags.push("pg_read_server_files");
      if (flags.length > 0) {
        logger.warning(
          `Connected PostgreSQL role holds elevated server-host privileges (${flags.join(", ")}). Use a least-privilege non-superuser role in production.`,
          { module: "POOL" },
        );
      }
    } catch {
      // Non-fatal on restricted catalogs or mocked clients
    }
  }

  /**
   * Apply initialization SQL to a connection if configured and not yet applied.
   * Uses WeakSet tracking so init runs exactly once per physical connection.
   * Releases the connection and throws PoolError on failure.
   */
  private async applyInitializationSql(client: PoolClient): Promise<void> {
    if (
      !this.config.initializationSql ||
      this.config.initializationSql.length === 0 ||
      this.initializedConnections.has(client)
    ) {
      return;
    }

    try {
      await runSequential(this.config.initializationSql, (sql) =>
        client.query(sql),
      );
      this.initializedConnections.add(client);
    } catch (error: unknown) {
      client.release();
      const message = error instanceof Error ? error.message : "Unknown error";
      throw new PoolError(`Failed to initialize connection: ${message}`);
    }
  }
}
