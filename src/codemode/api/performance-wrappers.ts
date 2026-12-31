/**
 * postgres-mcp - Code Mode Performance Group Wrappers
 *
 * Special convenience wrappers for `pg.performance.*` (`blockingQueries`,
 * `longRunningQueries` / `runningQueries`, and `analyzeTable`).
 * [BOUNDARY]: `analyzeTable` enforces `assertWriteAllowedInContext`,
 * `authorizeToolCall`, and 63-byte `PG_IDENT_RE`.
 */

import type { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";
import type { RequestContext } from "../../types/index.js";
import type { AuditInterceptor } from "../../audit/index.js";
import { ValidationError } from "../../types/index.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { authorizeToolCall } from "../../auth/scope-enforcement.js";
import {
  exceedsMaxToolInputElements,
  MAX_TOOL_INPUT_ELEMENTS,
} from "../../adapters/mcp-registry.js";
import { executeWithToolMetrics } from "../../adapters/mcp-metrics-helpers.js";
import { formatHandlerErrorResponse } from "../../adapters/postgresql/tools/core/error-helpers.js";
import { sanitizeLogText } from "../../utils/log-sanitizer.js";
import {
  asOptionalString,
  asRecordArray,
  isRecord,
} from "../../utils/type-guards.js";
import { assertWriteAllowedInContext } from "../readonly-context.js";

const DAY_DURATION_RE = /^(\d+)\s+days?\s+(.+)$/i;
const STRICT_INT_SEGMENT_RE = /^\d+$/;
const STRICT_SEC_SEGMENT_RE = /^\d+(?:\.\d+)?$/;
const PG_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;

function parseDurationStringSeconds(duration: string): number | null {
  const trimmed = duration.trim();
  const isNeg = trimmed.startsWith("-");
  const unsigned = isNeg ? trimmed.slice(1) : trimmed;
  const dayMatch = DAY_DURATION_RE.exec(unsigned);
  const days = dayMatch ? Number.parseInt(dayMatch[1] ?? "0", 10) : 0;
  const timePart = dayMatch ? (dayMatch[2] ?? "") : unsigned;
  const parts = timePart.split(":");
  if (parts.length !== 3) return null;
  const [hoursStr, minsStr, secsStr] = parts;
  if (
    hoursStr === undefined ||
    minsStr === undefined ||
    secsStr === undefined ||
    !STRICT_INT_SEGMENT_RE.test(hoursStr) ||
    !STRICT_INT_SEGMENT_RE.test(minsStr) ||
    !STRICT_SEC_SEGMENT_RE.test(secsStr)
  ) {
    return null;
  }
  const absSeconds =
    days * 86400 +
    Number.parseInt(hoursStr, 10) * 3600 +
    Number.parseInt(minsStr, 10) * 60 +
    Number.parseFloat(secsStr);
  if (!Number.isFinite(absSeconds)) return null;
  return isNeg ? -absSeconds : absSeconds;
}

/**
 * Parse PostgreSQL `interval` values delivered by `pg-types` (either a raw
 * interval string or a `PostgresInterval` object with numeric fields / `toPostgres()`).
 */
export function parseDurationToSeconds(duration: unknown): number | null {
  if (typeof duration === "string") {
    return parseDurationStringSeconds(duration);
  }
  if (!isRecord(duration)) return null;
  const fieldNum = (key: string): number => {
    const val = duration[key];
    return typeof val === "number" && Number.isFinite(val) ? val : 0;
  };
  const hasIntervalField =
    "years" in duration ||
    "months" in duration ||
    "days" in duration ||
    "hours" in duration ||
    "minutes" in duration ||
    "seconds" in duration ||
    "milliseconds" in duration;
  if (hasIntervalField) {
    const total =
      fieldNum("years") * 365 * 86400 +
      fieldNum("months") * 30 * 86400 +
      fieldNum("days") * 86400 +
      fieldNum("hours") * 3600 +
      fieldNum("minutes") * 60 +
      fieldNum("seconds") +
      fieldNum("milliseconds") / 1000;
    return Number.isFinite(total) ? total : null;
  }
  const toPostgresFn = duration["toPostgres"];
  if (typeof toPostgresFn === "function") {
    const serialized: unknown = Reflect.apply(toPostgresFn, duration, []);
    if (typeof serialized === "string") {
      return parseDurationStringSeconds(serialized);
    }
  }
  return null;
}

function parseTableAndSchema(arg0: unknown): {
  tableName: string;
  schemaName: string;
  error?: string;
} {
  let tableName = "";
  let schemaName = "public";

  if (typeof arg0 === "string") {
    if (arg0.includes(".")) {
      const parts = arg0.split(".", 3);
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return {
          tableName: "",
          schemaName: "public",
          error: `Invalid schema-qualified table name '${sanitizeLogText(arg0.slice(0, 128))}'. Expected 'schema.table' with non-empty segments.`,
        };
      }
      schemaName = parts[0];
      tableName = parts[1];
    } else {
      tableName = arg0;
    }
    return { tableName, schemaName };
  }

  if (isRecord(arg0)) {
    const tableVal = arg0["table"] ?? arg0["name"];
    if (typeof tableVal === "string") {
      if (tableVal.includes(".")) {
        const parts = tableVal.split(".", 3);
        if (parts.length !== 2 || !parts[0] || !parts[1]) {
          return {
            tableName: "",
            schemaName: "public",
            error: `Invalid schema-qualified table name '${sanitizeLogText(tableVal.slice(0, 128))}'. Expected 'schema.table' with non-empty segments.`,
          };
        }
        schemaName = parts[0];
        tableName = parts[1];
      } else {
        tableName = tableVal;
      }
    }
    if (arg0["schema"] !== undefined && typeof arg0["schema"] !== "string") {
      return {
        tableName: "",
        schemaName: "",
        error: "Validation error: schema must be a string.",
      };
    }
    const schemaVal = asOptionalString(arg0["schema"]);
    if (schemaVal !== undefined) {
      if (typeof tableVal === "string" && tableVal.includes(".")) {
        const parts = tableVal.split(".", 3);
        if (parts.length !== 2 || parts[0] !== schemaVal) {
          return {
            tableName: "",
            schemaName: "",
            error: `Conflicting schema '${sanitizeLogText(schemaVal.slice(0, 64))}' and qualified table '${sanitizeLogText(tableVal.slice(0, 128))}'.`,
          };
        }
      } else {
        schemaName = schemaVal;
      }
    }
  }
  return { tableName, schemaName };
}

function parseMinSecondsArg(
  args: unknown[],
): { ok: true; minSeconds: number } | { ok: false; error: string } {
  if (args.length === 0 || args[0] === undefined) {
    return { ok: true, minSeconds: 5 };
  }
  const arg0 = args[0];
  if (typeof arg0 === "number") {
    return Number.isFinite(arg0) && arg0 >= 0
      ? { ok: true, minSeconds: arg0 }
      : { ok: false, error: "Threshold seconds must be a finite number >= 0" };
  }
  if (isRecord(arg0)) {
    const rawKey =
      arg0["seconds"] !== undefined
        ? arg0["seconds"]
        : arg0["threshold"] !== undefined
          ? arg0["threshold"]
          : arg0["minSeconds"] !== undefined
            ? arg0["minSeconds"]
            : arg0["minDuration"];
    if (rawKey === undefined) return { ok: true, minSeconds: 5 };
    return typeof rawKey === "number" && Number.isFinite(rawKey) && rawKey >= 0
      ? { ok: true, minSeconds: rawKey }
      : { ok: false, error: "Threshold seconds must be a finite number >= 0" };
  }
  return { ok: false, error: "Threshold seconds must be a finite number >= 0" };
}

function registerLongRunningQueriesWrapper(
  api: Record<string, (...args: unknown[]) => Promise<unknown>>,
  statActivityFn: (...args: unknown[]) => Promise<unknown>,
): void {
  api["longRunningQueries"] = async (...args: unknown[]) => {
    const parsed = parseMinSecondsArg(args);
    if (!parsed.ok) {
      return {
        success: false,
        error: parsed.error,
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion:
          "Provide a finite non-negative number (e.g., 5 or { seconds: 5 })",
        recoverable: false,
      };
    }
    const threshold = parsed.minSeconds;

    const rawResult = await statActivityFn({ includeIdle: false });
    if (isRecord(rawResult) && rawResult["success"] === false) {
      return rawResult;
    }
    const connections = isRecord(rawResult)
      ? asRecordArray(rawResult["connections"])
      : [];
    const truncated = isRecord(rawResult) && rawResult["truncated"] === true;
    const longRunning = connections.filter((conn) => {
      const seconds = parseDurationToSeconds(conn["duration"]);
      return seconds !== null && seconds >= threshold;
    });
    return {
      longRunningQueries: longRunning,
      count: longRunning.length,
      threshold: `${String(threshold)} seconds`,
      ...(truncated ? { truncated: true } : {}),
    };
  };
  api["runningQueries"] = api["longRunningQueries"];
}

function validateAnalyzeTarget(
  schemaName: string,
  tableName: string,
): Record<string, unknown> | null {
  if (tableName === "") {
    return {
      success: false,
      error: "Table name required",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion:
        'Call pg.performance.analyzeTable("table_name") or pg.performance.analyzeTable({ table: "name", schema: "public" })',
      recoverable: false,
      usage:
        'pg.performance.analyzeTable("table_name") or pg.performance.analyzeTable({ table: "name", schema: "public" })',
    };
  }
  if (
    !PG_IDENT_RE.test(schemaName) ||
    !PG_IDENT_RE.test(tableName) ||
    Buffer.byteLength(schemaName, "utf8") > 63 ||
    Buffer.byteLength(tableName, "utf8") > 63
  ) {
    return {
      success: false,
      error: `Invalid schema or table identifier: ${sanitizeLogText(`${schemaName}.${tableName}`.slice(0, 128))}`,
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion:
        "Use valid PostgreSQL identifiers (letters, digits, underscores, max 63 bytes)",
      recoverable: false,
    };
  }
  return null;
}

function createAnalyzeTableMethod(
  adapter: PostgresAdapter,
  buildContext: (adapter: PostgresAdapter) => RequestContext,
  auditInterceptor?: AuditInterceptor | null,
): (...args: unknown[]) => Promise<unknown> {
  return async (...args: unknown[]): Promise<unknown> => {
    assertWriteAllowedInContext("analyzeTable");
    if (exceedsMaxToolInputElements(args, MAX_TOOL_INPUT_ELEMENTS)) {
      throw new ValidationError(
        `Tool input for analyzeTable exceeds maximum element count (${String(MAX_TOOL_INPUT_ELEMENTS)})`,
      );
    }
    const {
      tableName,
      schemaName,
      error: parseError,
    } = parseTableAndSchema(args[0]);
    if (parseError !== undefined) {
      return {
        success: false,
        error: parseError,
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion:
          'Call pg.performance.analyzeTable("table_name") or pg.performance.analyzeTable({ table: "name", schema: "public" })',
        recoverable: false,
      };
    }
    const authCtx = getAuthContext();
    if (authCtx?.authenticated) {
      authorizeToolCall(
        authCtx,
        "pg_analyze",
        { table: tableName, schema: schemaName },
        typeof adapter.getConnectedDatabaseName === "function"
          ? adapter.getConnectedDatabaseName()
          : "postgres",
      );
    }
    const validationErr = validateAnalyzeTarget(schemaName, tableName);
    if (validationErr !== null) return validationErr;

    const qualifiedName = `"${schemaName}"."${tableName}"`;
    const runAnalyze = async (): Promise<Record<string, unknown>> => {
      await adapter.executeQuery(`ANALYZE ${qualifiedName}`);
      return {
        success: true,
        message: `ANALYZE completed on ${qualifiedName}`,
        hint: "Table statistics updated for query planner optimization.",
      };
    };

    try {
      if (auditInterceptor) {
        const context = buildContext(adapter);
        return await auditInterceptor.around(
          "pg_analyze",
          { table: tableName, schema: schemaName },
          context.requestId,
          runAnalyze,
          { logAs: "pg_execute_code" },
        );
      }
      return await executeWithToolMetrics(
        "pg_analyze",
        { table: tableName, schema: schemaName },
        runAnalyze,
      );
    } catch (error: unknown) {
      return formatHandlerErrorResponse(error, {
        tool: "pg_analyze",
        table: tableName,
        schema: schemaName,
      });
    }
  };
}

export function registerPerformanceWrappers(
  adapter: PostgresAdapter,
  api: Record<string, (...args: unknown[]) => Promise<unknown>>,
  buildContext: (adapter: PostgresAdapter) => RequestContext,
  auditInterceptor?: AuditInterceptor | null,
  allowedTools?: ReadonlySet<string> | null,
): void {
  const locksFn = api["locks"];
  if (locksFn !== undefined) {
    api["blockingQueries"] = async () => locksFn({ showBlocked: true });
  }

  const statActivityFn = api["statActivity"];
  if (statActivityFn !== undefined) {
    registerLongRunningQueriesWrapper(api, statActivityFn);
  }

  if (
    allowedTools !== null &&
    allowedTools !== undefined &&
    !allowedTools.has("pg_analyze")
  ) {
    return;
  }

  api["analyzeTable"] = createAnalyzeTableMethod(
    adapter,
    buildContext,
    auditInterceptor,
  );
}
