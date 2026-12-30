/**
 * PostgreSQL Performance Tools - Query Statistics
 *
 * pg_stat_statements, pg_stat_activity, and query plan stats tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import { redactPgSqlLiterals } from "../../../../utils/pg-sql-redactor.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { resolveTotalCount } from "./helpers.js";
import {
  StatStatementsSchemaBase,
  StatStatementsSchema,
  StatStatementsOutputSchema,
  StatActivitySchemaBase,
  StatActivitySchema,
  StatActivityOutputSchema,
  QueryPlanStatsSchemaBase,
  QueryPlanStatsSchema,
  QueryPlanStatsOutputSchema,
} from "../../schemas/index.js";
import { toNum } from "./helpers.js";
import { asNumber } from "../../../../utils/type-guards.js";
import { ValidationError } from "../../../../types/errors.js";

async function handleStatStatements(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = StatStatementsSchema.parse(params);
    const rawLimit = parsed.limit;
    const userLimit =
      rawLimit === undefined ? 10 : rawLimit === 0 ? null : rawLimit;
    const limit = userLimit === null ? 50 : Math.min(userLimit, 50);
    const rawOrderBy: unknown = parsed.orderBy;
    let orderBy = "total_time";
    if (typeof rawOrderBy === "string" && rawOrderBy !== "") {
      if (["total_time", "calls", "mean_time", "rows"].includes(rawOrderBy)) {
        orderBy = rawOrderBy;
      } else {
        throw new ValidationError(
          "Validation error: orderBy must be one of: total_time, calls, mean_time, rows",
        );
      }
    }

    const rawTruncate = parsed.truncateQuery;
    const truncateLen =
      rawTruncate === undefined ? 100 : rawTruncate === 0 ? null : rawTruncate;

    // [INVARIANT]: LEFT(query, 4352) provides the 4096-char max preview + 256-char lookahead so redactPgSqlLiterals() completes before formatSafeTruncatedQuery() slices.
    const result = await adapter.executeQuery(
      `SELECT LEFT(query, 4352) as query, calls, total_exec_time as total_time,
              mean_exec_time as mean_time, rows,
              shared_blks_hit, shared_blks_read
       FROM pg_stat_statements
       ORDER BY ${orderBy === "total_time" ? "total_exec_time" : orderBy} DESC
       LIMIT ${String(limit)}`,
    );
    const nonce = createResponseFenceNonce();
    const statements = (result.rows ?? []).map(
      (row: Record<string, unknown>) => {
        const { query, queryTruncated } = formatSafeTruncatedQuery(
          row["query"],
          truncateLen,
          nonce,
        );
        return {
          ...row,
          query,
          queryTruncated,
          calls: toNum(row["calls"]),
          rows: toNum(row["rows"]),
          shared_blks_hit: toNum(row["shared_blks_hit"]),
          shared_blks_read: toNum(row["shared_blks_read"]),
        };
      },
    );

    const response: Record<string, unknown> = {
      success: true as const,
      statements,
      count: statements.length,
    };
    if (statements.length === limit) {
      const totalCount = await resolveTotalCount(
        adapter,
        undefined,
        `SELECT COUNT(*)::int as total FROM pg_stat_statements(false)`,
      );
      response["totalCount"] = totalCount;
      response["truncated"] = (totalCount ?? 0) > limit;
    } else {
      response["truncated"] = false;
      response["totalCount"] = statements.length;
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_stat_statements" });
  }
}

export function createStatStatementsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stat_statements",
    description:
      "Get query statistics from pg_stat_statements (requires extension).",
    group: "performance",
    inputSchema: StatStatementsSchemaBase,
    outputSchema: StatStatementsOutputSchema,
    annotations: readOnly("Query Statistics"),
    icons: getToolIcons("performance", readOnly("Query Statistics")),
    handler: (params: unknown, _context: RequestContext) =>
      handleStatStatements(adapter, params),
  };
}

// [INVARIANT]: Redact and sanitize before truncating, then fence last so nonce tags are never sliced.
function formatSafeTruncatedQuery(
  queryVal: unknown,
  truncateLen: number | null,
  nonce: string,
): { query: string; queryTruncated: boolean } {
  const raw = typeof queryVal === "string" ? queryVal : "";
  const redacted = raw === "" ? "" : sanitizeLogText(redactPgSqlLiterals(raw));
  const effectiveMax = truncateLen === null ? 4096 : Math.min(truncateLen, 4096);
  const queryTruncated = raw.length > effectiveMax || redacted.length > effectiveMax;
  const baseLimit = queryTruncated && effectiveMax === 4096 ? 4093 : effectiveMax;
  const base =
    redacted.length > baseLimit
      ? redacted.substring(0, baseLimit)
      : redacted;
  const truncatedQuery = queryTruncated ? base + "..." : base;
  const query =
    truncatedQuery === ""
      ? ""
      : fenceUntrustedContent(truncatedQuery, Math.max(4096, effectiveMax + 3), nonce);
  return { query, queryTruncated };
}

function formatActivityConnectionRow(
  row: Record<string, unknown>,
  truncateLen: number | null,
  nonce: string,
): Record<string, unknown> {
  const { query, queryTruncated } = formatSafeTruncatedQuery(
    row["query"],
    truncateLen,
    nonce,
  );
  const { bg_count: _bg, ...rest } = row;
  return {
    ...rest,
    ...(typeof row["usename"] === "string"
      ? { usename: fenceMetadataIdentifier(row["usename"], nonce) }
      : {}),
    ...(typeof row["datname"] === "string"
      ? { datname: fenceMetadataIdentifier(row["datname"], nonce) }
      : {}),
    query,
    queryTruncated,
  };
}

export function createStatActivityTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stat_activity",
    description: "Get currently running queries and connections.",
    group: "performance",
    inputSchema: StatActivitySchemaBase,
    outputSchema: StatActivityOutputSchema,
    annotations: readOnly("Activity Stats"),
    icons: getToolIcons("performance", readOnly("Activity Stats")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatActivitySchema.parse(params);
        const includeIdle = parsed.includeIdle === true;
        const idleClause = includeIdle ? "" : "AND state != 'idle'";

        const rawTruncate = parsed.truncateQuery;
        const truncateLen =
          rawTruncate === undefined
            ? 100
            : rawTruncate === 0
              ? null
              : rawTruncate;

        const rawLimit = parsed.limit;
        const userLimit =
          rawLimit === undefined ? 100 : rawLimit === 0 ? null : rawLimit;
        const limit = userLimit === null ? 100 : Math.min(userLimit, 100);

        const sql = `SELECT pid, usename, datname, client_addr, state,
                        query_start, state_change,
                        now() - query_start as duration,
                        LEFT(query, 4352) as query,
                        (SELECT COUNT(*)::int FROM pg_stat_activity WHERE pid != pg_backend_pid() AND backend_type != 'client backend') as bg_count
                        FROM pg_stat_activity
                        WHERE pid != pg_backend_pid()
                          AND backend_type = 'client backend'
                          ${idleClause}
                        ORDER BY query_start
                        LIMIT ${String(limit + 1)}`;

        // [INVARIANT]: LEFT(query, 4352) provides the 4096-char max preview + 256-char lookahead so redactPgSqlLiterals() completes before formatSafeTruncatedQuery() slices.
        const result = await adapter.executeQuery(sql);
        const allRows = result.rows ?? [];
        const truncated = allRows.length > limit;
        const slicedRows = truncated ? allRows.slice(0, limit) : allRows;

        const nonce = createResponseFenceNonce();
        const connections = slicedRows.map((row: Record<string, unknown>) =>
          formatActivityConnectionRow(row, truncateLen, nonce),
        );
        const bgCount =
          allRows.length > 0
            ? asNumber(allRows[0]?.["bg_count"])
            : asNumber(
                (
                  await adapter.executeQuery(
                    `SELECT COUNT(*)::int as count FROM pg_stat_activity WHERE pid != pg_backend_pid() AND backend_type != 'client backend'`,
                  )
                ).rows?.[0]?.["count"],
              );

        return {
          success: true as const,
          connections,
          count: connections.length,
          backgroundWorkers: bgCount,
          truncated,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_stat_activity" });
      }
    },
  };
}

async function handleQueryPlanStats(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = QueryPlanStatsSchema.parse(params);
    const rawLimit = parsed.limit;
    const userLimit =
      rawLimit === undefined ? 10 : rawLimit === 0 ? null : rawLimit;
    const limit = userLimit === null ? 50 : Math.min(userLimit, 50);
    const rawTruncate = parsed.truncateQuery;
    const truncateLen =
      rawTruncate === undefined ? 100 : rawTruncate === 0 ? null : rawTruncate;

    // [INVARIANT]: LEFT(query, 4352) provides the 4096-char max preview + 256-char lookahead so redactPgSqlLiterals() completes before formatSafeTruncatedQuery() slices.
    const result = await adapter.executeQuery(
      `SELECT LEFT(query, 4352) as query, calls, total_plan_time, mean_plan_time, total_exec_time,
              mean_exec_time, rows,
              CASE WHEN total_plan_time + total_exec_time > 0
                THEN round((100.0 * total_plan_time / (total_plan_time + total_exec_time))::numeric, 2)
                ELSE 0 END as plan_pct,
              shared_blks_hit, shared_blks_read,
              CASE WHEN shared_blks_hit + shared_blks_read > 0
                THEN round((100.0 * shared_blks_hit / (shared_blks_hit + shared_blks_read))::numeric, 2)
                ELSE 100 END as cache_hit_pct
       FROM pg_stat_statements
       ORDER BY total_plan_time + total_exec_time DESC
       LIMIT ${String(limit)}`,
    );
    const nonce = createResponseFenceNonce();
    const queryPlanStats = (result.rows ?? []).map(
      (row: Record<string, unknown>) => {
        const { query, queryTruncated } = formatSafeTruncatedQuery(
          row["query"],
          truncateLen,
          nonce,
        );
        return {
          query,
          queryTruncated,
          calls: toNum(row["calls"]),
          total_plan_time: row["total_plan_time"],
          mean_plan_time: row["mean_plan_time"],
          total_exec_time: row["total_exec_time"],
          mean_exec_time: row["mean_exec_time"],
          rows: toNum(row["rows"]),
          plan_pct: toNum(row["plan_pct"]),
          cache_hit_pct: toNum(row["cache_hit_pct"]),
          shared_blks_hit: toNum(row["shared_blks_hit"]),
          shared_blks_read: toNum(row["shared_blks_read"]),
        };
      },
    );
    const response: Record<string, unknown> = {
      success: true as const,
      queryPlanStats,
      count: queryPlanStats.length,
      hint: "High plan_pct indicates queries spending significant time in planning. Consider prepared statements.",
    };
    if (queryPlanStats.length === limit) {
      const totalCount = await resolveTotalCount(
        adapter,
        undefined,
        `SELECT COUNT(*)::int as total FROM pg_stat_statements(false)`,
      );
      response["totalCount"] = totalCount;
      response["truncated"] = (totalCount ?? 0) > limit;
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_query_plan_stats" });
  }
}

export function createQueryPlanStatsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_query_plan_stats",
    description:
      "Get query plan statistics showing planning time vs execution time (requires pg_stat_statements).",
    group: "performance",
    inputSchema: QueryPlanStatsSchemaBase,
    outputSchema: QueryPlanStatsOutputSchema,
    annotations: readOnly("Query Plan Stats"),
    icons: getToolIcons("performance", readOnly("Query Plan Stats")),
    handler: (params: unknown, _context: RequestContext) =>
      handleQueryPlanStats(adapter, params),
  };
}
