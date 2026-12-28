/**
 * PostgreSQL Statistics Tools - Random Sampling
 *
 * Get a random sample of rows using various sampling methods.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import { ValidationError } from "../../../../types/errors.js";
import { sanitizeIdentifiers } from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { validateTableExists } from "./math-utils.js";
import {
  StatsSamplingSchemaBase,
  StatsSamplingSchema,
  SamplingOutputSchema,
} from "../../schemas/index.js";

const DEFAULT_TABLESAMPLE_LIMIT = 100;
const MAX_SAMPLE_SIZE = 10_000;

function buildSamplingQuery(
  schemaPrefix: string,
  table: string,
  columns: string,
  whereClause: string,
  samplingMethod: string,
  sampleSize: number | undefined,
  percentage: number | undefined,
): { sql: string; note?: string } {
  if (sampleSize !== undefined) {
    if (
      !Number.isSafeInteger(sampleSize) ||
      sampleSize <= 0 ||
      sampleSize > MAX_SAMPLE_SIZE
    ) {
      throw new ValidationError(
        `Parameter 'sampleSize' must be an integer between 1 and ${String(MAX_SAMPLE_SIZE)}.`,
      );
    }
    const sql = `
      SELECT ${columns}
      FROM ${schemaPrefix}"${table}"
      ${whereClause}
      ORDER BY RANDOM()
      LIMIT ${String(sampleSize)}
    `;
    if (percentage !== undefined) {
      return {
        sql,
        note: `sampleSize (${String(sampleSize)}) takes precedence over percentage (${String(percentage)}%). Using ORDER BY RANDOM() LIMIT for exact row count.`,
      };
    }
    if (samplingMethod !== "random") {
      return {
        sql,
        note: `Using ORDER BY RANDOM() LIMIT for exact ${String(sampleSize)} row count. TABLESAMPLE ${samplingMethod.toUpperCase()} is percentage-based and cannot guarantee exact counts.`,
      };
    }
    return { sql };
  }

  if (samplingMethod === "random") {
    const sql = `
      SELECT ${columns}
      FROM ${schemaPrefix}"${table}"
      ${whereClause}
      ORDER BY RANDOM()
      LIMIT 20
    `;
    if (percentage !== undefined) {
      return {
        sql,
        note: `percentage (${String(percentage)}%) is ignored for random method. Use method:'bernoulli' or method:'system' for percentage-based sampling, or use sampleSize for exact row count.`,
      };
    }
    return { sql };
  }

  const pct = percentage ?? 10;
  const sql = `
    SELECT ${columns}
    FROM ${schemaPrefix}"${table}"
    TABLESAMPLE ${samplingMethod.toUpperCase()}(${String(pct)})
    ${whereClause}
    LIMIT ${String(DEFAULT_TABLESAMPLE_LIMIT + 1)}
  `;
  const methodHint =
    samplingMethod === "system"
      ? " Consider using 'bernoulli' or 'random' method for more reliable results on small tables."
      : "";
  return {
    sql,
    note: `TABLESAMPLE ${samplingMethod.toUpperCase()}(${String(pct)}%) returns approximately ${String(pct)}% of rows. Actual count varies based on table size and sampling algorithm.${methodHint}`,
  };
}

function formatSamplingResponse(
  schemaName: string,
  table: string,
  samplingMethod: string,
  sampleSize: number | undefined,
  rawRows: unknown[],
  note: string | undefined,
): Record<string, unknown> {
  const needsTruncate =
    sampleSize === undefined &&
    samplingMethod !== "random" &&
    rawRows.length > DEFAULT_TABLESAMPLE_LIMIT;
  const rows = needsTruncate
    ? rawRows.slice(0, DEFAULT_TABLESAMPLE_LIMIT)
    : rawRows;
  const response: {
    success: boolean;
    table: string;
    method: string;
    sampleSize: number;
    rows: unknown[];
    truncated?: boolean;
    note?: string;
  } = {
    success: true,
    table: `${schemaName}.${table}`,
    method: samplingMethod,
    sampleSize: rows.length,
    rows,
  };
  if (needsTruncate) {
    response.truncated = true;
  }
  if (note !== undefined) response.note = note;
  if (sampleSize !== undefined && rows.length < sampleSize) {
    const existing = response.note !== undefined ? response.note + " " : "";
    response.note =
      existing +
      `Requested ${String(sampleSize)} rows but only ${String(rows.length)} available.`;
  }
  return response;
}

function validateSamplingBounds(
  sampleSize: unknown,
  percentage: unknown,
): { sampleSize: number | undefined; percentage: number | undefined } {
  if (
    sampleSize !== undefined &&
    (typeof sampleSize !== "number" ||
      !Number.isSafeInteger(sampleSize) ||
      sampleSize <= 0)
  ) {
    throw new ValidationError("sampleSize must be a positive integer");
  }
  if (
    percentage !== undefined &&
    (typeof percentage !== "number" ||
      !Number.isFinite(percentage) ||
      percentage <= 0 ||
      percentage > 100)
  ) {
    throw new ValidationError(
      "percentage must be a finite number between 0 (exclusive) and 100",
    );
  }
  return { sampleSize, percentage };
}

async function handleStatsSampling(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const {
      table,
      method,
      sampleSize,
      percentage,
      schema,
      select,
      where,
      params: queryParams,
    } = StatsSamplingSchema.parse(params);
    const schemaName =
      schema !== undefined && schema.trim() !== "" ? schema : "public";
    // [INVARIANT]: validateTableExists enforces validateIdentifier on schema and table before quoted SQL interpolation in buildSamplingQuery.
    await validateTableExists(adapter, table, schemaName);

    const schemaPrefix = `"${schemaName}".`;
    const columns =
      select && select.length > 0
        ? sanitizeIdentifiers(select).join(", ")
        : "*";
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";
    const samplingMethod = method ?? "random";
    if (
      samplingMethod !== "random" &&
      samplingMethod !== "bernoulli" &&
      samplingMethod !== "system"
    ) {
      throw new ValidationError(
        `Invalid sampling method: '${String(samplingMethod)}'`,
      );
    }
    const validated = validateSamplingBounds(sampleSize, percentage);
    const { sql, note } = buildSamplingQuery(
      schemaPrefix,
      table,
      columns,
      whereClause,
      samplingMethod,
      validated.sampleSize,
      validated.percentage,
    );
    const result = await executeReadOnlyQuery(
      adapter,
      sql,
      ...(queryParams !== undefined && queryParams.length > 0
        ? [queryParams]
        : []),
    );
    return formatSamplingResponse(
      schemaName,
      table,
      samplingMethod,
      validated.sampleSize,
      result.rows ?? [],
      note,
    );
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_stats_sampling" });
  }
}

export function createStatsSamplingTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_sampling",
    description:
      "Get a random sample of rows. Use sampleSize for exact row count (any method), or percentage for approximate sampling with bernoulli/system methods.",
    group: "stats",
    inputSchema: StatsSamplingSchemaBase.partial(),
    outputSchema: SamplingOutputSchema,
    annotations: readOnly("Random Sampling"),
    icons: getToolIcons("stats", readOnly("Random Sampling")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsSampling(adapter, params),
  };
}
