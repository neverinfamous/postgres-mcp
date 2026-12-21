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
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import {
  CreateViewSchemaBase,
  CreateViewSchema,
  DropViewSchemaBase,
  DropViewSchema,
  ListViewsSchemaBase,
  ListViewsSchema,
  // Output schemas
  ListViewsOutputSchema,
  CreateViewOutputSchema,
  DropViewOutputSchema,
} from "../../schemas/index.js";

// =============================================================================
// pg_list_views
// =============================================================================

const VIEW_EXTENSION_ALIASES: Record<string, string> = {
  pgvector: "vector",
  partman: "pg_partman",
  fuzzymatch: "fuzzystrmatch",
  fuzzy: "fuzzystrmatch",
};

function appendViewExcludeConditions(
  exclude: readonly unknown[],
  queryParams: unknown[],
  conditions: string[],
): void {
  const normalizedExclude = exclude.flatMap((s: unknown) => {
    const str = String(s);
    const alias = Object.hasOwn(VIEW_EXTENSION_ALIASES, str)
      ? VIEW_EXTENSION_ALIASES[str]
      : undefined;
    return alias !== undefined && alias !== str ? [str, alias] : [str];
  });
  const uniqueExclude = [...new Set(normalizedExclude)];
  queryParams.push(uniqueExclude);
  const param = `$${String(queryParams.length)}`;
  conditions.push(`NOT (n.nspname = ANY(${param}::text[]))`);
  conditions.push(`NOT EXISTS (
                      SELECT 1 FROM pg_depend d
                      JOIN pg_extension e ON d.refobjid = e.oid
                      WHERE d.objid = c.oid
                      AND d.classid = 'pg_class'::regclass
                      AND d.refclassid = 'pg_extension'::regclass
                      AND d.deptype = 'e'
                      AND e.extname = ANY(${param}::text[])
                  )`);
}

const MAX_VIEW_DEF_CHARS = 4096;

function truncateViewDefinitions(
  views: Record<string, unknown>[],
  truncateLimit: number,
): { views: Record<string, unknown>[]; truncatedCount: number } {
  let truncatedCount = 0;
  const effectiveLimit =
    truncateLimit > 0
      ? Math.min(truncateLimit, MAX_VIEW_DEF_CHARS)
      : MAX_VIEW_DEF_CHARS;
  const scanCap = Math.min(Math.max(effectiveLimit * 2, 512), 16_384);
  const updated = views.map((v) => {
    const { total_count: _tc, ...next } = v;
    if (typeof v["schema"] === "string") {
      next["schema"] = fenceMetadataIdentifier(v["schema"]);
    }
    if (typeof v["name"] === "string") {
      next["name"] = fenceMetadataIdentifier(v["name"]);
    }
    const def = v["definition"];
    if (typeof def === "string") {
      // Bound input before full regex/literal redaction while leaving margin for literal masking
      const bounded = def.length > scanCap ? def.slice(0, scanCap) : def;
      const redacted = redactPgSqlLiterals(sanitizeLogText(bounded));
      const isTruncated = def.length > scanCap || redacted.length > effectiveLimit;
      if (isTruncated) {
        truncatedCount++;
        next["definitionTruncated"] = true;
      }
      next["definition"] = fenceUntrustedContent(redacted, effectiveLimit);
    }
    return next;
  });
  return { views: updated, truncatedCount };
}

async function assertViewSchemaExists(
  adapter: PostgresAdapter,
  schema: string,
): Promise<void> {
  const schemaCheck = await adapter.executeQuery(
    `SELECT 1 FROM pg_namespace WHERE nspname = $1`,
    [schema],
  );
  if ((schemaCheck.rows?.length ?? 0) === 0) {
    throw new ValidationError(
      `Schema '${sanitizeLogText(schema)}' does not exist. Use pg_list_schemas to see available schemas.`,
    );
  }
}

async function handleListViews(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = ListViewsSchema.parse(params ?? {});
    const queryParams: unknown[] = [];

    const conditions: string[] = [
      `c.relkind ${parsed.includeMaterialized !== false ? "IN ('v', 'm')" : "= 'v'"}`,
      "n.nspname NOT IN ('pg_catalog', 'information_schema')",
    ];
    if (typeof parsed.schema === "string" && parsed.schema !== "") {
      queryParams.push(parsed.schema);
      conditions.push(`n.nspname = $${String(queryParams.length)}`);
    }
    if (Array.isArray(parsed.exclude) && parsed.exclude.length > 0) {
      appendViewExcludeConditions(parsed.exclude, queryParams, conditions);
    }
    const rawTruncate = parsed.truncateDefinition ?? 100;
    if (typeof rawTruncate !== "number" || !Number.isSafeInteger(rawTruncate) || rawTruncate < 0 || rawTruncate > 1_000_000) {
      throw new ValidationError("truncateDefinition must be a non-negative safe integer up to 1000000");
    }
    const truncateLimit = rawTruncate;
    const rawLimit = parsed.limit ?? 50;
    if (!Number.isSafeInteger(rawLimit) || rawLimit < 0 || rawLimit > 10_000) {
      throw new ValidationError("limit must be a non-negative safe integer up to 10000");
    }
    const limitVal = rawLimit === 0 ? 10_000 : rawLimit;
    const effectiveLimit =
      truncateLimit > 0
        ? Math.min(truncateLimit, MAX_VIEW_DEF_CHARS)
        : MAX_VIEW_DEF_CHARS;
    const scanCap = Math.min(Math.max(effectiveLimit * 2, 512), 16_384);
    const limitClause = `LIMIT ${String(limitVal + 1)}`;
    const sql = `WITH page AS (
      SELECT c.oid, n.nspname as schema, c.relname as name, c.relkind, COUNT(*) OVER()::int as total_count
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${conditions.join(" AND ")} ORDER BY n.nspname, c.relname ${limitClause}
    )
    SELECT schema, name,
      CASE relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized_view' END as type,
      LEFT(TRIM(pg_get_viewdef(oid, true)), ${String(scanCap + 1)}) as definition, total_count
      FROM page ORDER BY schema, name`;
    const result = queryParams.length > 0 ? await adapter.executeQuery(sql, queryParams) : await adapter.executeQuery(sql);
    const rawViews = result.rows ?? [];
    if (
      rawViews.length === 0 &&
      typeof parsed.schema === "string" &&
      parsed.schema !== ""
    ) {
      await assertViewSchemaExists(adapter, parsed.schema);
    }
    const rawTotal = rawViews[0]?.["total_count"];
    const hasMore = limitVal > 0 && rawViews.length > limitVal;
    const truncated = truncateViewDefinitions(hasMore ? rawViews.slice(0, limitVal) : rawViews, truncateLimit);
    const views = truncated.views;
    const response: Record<string, unknown> = {
      views,
      count: views.length,
      hasMatViews: views.some((v) => v["type"] === "materialized_view"),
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

// =============================================================================
// pg_create_view
// =============================================================================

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
    typeof adapter.executeOnConnection !== "function"
  ) {
    await adapter.executeQuery(dropSql);
    await adapter.executeQuery(retrySql);
    return;
  }
  const txId = await adapter.beginTransaction();
  try {
    const client = adapter.getTransactionConnection(txId);
    if (!client) {
      throw new Error(`Failed to acquire transaction connection for ${txId}`);
    }
    await adapter.executeOnConnection(client, dropSql);
    await adapter.executeOnConnection(client, retrySql);
    await adapter.commitTransaction(txId);
  } catch (txErr: unknown) {
    await adapter.rollbackTransaction(txId).catch((rollbackErr: unknown) => {
      const msg =
        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      logger.warning(
        `Failed to roll back view replacement transaction ${sanitizeLogText(txId)}: ${sanitizeLogText(msg)}`,
      );
    });
    throw txErr;
  }
}

function skipQuotedToken(query: string, start: number, quote: string): number {
  const len = query.length;
  let i = start + 1;
  while (i < len) {
    if (query[i] !== quote) {
      i++;
      continue;
    }
    i++;
    if (query[i] === quote) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

/**
 * Strip trailing statement-terminating semicolons while skipping SQL comments,
 * quoted strings/identifiers, and whitespace so `WITH ... CHECK OPTION` is never
 * appended after a stray `;`.
 */
function stripTrailingViewSemicolons(query: string): string {
  const len = query.length;
  let lastNonSemiEnd = 0;
  let i = 0;
  while (i < len) {
    const ch = query[i];
    const next = query[i + 1];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ";") {
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && query[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (query[i] === "/" && query[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (query[i] === "*" && query[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipQuotedToken(query, i, ch);
      lastNonSemiEnd = i;
      continue;
    }
    i++;
    lastNonSemiEnd = i;
  }
  return query.slice(0, lastNonSemiEnd).trim();
}

async function handleCreateView(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const { name, schema, query, materialized, orReplace, checkOption } =
      CreateViewSchema.parse(params);

    const schemaName = schema ?? "public";

    let alreadyExists: boolean | undefined;
    if (orReplace === true) {
      const relkind = materialized === true ? "m" : "v";
      const existsResult = await adapter.executeQuery(
        `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = $1 AND n.nspname = $2 AND c.relname = $3`,
        [relkind, schemaName, name],
      );
      alreadyExists = (existsResult.rows?.length ?? 0) > 0;
    }

    const schemaPrefix = schema ? `${sanitizeIdentifier(schema)}.` : "";
    const replaceClause = orReplace && !materialized ? "OR REPLACE " : "";
    const matClause = materialized ? "MATERIALIZED " : "";
    const viewName = sanitizeIdentifier(name);

    classifySqlForRead(query);
    const cleanedQuery = stripTrailingViewSemicolons(query);

    let checkClause = "";
    if (checkOption && checkOption !== "none" && !materialized) {
      const normalizedCheck = checkOption.trim().toUpperCase();
      if (normalizedCheck !== "CASCADED" && normalizedCheck !== "LOCAL") {
        throw new ValidationError(
          `Invalid checkOption "${sanitizeLogText(checkOption)}". Allowed: none, local, cascaded`,
        );
      }
      // [INVARIANT]: Leading newline prevents a trailing `--` comment in `query` from commenting out CHECK OPTION.
      checkClause = `\nWITH ${normalizedCheck} CHECK OPTION`;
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
            objectType: "view",
            ...(schema !== undefined && { schema }),
          });
        }
      } else {
        return formatHandlerErrorResponse(error, {
          tool: "pg_create_view",
          objectType: "view",
          ...(schema !== undefined && { schema }),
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

// =============================================================================
// pg_drop_view
// =============================================================================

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

        const schemaName = schema ?? "public";

        // Check if view exists before dropping (for accurate response)
        const relkind = materialized === true ? "m" : "v";
        const existsResult = await adapter.executeQuery(
          `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = $1 AND n.nspname = $2 AND c.relname = $3`,
          [relkind, schemaName, name],
        );
        const existed = (existsResult.rows?.length ?? 0) > 0;

        const qualifiedView = sanitizeTableName(name, schemaName);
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
            ...(schema !== undefined && { schema }),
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
