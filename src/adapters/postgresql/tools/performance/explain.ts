/**
 * PostgreSQL Performance Tools - EXPLAIN Operations
 *
 * NOTE: Uses the "Split Schema" pattern where ExplainToolInputSchemaBase (without
 * z.preprocess) is used for MCP inputSchema visibility, while ExplainSchema
 * (with preprocess) is used in the handler for alias support.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/errors.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceJsonPlanValue } from "./helpers.js";
import {
  classifySqlForRead,
  classifySqlForWrite,
} from "../../../../utils/pg-sql-classifier.js";
import {
  ExplainSchema,
  ExplainToolInputSchemaBase,
  ExplainOutputSchema,
} from "../../schemas/index.js";

// [BOUNDARY]: EXPLAIN/EXPLAIN ANALYZE must route through executeReadOnlyPoolQuery with SQL classification to prevent writes and stacked statements.
async function runReadOnlyExplain(
  adapter: PostgresAdapter,
  explainSql: string,
  queryParams: unknown[],
): Promise<Awaited<ReturnType<PostgresAdapter["executeQuery"]>>> {
  return typeof adapter.executeReadOnlyPoolQuery === "function"
    ? adapter.executeReadOnlyPoolQuery(explainSql, queryParams)
    : adapter.executeQuery(explainSql, queryParams);
}

function formatFencedPlan(
  fmt: string,
  rows: Record<string, unknown>[] | undefined,
): unknown {
  const nonce = createResponseFenceNonce();
  if (fmt === "json") {
    return fenceJsonPlanValue(rows?.[0]?.["QUERY PLAN"], nonce);
  }
  const raw =
    rows
      ?.map((r) => {
        const val: unknown = Object.values(r)[0];
        return typeof val === "string"
          ? val
          : typeof val === "number" || typeof val === "boolean"
            ? String(val)
            : "";
      })
      .join("\n") ?? "";
  return fenceJsonPlanValue(raw, nonce);
}

export function createExplainTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_explain",
    description: "Show query execution plan without running the query.",
    group: "performance",
    inputSchema: ExplainToolInputSchemaBase,
    outputSchema: ExplainOutputSchema,
    annotations: readOnly("Explain Query"),
    icons: getToolIcons("performance", readOnly("Explain Query")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const {
          sql,
          format,
          params: queryParams,
        } = ExplainSchema.parse(params);
        if (!sql) {
          throw new ValidationError(
            "Missing required parameter: sql (or query alias)",
          );
        }
        // Reject multi-statement stacked queries (`; DROP ...`) and `COPY ... PROGRAM`
        classifySqlForWrite(sql);
        const fmt = format ?? "text";
        const explainSql = `EXPLAIN (FORMAT ${fmt.toUpperCase()}) ${sql}`;
        const result = await runReadOnlyExplain(
          adapter,
          explainSql,
          queryParams ?? [],
        );

        return {
          success: true as const,
          plan: formatFencedPlan(fmt, result.rows),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_explain" });
      }
    },
  };
}

export function createExplainAnalyzeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_explain_analyze",
    description: "Run query and show actual execution plan with timing.",
    group: "performance",
    inputSchema: ExplainToolInputSchemaBase,
    outputSchema: ExplainOutputSchema,
    annotations: readOnly("Explain Analyze"),
    icons: getToolIcons("performance", readOnly("Explain Analyze")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const {
          sql,
          format,
          params: queryParams,
        } = ExplainSchema.parse(params);
        if (!sql) {
          throw new ValidationError(
            "Missing required parameter: sql (or query alias)",
          );
        }
        // EXPLAIN ANALYZE executes the query — strictly enforce single-statement read-only SQL
        classifySqlForRead(sql);
        const fmt = format ?? "text";
        const explainSql = `EXPLAIN (ANALYZE, FORMAT ${fmt.toUpperCase()}) ${sql}`;
        const result = await runReadOnlyExplain(
          adapter,
          explainSql,
          queryParams ?? [],
        );

        return {
          success: true as const,
          plan: formatFencedPlan(fmt, result.rows),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_explain_analyze",
        });
      }
    },
  };
}

export function createExplainBuffersTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_explain_buffers",
    description: "Show query plan with buffer usage statistics.",
    group: "performance",
    inputSchema: ExplainToolInputSchemaBase,
    outputSchema: ExplainOutputSchema,
    annotations: readOnly("Explain Buffers"),
    icons: getToolIcons("performance", readOnly("Explain Buffers")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const {
          sql,
          format,
          params: queryParams,
        } = ExplainSchema.parse(params);
        if (!sql) {
          throw new ValidationError(
            "Missing required parameter: sql (or query alias)",
          );
        }
        // EXPLAIN (ANALYZE, BUFFERS) executes the query — strictly enforce single-statement read-only SQL
        classifySqlForRead(sql);
        const fmt = format ?? "text";
        const explainSql = `EXPLAIN (ANALYZE, BUFFERS, FORMAT ${fmt.toUpperCase()}) ${sql}`;
        const result = await runReadOnlyExplain(
          adapter,
          explainSql,
          queryParams ?? [],
        );

        return {
          success: true as const,
          plan: formatFencedPlan(fmt, result.rows),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_explain_buffers",
        });
      }
    },
  };
}
