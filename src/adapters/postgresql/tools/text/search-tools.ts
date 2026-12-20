/**
 * PostgreSQL Text Tools - LIKE Search & Sentiment
 *
 * LIKE/ILIKE pattern search and basic keyword-based sentiment analysis.
 * 2 tools total.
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
import {
  sanitizeIdentifier,
  sanitizeIdentifiers,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { buildLimitClause } from "../../../../utils/query-helpers.js";
import {
  LikeSearchSchema,
  LikeSearchSchemaBase,
  SentimentSchema,
  SentimentSchemaBase,
  // Output schemas
  TextRowsOutputSchema,
  TextSentimentOutputSchema,
} from "../../schemas/index.js";

// =============================================================================
// pg_like_search
// =============================================================================

function resolveSearchLimit(safeLimit: number | undefined): number {
  if (safeLimit === undefined) return 100;
  if (!Number.isSafeInteger(safeLimit)) {
    throw new ValidationError("limit must be a positive integer", {
      code: "VALIDATION_ERROR",
    });
  }
  if (safeLimit < 0) {
    throw new ValidationError("limit must be non-negative", {
      code: "VALIDATION_ERROR",
    });
  }
  if (safeLimit === 0) {
    throw new ValidationError(
      "limit must be greater than 0 to prevent large payloads. Max limit is 100.",
      { code: "VALIDATION_ERROR" },
    );
  }
  if (safeLimit > 100) {
    throw new ValidationError(
      "limit must not exceed 100 to prevent large payloads",
      { code: "VALIDATION_ERROR" },
    );
  }
  return safeLimit;
}

export function createLikeSearchTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_like_search",
    description:
      "Search text using LIKE patterns. Case-insensitive (ILIKE) by default.",
    group: "text",
    inputSchema: LikeSearchSchemaBase, // Base schema for MCP visibility
    outputSchema: TextRowsOutputSchema,
    annotations: readOnly("LIKE Search"),
    icons: getToolIcons("text", readOnly("LIKE Search")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = LikeSearchSchema.parse(params);

        // preprocessTextParams maps tableName → table when provided; table may still be undefined
        const resolvedTable = parsed.table ?? parsed.tableName;
        if (!resolvedTable) {
          throw new ValidationError(
            "Either 'table' or 'tableName' is required",
          );
        }
        const tableName = sanitizeTableName(resolvedTable, parsed.schema);
        if (!parsed.column || !parsed.pattern) {
          throw new ValidationError("column and pattern are required");
        }
        const columnName = sanitizeIdentifier(parsed.column);
        const selectCols =
          parsed.select !== undefined && parsed.select.length > 0
            ? sanitizeIdentifiers(parsed.select).join(", ")
            : "*";
        const op = parsed.caseSensitive === true ? "LIKE" : "ILIKE";
        const additionalWhere = parsed.where
          ? ` AND (${sanitizeWhereClause(parsed.where)})`
          : "";
        const limitVal = resolveSearchLimit(parsed.limit);
        const limitClause = buildLimitClause(limitVal + 1);

        const sql = `SELECT ${selectCols} FROM ${tableName} WHERE ${columnName} ${op} $1${additionalWhere}${limitClause}`;
        const result = await executeReadOnlyQuery(adapter, sql, [
          parsed.pattern,
        ]);
        const allRows = result.rows ?? [];
        const truncated = allRows.length > limitVal;
        const rows = truncated ? allRows.slice(0, limitVal) : allRows;
        return {
          success: true,
          rows,
          count: rows.length,
          ...(truncated
            ? {
                truncated: true,
                hint: `Results limited to ${String(limitVal)}. Use a higher limit or refine your query.`,
              }
            : {}),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_like_search",
        });
      }
    },
  };
}

// =============================================================================
// pg_text_sentiment
// =============================================================================

const POSITIVE_SENTIMENT_WORDS: readonly string[] = [
  "good",
  "great",
  "excellent",
  "amazing",
  "wonderful",
  "fantastic",
  "love",
  "happy",
  "positive",
  "best",
  "beautiful",
  "awesome",
  "perfect",
  "nice",
  "helpful",
  "thank",
  "thanks",
  "pleased",
  "satisfied",
  "recommend",
  "enjoy",
  "impressive",
  "brilliant",
];

const NEGATIVE_SENTIMENT_WORDS: readonly string[] = [
  "bad",
  "terrible",
  "awful",
  "horrible",
  "worst",
  "hate",
  "angry",
  "disappointed",
  "poor",
  "wrong",
  "problem",
  "issue",
  "fail",
  "failed",
  "broken",
  "useless",
  "waste",
  "frustrating",
  "annoyed",
  "unhappy",
  "negative",
  "complaint",
  "slow",
];

const POSITIVE_SENTIMENT_SET: ReadonlySet<string> = new Set(
  POSITIVE_SENTIMENT_WORDS,
);
const NEGATIVE_SENTIMENT_SET: ReadonlySet<string> = new Set(
  NEGATIVE_SENTIMENT_WORDS,
);

function handleTextSentiment(params: unknown): Promise<unknown> {
  try {
    const parsed = SentimentSchema.parse(params ?? {});
    if (!parsed.text || parsed.text.trim().length === 0) {
      throw new ValidationError("Text must not be empty");
    }
    const words = parsed.text.toLowerCase().split(/\s+/);
    const matchedPositive: string[] = [];
    const matchedNegative: string[] = [];
    for (const rawWord of words) {
      const w = rawWord.replace(/[^a-z]/g, "");
      if (w.length === 0) continue;
      if (POSITIVE_SENTIMENT_SET.has(w)) {
        matchedPositive.push(w);
      } else if (NEGATIVE_SENTIMENT_SET.has(w)) {
        matchedNegative.push(w);
      }
    }

    const positiveScore = matchedPositive.length;
    const negativeScore = matchedNegative.length;
    const totalScore = positiveScore - negativeScore;

    let sentiment: string;
    if (totalScore > 2) sentiment = "very_positive";
    else if (totalScore > 0) sentiment = "positive";
    else if (totalScore < -2) sentiment = "very_negative";
    else if (totalScore < 0) sentiment = "negative";
    else sentiment = "neutral";

    const result: {
      sentiment: string;
      score: number;
      positiveCount: number;
      negativeCount: number;
      confidence: string;
      matchedPositive?: string[];
      matchedNegative?: string[];
    } = {
      sentiment,
      score: totalScore,
      positiveCount: positiveScore,
      negativeCount: negativeScore,
      confidence:
        positiveScore + negativeScore > 3
          ? "high"
          : positiveScore + negativeScore > 1
            ? "medium"
            : "low",
    };

    if (parsed.returnWords) {
      result.matchedPositive = matchedPositive;
      result.matchedNegative = matchedNegative;
    }

    return Promise.resolve({ success: true, ...result });
  } catch (error: unknown) {
    return Promise.resolve(
      formatHandlerErrorResponse(error, {
        tool: "pg_text_sentiment",
      }),
    );
  }
}

/**
 * Basic sentiment analysis using word matching
 */
export function createTextSentimentTool(
  _adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_text_sentiment",
    description:
      "Perform basic sentiment analysis on text using keyword matching.",
    group: "text",
    inputSchema: SentimentSchemaBase,
    outputSchema: TextSentimentOutputSchema,
    annotations: readOnly("Text Sentiment"),
    icons: getToolIcons("text", readOnly("Text Sentiment")),
    handler: (params: unknown, _context: RequestContext) =>
      handleTextSentiment(params),
  };
}
