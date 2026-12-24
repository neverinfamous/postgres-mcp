/**
 * PostgreSQL JSONB Tools - Advanced Operations
 *
 * Advanced JSONB operations including path validation, merge, normalize, and diff.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { z, ZodError } from "zod";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/errors.js";
import { parseJsonbValue } from "../../schemas/jsonb/utils.js";
import {
  JsonbValidatePathOutputSchema,
  JsonbMergeOutputSchema,
  JsonbDiffOutputSchema,
  JsonbMergeSchema,
  JsonbDiffSchemaBase,
} from "../../schemas/index.js";

export { createJsonbNormalizeTool } from "./normalize.js";

function toJsonString(value: unknown): string {
  return JSON.stringify(value);
}

const JsonbValidatePathSchemaBase = z.object({
  path: z.string().optional().describe("JSONPath expression to validate"),
  testValue: z
    .unknown()
    .optional()
    .describe("Optional JSONB value to test against"),
  vars: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Variables for parameterized paths (e.g., {x: 5})"),
});

async function handleJsonbValidatePath(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbValidatePathSchemaBase.parse(params ?? {});
    const path = parsed.path;
    const testValue = parsed.testValue;
    const vars = parsed.vars;

    if (!path || path.trim() === "") {
      throw new ValidationError(
        "path is required and must be a non-empty string",
      );
    }
    if (testValue !== undefined) {
      const varsJson = vars ? JSON.stringify(vars) : "{}";
      const result = await adapter.executeQuery(
        `SELECT jsonb_path_query($1::jsonb, $2::jsonpath, $3::jsonb) as result`,
        [toJsonString(testValue), path, varsJson],
      );
      const results = result.rows?.map((r) => r["result"]);
      const response: Record<string, unknown> = {
        success: true,
        valid: true,
        path,
        varsUsed: vars !== undefined,
      };
      if (results && results.length > 0) response["results"] = results;
      return response;
    }

    await adapter.executeQuery(`SELECT $1::jsonpath as path`, [path]);
    return { success: true, valid: true, path };
  } catch (error: unknown) {
    if (error instanceof ValidationError || error instanceof ZodError) {
      return formatHandlerErrorResponse(error, {
        tool: "pg_jsonb_validate_path",
      });
    }
    return formatHandlerErrorResponse(
      new ValidationError(
        `Invalid JSONPath expression: ${error instanceof Error ? error.message : "syntax error"}. JSONPath must start with '$' (e.g., "$.a.b.c", "$.items[*]").`,
      ),
      { tool: "pg_jsonb_validate_path" },
    );
  }
}

/**
 * Validate JSON path expression
 */
export function createJsonbValidatePathTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_validate_path",
    description:
      "Validate a JSONPath expression and test it against sample data. Supports vars for parameterized paths.",
    group: "jsonb",
    inputSchema: JsonbValidatePathSchemaBase,
    outputSchema: JsonbValidatePathOutputSchema,
    annotations: readOnly("JSONB Validate Path"),
    icons: getToolIcons("jsonb", readOnly("JSONB Validate Path")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbValidatePath(adapter, params),
  };
}

const MAX_JSONB_MERGE_DEPTH = 64;

function deepMergeObjects(
  base: unknown,
  overlay: unknown,
  mergeArrays = false,
  depth = 0,
): unknown {
  if (depth > MAX_JSONB_MERGE_DEPTH) {
    throw new ValidationError(
      `JSONB merge exceeds maximum nesting depth (${String(MAX_JSONB_MERGE_DEPTH)})`,
    );
  }
  if (Array.isArray(base) && Array.isArray(overlay) && mergeArrays) {
    return [...(base as unknown[]), ...(overlay as unknown[])];
  }
  if (!isRecord(base) || !isRecord(overlay)) {
    return overlay;
  }

  const result: Record<string, unknown> = { ...base };
  for (const key of Object.keys(overlay)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      continue;
    }
    const baseVal = Object.hasOwn(result, key) ? result[key] : undefined;
    const overlayVal = overlay[key];
    if (
      typeof baseVal === "object" &&
      baseVal !== null &&
      typeof overlayVal === "object" &&
      overlayVal !== null
    ) {
      result[key] = deepMergeObjects(
        baseVal,
        overlayVal,
        mergeArrays,
        depth + 1,
      );
    } else {
      result[key] = overlayVal;
    }
  }
  return result;
}

function parseJsonIfString(val: unknown): unknown {
  if (typeof val !== "string") return val;
  try {
    return parseJsonbValue(val);
  } catch (err: unknown) {
    if (err instanceof Error && /depth|exceed|size|byte|limit/i.test(err.message)) {
      throw new ValidationError(err.message);
    }
    return val;
  }
}

function parseMergeParams(params: unknown): {
  base: unknown;
  overlay: unknown;
  deep: boolean | undefined;
  mergeArrays: boolean | undefined;
} {
  const parsed = JsonbMergeSchema.parse(params);
  const base = parseJsonIfString(parsed.base ?? parsed.json1);
  const overlay = parseJsonIfString(parsed.overlay ?? parsed.json2);

  if (base === undefined) {
    throw new ValidationError("pg_jsonb_merge requires base document");
  }
  if (overlay === undefined) {
    throw new ValidationError("pg_jsonb_merge requires overlay document");
  }
  if (!isRecord(base)) {
    throw new ValidationError(
      "pg_jsonb_merge base must be an object. For arrays or primitives, use pg_jsonb_set.",
    );
  }
  if (!isRecord(overlay)) {
    throw new ValidationError(
      "pg_jsonb_merge overlay must be an object. For arrays or primitives, use pg_jsonb_set.",
    );
  }

  return { base, overlay, deep: parsed.deep, mergeArrays: parsed.mergeArrays };
}

/**
 * Deep merge two JSONB documents
 */
export function createJsonbMergeTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_jsonb_merge",
    description:
      "Merge two JSONB objects. deep=true (default) recursively merges. mergeArrays=true concatenates arrays.",
    group: "jsonb",
    inputSchema: JsonbMergeSchema,
    outputSchema: JsonbMergeOutputSchema,
    annotations: readOnly("JSONB Merge"),
    icons: getToolIcons("jsonb", readOnly("JSONB Merge")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = parseMergeParams(params);
        const useDeep = parsed.deep !== false;
        const useMergeArrays = parsed.mergeArrays === true;

        if (useDeep) {
          return {
            success: true,
            merged: deepMergeObjects(
              parsed.base,
              parsed.overlay,
              useMergeArrays,
            ),
            deep: true,
            mergeArrays: useMergeArrays,
          };
        }

        const result = await adapter.executeQuery(
          `SELECT $1::jsonb || $2::jsonb as result`,
          [toJsonString(parsed.base), toJsonString(parsed.overlay)],
        );
        return {
          success: true,
          merged: result.rows?.[0]?.["result"],
          deep: false,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_jsonb_merge" });
      }
    },
  };
}

async function handleJsonbDiff(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    let parsed;
    try {
      parsed = JsonbDiffSchemaBase.parse(params);
    } catch {
      throw new ValidationError(
        "pg_jsonb_diff requires doc1 and doc2 parameters.",
      );
    }

    if (parsed.doc1 === undefined || parsed.doc2 === undefined) {
      throw new ValidationError(
        "pg_jsonb_diff requires doc1 and doc2 parameters.",
      );
    }

    const doc1 = parseJsonIfString(parsed.doc1);
    const doc2 = parseJsonIfString(parsed.doc2);
    if (!isRecord(doc1) || !isRecord(doc2)) {
      throw new ValidationError(
        "pg_jsonb_diff requires two JSONB objects. Arrays and primitive values are not supported. Use {} format for both doc1 and doc2.",
      );
    }

    const sql = `
      WITH
        j1 AS (SELECT key, value FROM jsonb_each($1::jsonb)),
        j2 AS (SELECT key, value FROM jsonb_each($2::jsonb))
      SELECT
        COALESCE(j1.key, j2.key) as key,
        j1.value as value1,
        j2.value as value2,
        CASE
          WHEN j1.key IS NULL THEN 'added'
          WHEN j2.key IS NULL THEN 'removed'
          WHEN j1.value = j2.value THEN 'unchanged'
          ELSE 'modified'
        END as status
      FROM j1 FULL OUTER JOIN j2 ON j1.key = j2.key
      WHERE j1.value IS DISTINCT FROM j2.value`;

    const result = await adapter.executeQuery(sql, [
      toJsonString(doc1),
      toJsonString(doc2),
    ]);
    const response: Record<string, unknown> = {
      success: true,
      hasDifferences: (result.rows?.length ?? 0) > 0,
      comparison: "shallow",
      hint: "Compares top-level keys only. Nested object changes show as modified.",
    };
    if (result.rows && result.rows.length > 0) {
      response["differences"] = result.rows;
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_diff" });
  }
}

/**
 * Diff two JSONB documents
 */
export function createJsonbDiffTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_jsonb_diff",
    description:
      "Compare two JSONB objects. Returns top-level key differences only (shallow comparison, not recursive).",
    group: "jsonb",
    inputSchema: JsonbDiffSchemaBase,
    outputSchema: JsonbDiffOutputSchema,
    annotations: readOnly("JSONB Diff"),
    icons: getToolIcons("jsonb", readOnly("JSONB Diff")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbDiff(adapter, params),
  };
}
