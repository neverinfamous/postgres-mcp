/**
 * PostgreSQL pg_stat_kcache - Query Analysis Tools
 *
 * Query stats, top CPU, and top I/O tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { z } from "zod";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  KcacheQueryStatsSchema,
  KcacheTopCpuSchema,
  KcacheTopIoSchema,
  KcacheQueryStatsOutputSchema,
  KcacheTopCpuOutputSchema,
  KcacheTopIoOutputSchema,
} from "../../schemas/index.js";
import {
  fenceKcacheQueryPreviewRows,
  getKcacheColumnNames,
} from "./helpers.js";

const VALID_ORDER_BY: readonly string[] = [
  "total_time",
  "cpu_time",
  "reads",
  "writes",
];

const VALID_IO_TYPES: readonly string[] = [
  "read",
  "write",
  "reads",
  "writes",
  "both",
];

function compactZeroRows(
  rows: Record<string, unknown>[],
  compact: boolean,
): Record<string, unknown>[] {
  if (!compact) return rows;
  return rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (value !== 0 && value !== "0" && value !== "0 bytes") {
        obj[key] = value;
      }
    }
    return obj;
  });
}

function resolvePreviewLength(raw: number | undefined): number {
  return raw === 0 ? 10000 : Math.min(raw ?? 100, 500);
}

function buildQueryStatsFilters(parsed: {
  dbname?: string | undefined;
  username?: string | undefined;
  minCalls?: number | undefined;
}): { joinClause: string; whereClause: string; queryParams: unknown[] } {
  const conditions: string[] = [];
  const queryParams: unknown[] = [];
  let paramIndex = 1;
  let joinClause = `
    JOIN pg_stat_kcache() k ON s.queryid = k.queryid
      AND s.userid = k.userid
      AND s.dbid = k.dbid`;

  if (parsed.dbname !== undefined) {
    joinClause += `\n    JOIN pg_database d ON s.dbid = d.oid`;
    conditions.push(`d.datname = $${String(paramIndex++)}`);
    queryParams.push(parsed.dbname);
  }
  if (parsed.username !== undefined) {
    joinClause += `\n    JOIN pg_roles r ON s.userid = r.oid`;
    conditions.push(`r.rolname = $${String(paramIndex++)}`);
    queryParams.push(parsed.username);
  }
  if (parsed.minCalls !== undefined) {
    conditions.push(`s.calls >= $${String(paramIndex)}`);
    queryParams.push(parsed.minCalls);
  }

  return {
    joinClause,
    whereClause:
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
    queryParams,
  };
}

function validateKcacheQueryBounds(parsed: {
  limit?: number | undefined;
  queryPreviewLength?: number | undefined;
}): void {
  if (
    parsed.limit !== undefined &&
    (!Number.isSafeInteger(parsed.limit) || parsed.limit < 1)
  ) {
    throw new ValidationError("limit must be a safe integer >= 1");
  }
  if (
    parsed.queryPreviewLength !== undefined &&
    (!Number.isSafeInteger(parsed.queryPreviewLength) ||
      parsed.queryPreviewLength < 0)
  ) {
    throw new ValidationError(
      "queryPreviewLength must be a non-negative safe integer",
    );
  }
}

const KcacheQueryStatsInputSchema = z.object({
  limit: z.preprocess(coerceStrictNumber, z.number().optional()),
  dbname: z.string().optional(),
  username: z.string().optional(),
  orderBy: z.string().optional(),
  minCalls: z.preprocess(
    coerceStrictNumber,
    z
      .number()
      .int()
      .min(0)
      .refine(Number.isSafeInteger, {
        error: "minCalls must be a non-negative safe integer",
      })
      .optional(),
  ),
  queryPreviewLength: z.preprocess(coerceStrictNumber, z.number().optional()),
  compact: z.boolean().optional(),
});

async function handleKcacheQueryStats(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = KcacheQueryStatsInputSchema.parse(params ?? {});

    validateKcacheQueryBounds(parsed);
    if (parsed.orderBy !== undefined && !VALID_ORDER_BY.includes(parsed.orderBy)) {
      throw new ValidationError(
        `Invalid orderBy value "${parsed.orderBy}". Valid options: ${VALID_ORDER_BY.join(", ")}`,
        { validOptions: VALID_ORDER_BY },
      );
    }

    const cols = await getKcacheColumnNames(adapter);
    const effectiveLimit = Math.min(parsed.limit ?? 5, 100);
    const previewLen = resolvePreviewLength(parsed.queryPreviewLength);
    const orderColumn =
      parsed.orderBy === "cpu_time"
        ? `(k.${cols.userTime} + k.${cols.systemTime})`
        : parsed.orderBy === "reads"
          ? `k.${cols.reads}`
          : parsed.orderBy === "writes"
            ? `k.${cols.writes}`
            : "s.total_exec_time";

    const { joinClause, whereClause, queryParams } =
      buildQueryStatsFilters(parsed);

    const sql = `
      SELECT s.queryid, LEFT(s.query, ${String(previewLen)}) as query_preview,
             s.calls, s.total_exec_time as total_time_ms, s.mean_exec_time as mean_time_ms,
             k.${cols.userTime} as user_time, k.${cols.systemTime} as system_time,
             (k.${cols.userTime} + k.${cols.systemTime}) as total_cpu_time,
             k.${cols.reads}::float8 as read_bytes, k.${cols.writes}::float8 as write_bytes,
             pg_size_pretty(k.${cols.reads}::bigint) as reads_pretty,
             pg_size_pretty(k.${cols.writes}::bigint) as writes_pretty,
             k.${cols.minflts} as minor_page_faults, k.${cols.majflts} as major_page_faults,
             COUNT(*) OVER () as _total_count
      FROM pg_stat_statements s ${joinClause} ${whereClause}
      ORDER BY ${orderColumn} DESC LIMIT ${String(effectiveLimit)}`;

    const result = await adapter.executeQuery(sql, queryParams);
    const rowsWithTotal = result.rows ?? [];
    const totalCount =
      rowsWithTotal.length > 0
        ? Number(rowsWithTotal[0]?.["_total_count"] ?? rowsWithTotal.length)
        : 0;
    const rawQueries = fenceKcacheQueryPreviewRows(
      rowsWithTotal.map(({ _total_count, ...rest }) => rest),
    );
    const effectiveTotalCount = Math.max(totalCount, rawQueries.length);
    return {
      success: true,
      queries: compactZeroRows(rawQueries, parsed.compact ?? true),
      count: rawQueries.length,
      orderBy: parsed.orderBy ?? "total_time",
      truncated: rawQueries.length < effectiveTotalCount,
      totalCount: effectiveTotalCount,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_kcache_query_stats" });
  }
}

export function createKcacheQueryStatsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_kcache_query_stats",
    description: `Get query statistics with OS-level CPU and I/O metrics.
Joins pg_stat_statements with pg_stat_kcache to show what SQL did AND what system resources it consumed.

orderBy options: 'total_time' (default), 'cpu_time', 'reads', 'writes'. Use minCalls parameter to filter by call count.`,
    group: "kcache",
    inputSchema: KcacheQueryStatsSchema,
    outputSchema: KcacheQueryStatsOutputSchema,
    annotations: readOnly("Kcache Query Stats"),
    icons: getToolIcons("kcache", readOnly("Kcache Query Stats")),
    handler: (params: unknown, _context: RequestContext) =>
      handleKcacheQueryStats(adapter, params),
  };
}

const KcacheTopCpuInputSchema = z.object({
  limit: z.preprocess(coerceStrictNumber, z.number().optional()),
  queryPreviewLength: z.preprocess(coerceStrictNumber, z.number().optional()),
  compact: z.boolean().optional(),
});

const KcacheTopIoInputSchema = z.object({
  type: z.string().optional(),
  limit: z.preprocess(coerceStrictNumber, z.number().optional()),
  queryPreviewLength: z.preprocess(coerceStrictNumber, z.number().optional()),
  compact: z.boolean().optional(),
});

async function handleKcacheTopCpu(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = KcacheTopCpuInputSchema.parse(params ?? {});
    validateKcacheQueryBounds(parsed);

    const effectiveLimit = Math.min(parsed.limit ?? 5, 100);
    const previewLen = resolvePreviewLength(parsed.queryPreviewLength);
    const cols = await getKcacheColumnNames(adapter);
    const sql = `
      SELECT s.queryid, LEFT(s.query, ${String(previewLen)}) as query_preview,
             s.calls, k.${cols.userTime} as user_time, k.${cols.systemTime} as system_time,
             (k.${cols.userTime} + k.${cols.systemTime}) as total_cpu_time,
             CASE WHEN (k.${cols.userTime} + k.${cols.systemTime}) > 0
                  THEN ROUND((k.${cols.userTime} / (k.${cols.userTime} + k.${cols.systemTime}) * 100)::numeric, 2)::float8
                  ELSE 0 END as user_cpu_percent,
             s.total_exec_time as total_time_ms,
             CASE WHEN s.total_exec_time > 0
                  THEN ROUND(((k.${cols.userTime} + k.${cols.systemTime}) / s.total_exec_time * 100)::numeric, 2)::float8
                  ELSE 0 END as cpu_time_percent,
             COUNT(*) OVER () as _total_count
      FROM pg_stat_statements s
      JOIN pg_stat_kcache() k ON s.queryid = k.queryid AND s.userid = k.userid AND s.dbid = k.dbid
      WHERE (k.${cols.userTime} + k.${cols.systemTime}) > 0
      ORDER BY (k.${cols.userTime} + k.${cols.systemTime}) DESC LIMIT ${String(effectiveLimit)}`;

    const result = await adapter.executeQuery(sql);
    const rowsWithTotal = result.rows ?? [];
    const totalCount =
      rowsWithTotal.length > 0
        ? Number(rowsWithTotal[0]?.["_total_count"] ?? rowsWithTotal.length)
        : 0;
    const rawQueries = fenceKcacheQueryPreviewRows(
      rowsWithTotal.map(({ _total_count, ...rest }) => rest),
    );
    const effectiveTotalCount = Math.max(totalCount, rawQueries.length);
    return {
      success: true,
      queries: compactZeroRows(rawQueries, parsed.compact ?? true),
      count: rawQueries.length,
      description: "Queries ranked by total CPU time (user + system)",
      truncated: rawQueries.length < effectiveTotalCount,
      totalCount: effectiveTotalCount,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_kcache_top_cpu" });
  }
}

export function createKcacheTopCpuTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_kcache_top_cpu",
    description: `Get top CPU-consuming queries. Shows which queries spend the most time
in user CPU (application code) vs system CPU (kernel operations).`,
    group: "kcache",
    inputSchema: KcacheTopCpuSchema,
    outputSchema: KcacheTopCpuOutputSchema,
    annotations: readOnly("Kcache Top CPU"),
    icons: getToolIcons("kcache", readOnly("Kcache Top CPU")),
    handler: (params: unknown, _context: RequestContext) =>
      handleKcacheTopCpu(adapter, params),
  };
}

async function handleKcacheTopIo(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const obj = isRecord(params) ? params : {};
    const preprocessed =
      obj["ioType"] !== undefined && obj["type"] === undefined
        ? { ...obj, type: obj["ioType"] }
        : obj;
    const parsed = KcacheTopIoInputSchema.parse(preprocessed);

    let ioType = parsed.type ?? "both";
    if (ioType === "read") ioType = "reads";
    if (ioType === "write") ioType = "writes";
    if (!VALID_IO_TYPES.includes(ioType)) {
      throw new ValidationError(
        `Invalid type/ioType value "${ioType}". Valid options: ${VALID_IO_TYPES.join(", ")}`,
        { validOptions: VALID_IO_TYPES },
      );
    }
    validateKcacheQueryBounds(parsed);

    const effectiveLimit = Math.min(parsed.limit ?? 5, 100);
    const previewLen = resolvePreviewLength(parsed.queryPreviewLength);
    const cols = await getKcacheColumnNames(adapter);
    const orderColumn =
      ioType === "reads"
        ? `k.${cols.reads}`
        : ioType === "writes"
          ? `k.${cols.writes}`
          : `(k.${cols.reads} + k.${cols.writes})`;
    const ioFilter =
      ioType === "reads"
        ? `k.${cols.reads} > 0`
        : ioType === "writes"
          ? `k.${cols.writes} > 0`
          : `(k.${cols.reads} + k.${cols.writes}) > 0`;

    const sql = `
      SELECT s.queryid, LEFT(s.query, ${String(previewLen)}) as query_preview,
             s.calls, k.${cols.reads}::float8 as read_bytes, k.${cols.writes}::float8 as write_bytes,
             (k.${cols.reads} + k.${cols.writes})::float8 as total_io_bytes,
             pg_size_pretty(k.${cols.reads}::bigint) as reads_pretty,
             pg_size_pretty(k.${cols.writes}::bigint) as writes_pretty,
             s.total_exec_time as total_time_ms,
             COUNT(*) OVER () as _total_count
      FROM pg_stat_statements s
      JOIN pg_stat_kcache() k ON s.queryid = k.queryid AND s.userid = k.userid AND s.dbid = k.dbid
      WHERE ${ioFilter}
      ORDER BY ${orderColumn} DESC LIMIT ${String(effectiveLimit)}`;

    const result = await adapter.executeQuery(sql);
    const rowsWithTotal = result.rows ?? [];
    const totalCount =
      rowsWithTotal.length > 0
        ? Number(rowsWithTotal[0]?.["_total_count"] ?? rowsWithTotal.length)
        : 0;
    const rawQueries = fenceKcacheQueryPreviewRows(
      rowsWithTotal.map(({ _total_count, ...rest }) => rest),
    );
    const effectiveTotalCount = Math.max(totalCount, rawQueries.length);
    return {
      success: true,
      queries: compactZeroRows(rawQueries, parsed.compact ?? true),
      count: rawQueries.length,
      ioType,
      description: `Queries ranked by ${ioType === "both" ? "total I/O" : ioType}`,
      truncated: rawQueries.length < effectiveTotalCount,
      totalCount: effectiveTotalCount,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_kcache_top_io" });
  }
}

export function createKcacheTopIoTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_kcache_top_io",
    description: `Get top I/O-consuming queries. Shows filesystem-level reads and writes,
which represent actual disk access (not just shared buffer hits).`,
    group: "kcache",
    inputSchema: KcacheTopIoSchema,
    outputSchema: KcacheTopIoOutputSchema,
    annotations: readOnly("Kcache Top IO"),
    icons: getToolIcons("kcache", readOnly("Kcache Top IO")),
    handler: (params: unknown, _context: RequestContext) =>
      handleKcacheTopIo(adapter, params),
  };
}
