/**
 * PostgreSQL Admin Tools - Vacuum & Analyze
 *
 * VACUUM, VACUUM ANALYZE, and ANALYZE tools for storage reclaim and statistics update.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { adminIdempotent } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/errors.js";
import {
  sanitizeIdentifiers,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";
import {
  VacuumSchema,
  VacuumSchemaBase,
  VacuumOutputSchema,
  AnalyzeSchema,
  AnalyzeSchemaBase,
  AnalyzeOutputSchema,
} from "../../schemas/index.js";

export function createVacuumTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_vacuum",
    description:
      "Run VACUUM to reclaim storage and update visibility map. Use analyze: true to also update statistics. When schema is specified, table is required. Verbose output goes to PostgreSQL server logs.",
    group: "admin",
    inputSchema: VacuumSchemaBase,
    outputSchema: VacuumOutputSchema,
    annotations: adminIdempotent("Vacuum"),
    icons: getToolIcons("admin", adminIdempotent("Vacuum")),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        const parsed = VacuumSchema.parse(params);
        const { table, schema, full, verbose, analyze, skipLocked, truncate } =
          parsed;

        if (schema !== undefined && schema.trim() !== "" && table === undefined) {
          return new ValidationError(
            "table is required when schema is specified",
          ).toResponse();
        }

        const progress = buildProgressContext(context);
        await sendProgress(progress, 1, 2, "Starting VACUUM...");

        const options: string[] = [];
        if (full === true) options.push("FULL");
        if (verbose === true) options.push("VERBOSE");
        if (analyze === true) options.push("ANALYZE");
        if (skipLocked === true) options.push("SKIP_LOCKED");
        if (truncate === true) options.push("TRUNCATE");
        if (truncate === false) options.push("TRUNCATE false");

        const optionsClause =
          options.length > 0 ? `(${options.join(", ")}) ` : "";
        const target =
          table !== undefined
            ? sanitizeTableName(
                table,
                schema !== undefined && schema.trim() !== ""
                  ? schema
                  : "public",
              )
            : "";

        const sql = `VACUUM ${optionsClause}${target}`;
        await adapter.executeQuery(sql);

        await sendProgress(progress, 2, 2, "VACUUM complete");

        const parts: string[] = ["VACUUM"];
        if (full === true) parts.push("FULL");
        if (analyze === true) parts.push("ANALYZE");
        const message = `${parts.join(" ")} completed`;

        return {
          success: true,
          message,
          ...(table !== undefined && { table }),
          ...(table !== undefined && schema !== undefined && { schema }),
          ...(verbose === true && {
            hint: "Verbose output written to PostgreSQL server logs",
          }),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_vacuum" });
      }
    },
  };
}

export function createVacuumAnalyzeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vacuum_analyze",
    description:
      "Run VACUUM and ANALYZE together for optimal performance. When schema is specified, table is required. Verbose output goes to PostgreSQL server logs.",
    group: "admin",
    inputSchema: VacuumSchemaBase,
    outputSchema: VacuumOutputSchema,
    annotations: adminIdempotent("Vacuum Analyze"),
    icons: getToolIcons("admin", adminIdempotent("Vacuum Analyze")),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        const parsed = VacuumSchema.parse(params);
        const { table, schema, verbose, full, skipLocked, truncate } = parsed;

        if (schema !== undefined && schema.trim() !== "" && table === undefined) {
          return new ValidationError(
            "table is required when schema is specified",
          ).toResponse();
        }

        const progress = buildProgressContext(context);
        await sendProgress(progress, 1, 2, "Starting VACUUM ANALYZE...");

        const options: string[] = [];
        if (full === true) options.push("FULL");
        if (verbose === true) options.push("VERBOSE");
        options.push("ANALYZE");
        if (skipLocked === true) options.push("SKIP_LOCKED");
        if (truncate === true) options.push("TRUNCATE");
        if (truncate === false) options.push("TRUNCATE false");

        const optionsClause =
          options.length > 0 ? `(${options.join(", ")}) ` : "";
        const target =
          table !== undefined
            ? sanitizeTableName(
                table,
                schema !== undefined && schema.trim() !== ""
                  ? schema
                  : "public",
              )
            : "";

        const sql = `VACUUM ${optionsClause}${target}`;
        await adapter.executeQuery(sql);

        await sendProgress(progress, 2, 2, "VACUUM ANALYZE complete");

        const message =
          full === true
            ? "VACUUM FULL ANALYZE completed"
            : "VACUUM ANALYZE completed";

        return {
          success: true,
          message,
          ...(table !== undefined && { table }),
          ...(table !== undefined && schema !== undefined && { schema }),
          ...(verbose === true && {
            hint: "Verbose output written to PostgreSQL server logs",
          }),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_vacuum_analyze" });
      }
    },
  };
}

export function createAnalyzeTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_analyze",
    description:
      "Update table statistics for the query planner. When schema is specified, table is required.",
    group: "admin",
    inputSchema: AnalyzeSchemaBase,
    outputSchema: AnalyzeOutputSchema,
    annotations: adminIdempotent("Analyze"),
    icons: getToolIcons("admin", adminIdempotent("Analyze")),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        const parsed = AnalyzeSchema.parse(params);
        const { table, schema, columns, verbose, skipLocked } = parsed;

        if (
          columns !== undefined &&
          columns.length > 0 &&
          table === undefined
        ) {
          return new ValidationError(
            "table is required when columns is specified",
          ).toResponse();
        }

        if (schema !== undefined && schema.trim() !== "" && table === undefined) {
          return new ValidationError(
            "table is required when schema is specified",
          ).toResponse();
        }

        const progress = buildProgressContext(context);
        await sendProgress(progress, 1, 2, "Starting ANALYZE...");

        const target =
          table !== undefined
            ? sanitizeTableName(
                table,
                schema !== undefined && schema.trim() !== ""
                  ? schema
                  : "public",
              )
            : "";
        const columnClause =
          columns !== undefined && columns.length > 0
            ? `(${sanitizeIdentifiers(columns).join(", ")})`
            : "";

        const options: string[] = [];
        if (verbose === true) options.push("VERBOSE");
        if (skipLocked === true) options.push("SKIP_LOCKED");
        const optionsClause =
          options.length > 0 ? `(${options.join(", ")}) ` : "";

        const sql = `ANALYZE ${optionsClause}${target}${columnClause}`;
        await adapter.executeQuery(sql);

        await sendProgress(progress, 2, 2, "ANALYZE complete");

        return {
          success: true,
          message: "ANALYZE completed",
          ...(table !== undefined && { table }),
          ...(table !== undefined && schema !== undefined && { schema }),
          ...(columns !== undefined && columns.length > 0 && { columns }),
          ...(verbose === true && {
            hint: "Verbose output written to PostgreSQL server logs",
          }),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_analyze" });
      }
    },
  };
}
