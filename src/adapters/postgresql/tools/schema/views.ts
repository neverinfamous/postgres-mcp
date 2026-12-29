/**
 * PostgreSQL Schema Tools - Views
 *
 * Listing, creating, and dropping views.
 * 3 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
  ErrorResponse,
} from "../../../../types/index.js";
import { readOnly, write, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { classifySqlForRead } from "../../../../utils/pg-sql-classifier.js";
import { formatHandlerErrorResponse, getPgSqlState } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/errors.js";
import { logger } from "../../../../utils/logger.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { assertSchemaExists, resolveCatalogLimit } from "./catalog-helpers.js";
import {
  appendViewExcludeConditions,
  buildViewCheckOptionClause,
  normalizeOptionalSchema,
  resolveViewScanCap,
  stripTrailingViewSemicolons,
  truncateViewDefinitions,
} from "./views-helpers.js";
import {
  CreateViewSchemaBase,
  CreateViewSchema,
  DropViewSchemaBase,
  DropViewSchema,
  ListViewsSchemaBase,
  ListViewsSchema,
  ListViewsOutputSchema,
  CreateViewOutputSchema,
  DropViewOutputSchema,
} from "../../schemas/index.js";

async function handleListViews(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = ListViewsSchema.parse(params ?? {});
    const normalizedSchema = normalizeOptionalSchema(parsed.schema);
    const queryParams: unknown[] = [];

    const conditions: string[] = [
      `c.relkind ${parsed.includeMaterialized !== false ? "IN ('v', 'm')" : "= 'v'"}`,
      "n.nspname NOT IN ('pg_catalog', 'information_schema')",
    ];
    if (normalizedSchema !== undefined) {
      queryParams.push(normalizedSchema);
      conditions.push(`n.nspname = $${String(queryParams.length)}`);
    }
    if (Array.isArray(parsed.exclude) && parsed.exclude.length > 0) {
      appendViewExcludeConditions(parsed.exclude, queryParams, conditions);
    }
    const truncateLimit = parsed.truncateDefinition ?? 100;
    const limitVal = resolveCatalogLimit(parsed.limit);
    const { scanCap } = resolveViewScanCap(truncateLimit);
    const limitClause = `LIMIT ${String(limitVal + 1)}`;
    const sql = `WITH page AS (
      SELECT c.oid, n.nspname as schema, c.relname as name, c.relkind, COUNT(*) OVER()::int as total_count, BOOL_OR(c.relkind = 'm') OVER() as has_mat_views
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${conditions.join(" AND ")} ORDER BY n.nspname, c.relname ${limitClause}
    )
    SELECT schema, name,
      CASE relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized_view' END as type,
      LEFT(TRIM(pg_get_viewdef(oid, true)), ${String(scanCap + 1)}) as definition, total_count, has_mat_views
      FROM page ORDER BY schema, name`;
    const result = queryParams.length > 0 ? await adapter.executeQuery(sql, queryParams) : await adapter.executeQuery(sql);
    const rawViews = result.rows ?? [];
    if (rawViews.length === 0 && normalizedSchema !== undefined) {
      await assertSchemaExists(adapter, normalizedSchema);
    }
    const rawTotal = rawViews[0]?.["total_count"];
    const rawHasMatViews = rawViews[0]?.["has_mat_views"];
    const hasMore = limitVal > 0 && rawViews.length > limitVal;
    const truncated = truncateViewDefinitions(hasMore ? rawViews.slice(0, limitVal) : rawViews, truncateLimit);
    const views = truncated.views;
    const response: Record<string, unknown> = {
      views,
      count: views.length,
      hasMatViews:
        typeof rawHasMatViews === "boolean"
          ? rawHasMatViews
          : views.some((v) => v["type"] === "materialized_view"),
      truncated: hasMore,
      ...(truncated.truncatedCount > 0 && { truncatedDefinitions: truncated.truncatedCount }),
      ...(hasMore && {
        totalCount: typeof rawTotal === "number" ? rawTotal : Number(rawTotal ?? views.length),
        note: limitVal < 10_000
          ? `Results limited to ${String(limitVal)}. Increase 'limit' (max 10000) for more.`
          : `Results capped at maximum limit of 10000 views.`,
      }),
    };
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_list_views" });
  }
}

export function createListViewsTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_list_views",
    description: "List all views and materialized views.",
    group: "schema",
    inputSchema: ListViewsSchemaBase,
    outputSchema: ListViewsOutputSchema,
    annotations: readOnly("List Views"),
    icons: getToolIcons("schema", readOnly("List Views")),
    handler: (params: unknown, _context: RequestContext) =>
      handleListViews(adapter, params),
  };
}

// [INVARIANT]: Fail closed when adapter lacks transaction methods; non-atomic DROP+CREATE risks permanent view loss on CREATE failure.
async function recreateViewAtomically(
  adapter: PostgresAdapter,
  schemaPrefix: string,
  viewName: string,
  cleanedQuery: string,
  checkClause: string,
): Promise<void> {
  const dropSql = `DROP VIEW IF EXISTS ${schemaPrefix}${viewName}`;
  const retrySql = `CREATE VIEW ${schemaPrefix}${viewName} AS ${cleanedQuery}${checkClause}`;
  if (
    typeof adapter.beginTransaction !== "function" ||
    typeof adapter.getTransactionConnection !== "function" ||
    typeof adapter.executeOnConnection !== "function" ||
    typeof adapter.commitTransaction !== "function" ||
    typeof adapter.rollbackTransaction !== "function"
  ) {
    throw new ValidationError(
      "Cannot replace view atomically because transaction methods are unavailable on the database adapter.",
    );
  }
  const txId = await adapter.beginTransaction();
  let commitAttempted = false;
  try {
    const client = adapter.getTransactionConnection(txId);
    if (!client) {
      throw new Error(`Failed to acquire transaction connection for ${txId}`);
    }
    await adapter.executeOnConnection(client, dropSql);
    await adapter.executeOnConnection(client, retrySql);
    commitAttempted = true;
    await adapter.commitTransaction(txId);
  } catch (txErr: unknown) {
    if (!commitAttempted) {
      await adapter.rollbackTransaction(txId).catch((rollbackErr: unknown) => {
        const msg =
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        logger.warning(
          `Failed to roll back view replacement transaction ${sanitizeLogText(txId)}: ${sanitizeLogText(msg)}`,
        );
      });
    }
    throw txErr;
  }
}

async function handleCreateView(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const { name, schema, query, materialized, orReplace, checkOption } =
      CreateViewSchema.parse(params);

    const normalizedSchema = normalizeOptionalSchema(schema);
    const schemaName = normalizedSchema ?? "public";

    if (orReplace === true && materialized === true) {
      throw new ValidationError(
        "orReplace is not supported for materialized views in PostgreSQL. Drop and recreate it with pg_drop_view and pg_create_view, or run REFRESH MATERIALIZED VIEW via pg_write_query.",
      );
    }

    const schemaPrefix = `${sanitizeIdentifier(schemaName)}.`;
    const replaceClause = orReplace && !materialized ? "OR REPLACE " : "";
    const matClause = materialized ? "MATERIALIZED " : "";
    const viewName = sanitizeIdentifier(name);

    // [BOUNDARY]: Enforce read-only SQL before interpolating user query into CREATE VIEW DDL.
    classifySqlForRead(query);
    const cleanedQuery = stripTrailingViewSemicolons(query);
    const checkClause = buildViewCheckOptionClause(checkOption, materialized);

    let alreadyExists: boolean | undefined;
    if (orReplace === true) {
      const existsResult = await adapter.executeQuery(
        `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = $1 AND n.nspname = $2 AND c.relname = $3`,
        ["v", schemaName, name],
      );
      alreadyExists = (existsResult.rows?.length ?? 0) > 0;
    }

    const sql = `CREATE ${replaceClause}${matClause}VIEW ${schemaPrefix}${viewName} AS ${cleanedQuery}${checkClause}`;
    try {
      await adapter.executeQuery(sql);
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (
        orReplace &&
        !materialized &&
        (errMsg.includes("cannot drop columns from view") ||
          errMsg.includes("cannot change data type of view column") ||
          getPgSqlState(error) === "42P16")
      ) {
        try {
          await recreateViewAtomically(adapter, schemaPrefix, viewName, cleanedQuery, checkClause);
        } catch (retryError: unknown) {
          return formatHandlerErrorResponse(retryError, {
            tool: "pg_create_view",
            ...(getPgSqlState(retryError) !== "42P01" && { objectType: "view" }),
            ...(normalizedSchema !== undefined && { schema: normalizedSchema }),
          });
        }
      } else {
        return formatHandlerErrorResponse(error, {
          tool: "pg_create_view",
          ...(getPgSqlState(error) !== "42P01" && { objectType: "view" }),
          ...(normalizedSchema !== undefined && { schema: normalizedSchema }),
        });
      }
    }

    const result: Record<string, unknown> = {
      success: true,
      view: `${schemaName}.${name}`,
      materialized: Boolean(materialized),
    };
    if (alreadyExists !== undefined) {
      result["alreadyExists"] = alreadyExists;
    }
    return result;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_create_view" });
  }
}

export function createCreateViewTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_create_view",
    description: "Create a view or materialized view.",
    group: "schema",
    inputSchema: CreateViewSchemaBase,
    outputSchema: CreateViewOutputSchema,
    annotations: write("Create View"),
    icons: getToolIcons("schema", write("Create View")),
    handler: (params: unknown, _context: RequestContext) =>
      handleCreateView(adapter, params),
  };
}

export function createDropViewTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_drop_view",
    description:
      "Drop a view or materialized view. Supports IF EXISTS and CASCADE options.",
    group: "schema",
    inputSchema: DropViewSchemaBase,
    outputSchema: DropViewOutputSchema,
    annotations: destructive("Drop View"),
    icons: getToolIcons("schema", destructive("Drop View")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const {
          name: rawName,
          schema,
          materialized,
          ifExists,
          cascade,
        } = DropViewSchema.parse(params);
        const name = rawName ?? "";

        const normalizedSchema = normalizeOptionalSchema(schema);
        const schemaName = normalizedSchema ?? "public";
        const qualifiedView = sanitizeTableName(name, schemaName);

        const relkind = materialized === true ? "m" : "v";
        const existsResult = await adapter.executeQuery(
          `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = $1 AND n.nspname = $2 AND c.relname = $3`,
          [relkind, schemaName, name],
        );
        const existed = (existsResult.rows?.length ?? 0) > 0;

        const matClause = materialized === true ? "MATERIALIZED " : "";
        const ifExistsClause = ifExists === true ? "IF EXISTS " : "";
        const cascadeClause = cascade === true ? " CASCADE" : "";

        const sql = `DROP ${matClause}VIEW ${ifExistsClause}${qualifiedView}${cascadeClause}`;
        try {
          await adapter.executeQuery(sql);
        } catch (error: unknown) {
          return formatHandlerErrorResponse(error, {
            tool: "pg_drop_view",
            objectType: "view",
            ...(normalizedSchema !== undefined && { schema: normalizedSchema }),
          });
        }
        return {
          success: true,
          view: `${schemaName}.${name}`,
          materialized: materialized ?? false,
          existed,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_drop_view" });
      }
    },
  };
}
