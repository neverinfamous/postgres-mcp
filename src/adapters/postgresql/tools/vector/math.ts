/**
 * PostgreSQL pgvector - Vector Math Operations
 *
 * Distance calculation and vector normalization tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { z } from "zod";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  FiniteNumberArray,
  VectorDistanceOutputSchema,
  VectorNormalizeOutputSchema,
} from "../../schemas/index.js";
import { PostgresMcpError } from "../../../../types/errors.js";
import { ErrorCategory } from "../../../../types/error-types.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";

// Base schemas for MCP visibility — arrays optional to prevent MCP -32602 rejection
const DistanceSchemaBase = z.object({
  vector1: z.array(z.number()).optional(),
  vector2: z.array(z.number()).optional(),
  metric: z.string().optional(),
});

const DistanceSchema = DistanceSchemaBase.extend({
  vector1: FiniteNumberArray.optional(),
  vector2: FiniteNumberArray.optional(),
});

const NormalizeSchemaBase = z.object({
  vector: z
    .array(z.number())
    .optional()
    .describe("Vector to normalize to unit length"),
});

const NormalizeSchema = NormalizeSchemaBase.extend({
  vector: FiniteNumberArray.optional(),
});

export function createVectorDistanceTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_distance",
    description:
      "Calculate distance between two vectors. Valid metrics: l2 (default), cosine, inner_product.",
    group: "vector",
    inputSchema: DistanceSchemaBase,
    outputSchema: VectorDistanceOutputSchema,
    annotations: readOnly("Vector Distance"),
    icons: getToolIcons("vector", readOnly("Vector Distance")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = DistanceSchema.parse(params ?? {});

        if (!parsed.vector1 || !parsed.vector2) {
          return {
            success: false,
            error: "Validation error: vector1 and vector2 are required",
            code: "VALIDATION_ERROR",
            category: "validation",
            recoverable: false,
            suggestion:
              "Provide two vectors to calculate distance between them",
          };
        }

        if (parsed.vector1.length !== parsed.vector2.length) {
          return new PostgresMcpError(
            `Vector dimensions must match: vector1 has ${String(parsed.vector1.length)} dimensions, vector2 has ${String(parsed.vector2.length)} dimensions`,
            "DIMENSION_MISMATCH",
            ErrorCategory.VALIDATION,
            {
              suggestion:
                "Ensure both vectors have the same number of dimensions",
            },
          ).toResponse();
        }

        const metric = parsed.metric ?? "l2";
        let op: string;
        switch (metric) {
          case "l2":
            op = "<->";
            break;
          case "cosine":
            op = "<=>";
            break;
          case "inner_product":
            op = "<#>";
            break;
          default:
            return {
              success: false,
              error: `Validation error: Invalid metric '${sanitizeLogText(metric)}'`,
              code: "VALIDATION_ERROR",
              category: "validation",
              recoverable: false,
              suggestion:
                "Metric must be one of: 'l2', 'cosine', 'inner_product'",
            };
        }

        const v1 = `[${parsed.vector1.join(",")}]`;
        const v2 = `[${parsed.vector2.join(",")}]`;

        const sql = `SELECT $1::vector ${op} $2::vector as distance`;
        const result = await adapter.executeQuery(sql, [v1, v2]);
        return {
          success: true,
          distance: result.rows?.[0]?.["distance"],
          metric,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_vector_distance",
        });
      }
    },
  };
}

export function createVectorNormalizeTool(): ToolDefinition {
  return {
    name: "pg_vector_normalize",
    description: "Normalize a vector to unit length.",
    group: "vector",
    inputSchema: NormalizeSchemaBase,
    outputSchema: VectorNormalizeOutputSchema,
    annotations: readOnly("Normalize Vector"),
    icons: getToolIcons("vector", readOnly("Normalize Vector")),
    handler: (params: unknown, _context: RequestContext) => {
      try {
        const parsed = NormalizeSchema.parse(params ?? {});

        if (!parsed.vector) {
          return Promise.resolve({
            success: false,
            error: "Validation error: vector is required",
            code: "VALIDATION_ERROR",
            category: "validation",
            recoverable: false,
            suggestion: "Provide a vector array to normalize, e.g., [3, 4]",
          });
        }

        const magnitude = Math.sqrt(
          parsed.vector.reduce((sum, x) => sum + x * x, 0),
        );

        if (magnitude === 0) {
          return Promise.resolve({
            success: false,
            error: "Cannot normalize a zero vector (all values are 0)",
            code: "VALIDATION_ERROR",
            category: "validation",
            recoverable: false,
            suggestion: "Provide a vector with at least one non-zero value",
            magnitude: 0,
          });
        }

        const normalized = parsed.vector.map((x) => x / magnitude);

        return Promise.resolve({ success: true, normalized, magnitude });
      } catch (error: unknown) {
        return Promise.resolve(
          formatHandlerErrorResponse(error, { tool: "pg_vector_normalize" }),
        );
      }
    },
  };
}
