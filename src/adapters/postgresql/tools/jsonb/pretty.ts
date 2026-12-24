/**
 * PostgreSQL JSONB Tools - Pretty Print
 *
 * Format JSONB data with indentation for readability.
 * Supports both raw JSON string input and table column extraction.
 * 1 tool total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  isRecord,
  asOptionalString,
  asNullableNumber,
  asString,
} from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import { ValidationError } from "../../../../types/errors.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { sanitizeIdentifier } from "../../../../utils/identifiers.js";
import { coerceLimit } from "../../../../utils/query-helpers.js";
import { resolveJsonbTable } from "./read.js";
import {
  JsonbPrettySchemaBase,
  JsonbPrettySchema,
  JsonbPrettyOutputSchema,
} from "../../schemas/jsonb/pretty.js";
import {
  exceedsJsonBracketDepth,
  exceedsJsonbDepth,
  MAX_JSONB_DEPTH,
} from "../../schemas/jsonb/utils.js";

const MAX_PRETTY_JSON_BYTES = 262_144;

async function handleJsonbPretty(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const raw: unknown = JsonbPrettySchema.parse(params);
    const parsed = isRecord(raw) ? raw : {};

    const rawJson =
      asOptionalString(parsed["json"]) ?? asOptionalString(parsed["value"]);
    if (rawJson) {
      if (Buffer.byteLength(rawJson, "utf8") > MAX_PRETTY_JSON_BYTES) {
        throw new ValidationError(
          `JSON input exceeds maximum size of ${String(MAX_PRETTY_JSON_BYTES)} bytes`,
        );
      }
      if (exceedsJsonBracketDepth(rawJson, MAX_JSONB_DEPTH)) {
        throw new ValidationError(
          `JSON input exceeds maximum nesting depth of ${String(MAX_JSONB_DEPTH)}`,
        );
      }
      let obj: unknown;
      try {
        obj = JSON.parse(rawJson);
      } catch {
        throw new ValidationError("Invalid JSON string");
      }
      if (exceedsJsonbDepth(obj, MAX_JSONB_DEPTH)) {
        throw new ValidationError(
          `JSON input exceeds maximum nesting depth of ${String(MAX_JSONB_DEPTH)}`,
        );
      }
      return { success: true, formatted: JSON.stringify(obj, null, 2) };
    }

    const table =
      asOptionalString(parsed["table"]) ??
      asOptionalString(parsed["tableName"]);
    const column =
      asOptionalString(parsed["column"]) ?? asOptionalString(parsed["col"]);
    if (!table || !column) {
      throw new ValidationError(
        "Either 'json' (raw string) or 'table' + 'column' (table mode) is required",
      );
    }

    const [qualifiedTable, tableError] = await resolveJsonbTable(
      adapter,
      table,
      asOptionalString(parsed["schema"]),
    );
    if (tableError) throw new ValidationError(tableError.error);

    const where =
      asOptionalString(parsed["where"]) ?? asOptionalString(parsed["filter"]);
    const whereClause = where ? ` WHERE ${sanitizeWhereClause(where)}` : "";
    const rawLimit = asNullableNumber(parsed["limit"]);
    const limit = coerceLimit(rawLimit ?? undefined, 10);
    const limitClause = limit !== null ? ` LIMIT ${String(limit)}` : "";

    const sql = `SELECT jsonb_pretty(${sanitizeIdentifier(column)}) AS formatted FROM ${qualifiedTable}${whereClause}${limitClause}`;
    const result = await executeReadOnlyQuery(adapter, sql);
    const rows = (result.rows ?? []).map((row) => ({
      formatted: asString(row["formatted"], "null"),
    }));

    const response: Record<string, unknown> = {
      success: true,
      count: rows.length,
    };
    if (rows.length > 0) response["rows"] = rows;
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_pretty" });
  }
}

export function createJsonbPrettyTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_pretty",
    description:
      "Format JSON/JSONB with indentation for readability. Pass raw JSON string via 'json' param, or extract from a table column via 'table' + 'column'. Uses PostgreSQL's native jsonb_pretty() for table mode.",
    group: "jsonb",
    inputSchema: JsonbPrettySchemaBase,
    outputSchema: JsonbPrettyOutputSchema,
    annotations: readOnly("JSONB Pretty Print"),
    icons: getToolIcons("jsonb", readOnly("JSONB Pretty Print")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbPretty(adapter, params),
  };
}
