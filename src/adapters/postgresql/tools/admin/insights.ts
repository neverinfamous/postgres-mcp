/**
 * PostgreSQL Admin Tools — Business Insights (`pg_append_insight`, `S10`)
 *
 * [INTENT]: Appends a sanitized, bounded insight to the active principal's
 * in-memory insights buffer (exposed via `postgres://insights`).
 * [INVARIANT]: Uses explicit non-destructive write annotations paired with
 * `requiredScopes: ["write"]` and `assertWriteAllowedInContext()` so analysts
 * with `write` scope can record insights while readonly Code Mode fails closed.
 */

import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  insightsManager,
  MAX_INSIGHT_CHARS,
} from "../../../../utils/insights-manager.js";
import { assertWriteAllowedInContext } from "../../../../codemode/readonly-context.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/errors.js";
import {
  AppendInsightSchemaBase,
  AppendInsightSchema,
  AppendInsightOutputSchema,
} from "../../schemas/index.js";

export function createAppendInsightTool(): ToolDefinition {
  return {
    name: "pg_append_insight",
    description:
      "Append a business insight to the per-principal in-memory insights memo. Recorded insights are accessible via the postgres://insights resource.",
    group: "admin",
    inputSchema: AppendInsightSchemaBase,
    outputSchema: AppendInsightOutputSchema,
    requiredScopes: ["write"],
    annotations: {
      title: "Append Insight",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
      sensitiveHint: false,
    },
    icons: getToolIcons("admin", {
      title: "Append Insight",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
      sensitiveHint: false,
    }),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_append_insight");
        const parsed = await Promise.resolve(AppendInsightSchema.parse(params));
        const trimmed = parsed.insight.trim();

        if (trimmed === "") {
          return new ValidationError(
            "Insight text cannot be empty",
          ).toResponse();
        }

        if (trimmed.length > MAX_INSIGHT_CHARS) {
          return new ValidationError(
            `Insight text is too long (${String(trimmed.length)} chars). Maximum allowed is ${String(MAX_INSIGHT_CHARS)} characters.`,
          ).toResponse();
        }

        const result = insightsManager.append(trimmed);
        if (!result.appended) {
          return new ValidationError(
            "Insight text cannot be empty or control-character-only",
          ).toResponse();
        }

        return {
          success: true,
          insightCount: result.count,
          message: `Insight recorded (${String(result.count)} total)`,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_append_insight" });
      }
    },
  };
}
