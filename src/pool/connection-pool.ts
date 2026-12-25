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
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../utils/pg-sql-redactor.js";
import { asOptionalString, isRecord } from "../utils/type-guards.js";
import { runSequential } from "../utils/async-helpers.js";
import { detectsSessionDirtyingSql } from "../utils/pg-sql-classifier.js";
import {
  scrubDirtyClient,
  warnIfOverPrivilegedRole,
} from "./connection-hygiene.js";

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
    connectionErrors: 0,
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
      this.stats.connectionErrors = (this.stats.connectionErrors ?? 0) + 1;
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
    this.shuttingDown = false;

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
        await warnIfOverPrivilegedRole(client);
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
      this.stats.connectionErrors = (this.stats.connectionErrors ?? 0) + 1;
      // Clean up pool on initialization failure
      if (this.pool !== null) {
        try {
          await this.pool.end();
        } catch {
          // Ignore cleanup errors
        }
        this.pool = null;
      }
      const message = sanitizeLogText(
        error instanceof Error ? error.message : "Unknown error",
      );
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
      let client: PoolClient;
      this.stats.waiting++;
      try {
        client = await this.pool.connect();
      } finally {
        this.stats.waiting = Math.max(0, this.stats.waiting - 1);
      }

      await this.applyInitializationSql(client);

      return client;
    } catch (error: unknown) {
      this.stats.connectionErrors = (this.stats.connectionErrors ?? 0) + 1;
      const message = sanitizeLogText(
        error instanceof Error ? error.message : "Unknown error",
      );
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
        error: sanitizeLogText(
          error instanceof Error ? error.message : "Unknown error",
        ),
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
        sql: redactPgSqlLiterals(sql.slice(0, 2048)).substring(0, 100),
        rowCount: result.rowCount,
        durationMs: Date.now() - startTime,
      });

      return result;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Unknown error";
      logger.error("Read-only query failed", {
        sql: redactPgSqlLiterals(sql.slice(0, 2048)).substring(0, 100),
        error: message,
      });
      throw error;
    } finally {
      const dirty = detectsSessionDirtyingSql(sql);
      if (dirty) {
        destroyClient = await scrubDirtyClient(
          client,
          true,
          this.initializedConnections,
        );
      } else {
        try {
          await client.query("ROLLBACK");
        } catch {
          destroyClient = true;
        }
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
        sql: redactPgSqlLiterals(sql.slice(0, 2048)).substring(0, 100),
        rowCount: result.rowCount,
        durationMs: Date.now() - startTime,
      });

      return result;
    } catch (error: unknown) {
      hadError = true;
      const message = error instanceof Error ? error.message : "Unknown error";
      logger.error("Query failed", {
        sql: redactPgSqlLiterals(sql.slice(0, 2048)).substring(0, 100),
        error: message,
      });
      throw error;
    } finally {
      if (hadError || mayDirtySession) {
        destroyClient = await scrubDirtyClient(
          client,
          mayDirtySession,
          this.initializedConnections,
        );
      }
      this.releaseConnection(client, destroyClient);
    }
  }

  /**
   * Get pool statistics
   */
  getStats(): PoolStats {
    if (this.pool !== null) {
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
        error: sanitizeLogText(
          error instanceof Error ? error.message : "Unknown error",
        ),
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

  /**
   * Apply initialization SQL to a connection if configured and not yet applied.
   * Uses WeakSet tracking so init runs exactly once per physical connection.
   * Destroys the connection (`client.release(true)`) and throws PoolError on failure.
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
      client.release(true);
      const message = sanitizeLogText(
        error instanceof Error ? error.message : "Unknown error",
      );
      throw new PoolError(`Failed to initialize connection: ${message}`);
    }
  }
}
