/**
 * PostgreSQL Admin Tools - Configuration & Cluster
 *
 * Configuration management (reload, set, reset stats) and CLUSTER tool.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { admin, adminIdempotent, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asString } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { assertWriteAllowedInContext } from "../../../../codemode/readonly-context.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";
import {
  ClusterOutputSchema,
  ConfigOutputSchema,
  ReloadConfSchemaBase,
  ResetStatsSchemaBase,
  SetConfigSchemaBase,
  SetConfigSchema,
  ClusterSchemaBase,
  ClusterSchema,
} from "../../schemas/index.js";

const ReloadConfStrictSchema = ReloadConfSchemaBase.strict();
const ResetStatsStrictSchema = ResetStatsSchemaBase.strict();

export function createReloadConfTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_reload_conf",
    description: "Reload PostgreSQL configuration without restart.",
    group: "admin",
    inputSchema: ReloadConfSchemaBase,
    outputSchema: ConfigOutputSchema,
    annotations: adminIdempotent("Reload Configuration"),
    icons: getToolIcons("admin", adminIdempotent("Reload Configuration")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        ReloadConfStrictSchema.parse(params ?? {});
        const sql = `SELECT pg_reload_conf()`;
        const result = await adapter.executeQuery(sql);
        const reloaded = result.rows?.[0]?.["pg_reload_conf"] === true;
        if (!reloaded) {
          return {
            success: false,
            error: "Configuration reload returned false or no result",
            code: "QUERY_ERROR",
            category: "query",
            recoverable: false,
          };
        }
        return {
          success: true,
          message: "Configuration reloaded",
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_reload_conf" });
      }
    },
  };
}

export function createSetConfigTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_set_config",
    description: "Set a configuration parameter for the current session.",
    group: "admin",
    inputSchema: SetConfigSchemaBase,
    outputSchema: ConfigOutputSchema,
    annotations: adminIdempotent("Set Configuration"),
    icons: getToolIcons("admin", adminIdempotent("Set Configuration")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_set_config");
        const parsed = SetConfigSchema.parse(params);
        const local = parsed.isLocal ?? false;
        const sql = `SELECT set_config($1, $2, $3)`;
        let actualValue: string;
        const pool = adapter.getPool();
        // [INVARIANT]: Non-local set_config mutates session GUCs; isolate on a dedicated
        // client and destroy it on release so dirty state never returns to the shared pool.
        if (!local && pool) {
          const client = await pool.getConnection();
          let destroy = false;
          try {
            const result = await client.query(sql, [
              parsed.name,
              parsed.value,
              local,
            ]);
            const row: unknown = result.rows[0];
            actualValue =
              row !== null && typeof row === "object" && "set_config" in row
                ? asString(row.set_config)
                : "";
            destroy = true;
          } catch (queryErr: unknown) {
            destroy = true;
            throw queryErr;
          } finally {
            pool.releaseConnection(client, destroy);
          }
        } else {
          const result = await adapter.executeQuery(sql, [
            parsed.name,
            parsed.value,
            local,
          ]);
          actualValue = asString(result.rows?.[0]?.["set_config"]);
        }
        return {
          success: true,
          message: `Set ${parsed.name} = ${actualValue}`,
          parameter: parsed.name,
          value: actualValue,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_set_config" });
      }
    },
  };
}

export function createResetStatsTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_reset_stats",
    description: "Reset statistics counters (requires superuser).",
    group: "admin",
    inputSchema: ResetStatsSchemaBase,
    outputSchema: ConfigOutputSchema,
    annotations: destructive("Reset Statistics"),
    icons: getToolIcons("admin", destructive("Reset Statistics")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        ResetStatsStrictSchema.parse(params ?? {});
        await adapter.executeQuery(`SELECT pg_stat_reset()`);
        return { success: true, message: "Statistics reset" };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_reset_stats" });
      }
    },
  };
}

export function createClusterTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_cluster",
    description:
      "Physically reorder table data based on an index. Call with no args to re-cluster all previously-clustered tables. When schema is specified, table is required.",
    group: "admin",
    inputSchema: ClusterSchemaBase,
    outputSchema: ClusterOutputSchema,
    annotations: admin("Cluster Table"),
    icons: getToolIcons("admin", admin("Cluster Table")),
    handler: async (params: unknown, context: RequestContext) => {
      let parsedTarget: {
        table?: string | undefined;
        index?: string | undefined;
        schema?: string | undefined;
      } = {};
      try {
        const parsed = ClusterSchema.parse(params);
        parsedTarget = parsed;

        const progress = buildProgressContext(context);
        await sendProgress(progress, 1, 2, "Starting CLUSTER...");

        // Database-wide CLUSTER (all previously clustered tables)
        if (parsed.table === undefined) {
          await adapter.executeQuery("CLUSTER");
          await sendProgress(progress, 2, 2, "CLUSTER complete");
          return {
            success: true,
            message: "Re-clustered all previously-clustered tables",
          };
        }

        // Table-specific CLUSTER
        const schemaName =
          parsed.schema !== undefined && parsed.schema.trim() !== ""
            ? parsed.schema
            : "public";
        const tableName = sanitizeTableName(parsed.table, schemaName);
        let sql = `CLUSTER ${tableName}`;
        if (parsed.index !== undefined) {
          sql += ` USING ${sanitizeIdentifier(parsed.index)}`;
        }
        await adapter.executeQuery(sql);

        await sendProgress(progress, 2, 2, "CLUSTER complete");

        return {
          success: true,
          message: parsed.index
            ? `Clustered ${parsed.table} using index ${parsed.index}`
            : `Re-clustered ${parsed.table} using its existing clustered index`,
          table: parsed.table,
          ...(parsed.index && { index: parsed.index }),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_cluster",
          ...(parsedTarget.table !== undefined && {
            table: parsedTarget.table,
          }),
          ...(parsedTarget.index !== undefined && {
            index: parsedTarget.index,
          }),
          ...(parsedTarget.schema !== undefined && {
            schema: parsedTarget.schema,
          }),
        });
      }
    },
  };
}
