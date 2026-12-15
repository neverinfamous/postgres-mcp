/**
 * PostgreSQL Admin Tools — Insights Schemas (`S10`)
 *
 * Extracted from `schemas/admin.ts` to keep `admin.ts` safely below the
 * 500-line ceiling while enforcing the `4,000`-character SSoT bound.
 */

import { z } from "zod";
import { isRecord } from "../../../utils/type-guards.js";
import { MAX_INSIGHT_CHARS } from "../../../utils/insights-manager.js";
import { ErrorResponseFields } from "./error-response-fields.js";

// Base schema for MCP visibility
export const AppendInsightSchemaBase = z.object({
  insight: z
    .string()
    .optional()
    .describe(`Business insight to record (max ${String(MAX_INSIGHT_CHARS)} characters)`),
  text: z
    .string()
    .optional()
    .describe(`Alias for insight (max ${String(MAX_INSIGHT_CHARS)} characters)`),
});

// Preprocess schema for handlers
export const AppendInsightSchema = z.preprocess(
  (input: unknown) => {
    if (!isRecord(input)) return input;
    const result: Record<string, unknown> = { ...input };
    if (result["text"] !== undefined && result["insight"] === undefined) {
      result["insight"] = result["text"];
    }
    return result;
  },
  z.object({
    insight: z
      .string()
      .describe(`Business insight to record (max ${String(MAX_INSIGHT_CHARS)} characters)`),
  }),
);

export const AppendInsightOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    insightCount: z
      .number()
      .optional()
      .describe("Total number of insights recorded for this principal"),
    message: z.string().optional().describe("Confirmation message"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Append insight output");
