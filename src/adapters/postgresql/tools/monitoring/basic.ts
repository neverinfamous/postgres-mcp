/**
 * PostgreSQL Monitoring Tools - Basic Status & Info
 *
 * Database sizes, connections, and replication status.
 * Re-exports server info tools from `./server-info.js`.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { z } from "zod";
import { readOnly } from "../../../../utils/annotations.js";
import { asNumber, asString } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  DatabaseSizeSchemaBase,
  DatabaseSizeSchema,
  TableSizesSchemaBase,
  TableSizesSchema,
  ConnectionStatsSchemaBase,
  ConnectionStatsSchema,
  DatabaseSizeOutputSchema,
  TableSizesOutputSchema,
  ConnectionStatsOutputSchema,
  ReplicationStatusOutputSchema,
} from "../../schemas/index.js";

export {
  createServerVersionTool,
  createShowSettingsTool,
  createUptimeTool,
  createRecoveryStatusTool,
} from "./server-info.js";

// =============================================================================
// pg_database_size
// =============================================================================

export function createDatabaseSizeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_database_size",
    description: "Get the size of a database.",
    group: "monitoring",
    inputSchema: DatabaseSizeSchemaBase,
    outputSchema: DatabaseSizeOutputSchema,
    annotations: readOnly("Database Size"),
    icons: getToolIcons("monitoring", readOnly("Database Size")),
    handler: async (params: unknown, _context: RequestContext) => {
      let database: string | undefined;
      try {
        const parsed = DatabaseSizeSchema.parse(params);
        database = parsed.database;
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_database_size" });
      }

      const sql = database
        ? `SELECT pg_database_size($1) as bytes, pg_size_pretty(pg_database_size($1)) as size`
        : `SELECT pg_database_size(current_database()) as bytes, pg_size_pretty(pg_database_size(current_database())) as size`;
      try {
        const result = await adapter.executeQuery(
          sql,
          database ? [database] : [],
        );
        const row = result.rows?.[0];
        if (!row) return { success: true };
        return {
          success: true,
          bytes: asNumber(row["bytes"]),
          size: asString(row["size"]),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_database_size" });
      }
    },
  };
}

// =============================================================================
// pg_table_sizes
// =============================================================================

function buildTableSizesWhere(
  schema: string | undefined,
  pattern: string | undefined,
): { whereClauseString: string; queryParams: string[] } {
  const whereClauses: string[] = [
    "c.relkind IN ('r', 'p')",
    "n.nspname NOT IN ('pg_catalog', 'information_schema')",
  ];
  const queryParams: string[] = [];

  if (schema) {
    queryParams.push(schema);
    whereClauses.push(`n.nspname = $${String(queryParams.length)}`);
  }

  if (pattern !== undefined && pattern !== "*") {
    if (pattern.includes("%") || pattern.includes("_")) {
      queryParams.push(pattern);
      whereClauses.push(`c.relname LIKE $${String(queryParams.length)}`);
    } else {
      queryParams.push(pattern);
      queryParams.push(`%${pattern}%`);
      whereClauses.push(
        `(c.relname = $${String(queryParams.length - 1)} OR c.relname LIKE $${String(queryParams.length)})`,
      );
    }
  }

  return {
    whereClauseString:
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "",
    queryParams,
  };
}

async function handleTableSizes(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const { schema, pattern, limit } = TableSizesSchema.parse(params);

  if (schema) {
    const schemaCheck = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
      [schema],
    );
    if (schemaCheck.rows?.length === 0) {
      throw new Error(
        `Schema "${schema}" does not exist. Use pg_list_schemas to see available schemas.`,
      );
    }
  }

  const { whereClauseString, queryParams } = buildTableSizesWhere(
    schema,
    pattern,
  );
  let effectiveLimit = limit !== undefined && limit > 0 ? limit : 10;
  if (effectiveLimit > 100) effectiveLimit = 100;

  const sql = `SELECT n.nspname as schema, c.relname as table_name,
                  pg_size_pretty(pg_table_size(c.oid)) as table_size,
                  pg_size_pretty(pg_indexes_size(c.oid)) as indexes_size,
                  pg_size_pretty(pg_total_relation_size(c.oid)) as total_size,
                  pg_total_relation_size(c.oid) as total_bytes
                  FROM pg_class c
                  LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
                  ${whereClauseString}
                  ORDER BY pg_total_relation_size(c.oid) DESC LIMIT ${String(effectiveLimit)}`;

  const result = await adapter.executeQuery(sql, queryParams);
  const tables = (result.rows ?? []).map((row) => ({
    ...row,
    total_bytes: asNumber(row["total_bytes"]),
  }));

  if (tables.length === effectiveLimit) {
    const countSql = `SELECT count(*) as total
                      FROM pg_class c
                      LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
                      ${whereClauseString}`;
    const countResult = await adapter.executeQuery(countSql, queryParams);
    const totalCount = Number(countResult.rows?.[0]?.["total"] ?? 0);

    return {
      success: true,
      tables,
      count: tables.length,
      totalCount,
      truncated: totalCount > tables.length,
    };
  }

  return { success: true, tables, count: tables.length };
}

export function createTableSizesTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_table_sizes",
    description: "Get sizes of all tables with indexes and total.",
    group: "monitoring",
    inputSchema: TableSizesSchemaBase,
    outputSchema: TableSizesOutputSchema,
    annotations: readOnly("Table Sizes"),
    icons: getToolIcons("monitoring", readOnly("Table Sizes")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleTableSizes(adapter, params);
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_table_sizes" });
      }
    },
  };
}

// =============================================================================
// pg_connection_stats
// =============================================================================

export function createConnectionStatsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_connection_stats",
    description: "Get connection statistics by database and state.",
    group: "monitoring",
    inputSchema: ConnectionStatsSchemaBase,
    outputSchema: ConnectionStatsOutputSchema,
    annotations: readOnly("Connection Stats"),
    icons: getToolIcons("monitoring", readOnly("Connection Stats")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = ConnectionStatsSchema.parse(params ?? {});
        const database = parsed.database;

        if (database) {
          const dbCheck = await adapter.executeQuery(
            `SELECT 1 FROM pg_database WHERE datname = $1`,
            [database],
          );
          if (dbCheck.rows?.length === 0) {
            throw new Error(`Database "${database}" does not exist.`);
          }
        }

        const dbClause = database ? `AND datname = $1` : "";
        const queryParams = database ? [database] : [];

        const sql = `SELECT datname, state, count(*) as connections
                          FROM pg_stat_activity
                          WHERE pid != pg_backend_pid()
                          ${dbClause}
                          GROUP BY datname, state
                          ORDER BY datname, state`;

        const result = await adapter.executeQuery(sql, queryParams);
        const maxResult = await adapter.executeQuery(`SHOW max_connections`);
        const maxConnections = maxResult.rows?.[0]?.["max_connections"];

        let totalQuery = `SELECT count(*) as total FROM pg_stat_activity`;
        if (database) totalQuery += ` WHERE datname = $1`;

        const totalResult = await adapter.executeQuery(totalQuery, queryParams);
        const byDatabaseAndState = (result.rows ?? []).map((row) => ({
          ...row,
          connections: asNumber(row["connections"]),
        }));

        return {
          success: true,
          byDatabaseAndState,
          totalConnections: asNumber(totalResult.rows?.[0]?.["total"]),
          maxConnections: asNumber(maxConnections),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_connection_stats" });
      }
    },
  };
}

// =============================================================================
// pg_replication_status
// =============================================================================

export function createReplicationStatusTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_replication_status",
    description: "Check replication status and lag.",
    group: "monitoring",
    inputSchema: z.object({}).strict(),
    outputSchema: ReplicationStatusOutputSchema,
    annotations: readOnly("Replication Status"),
    icons: getToolIcons("monitoring", readOnly("Replication Status")),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        const recoveryResult = await adapter.executeQuery(
          `SELECT pg_is_in_recovery() as is_replica`,
        );
        const isReplica = recoveryResult.rows?.[0]?.["is_replica"];

        if (isReplica === true) {
          const sql = `SELECT
                              now() - pg_last_xact_replay_timestamp() as replay_lag,
                              pg_last_wal_receive_lsn() as receive_lsn,
                              pg_last_wal_replay_lsn() as replay_lsn`;
          const result = await adapter.executeQuery(sql);
          return { success: true, role: "replica", ...result.rows?.[0] };
        }
        const sql = `SELECT client_addr, state, sent_lsn, write_lsn, flush_lsn, replay_lsn,
                            now() - backend_start as connection_duration
                            FROM pg_stat_replication`;
        const result = await adapter.executeQuery(sql);
        return { success: true, role: "primary", replicas: result.rows };
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_replication_status",
        });
      }
    },
  };
}
