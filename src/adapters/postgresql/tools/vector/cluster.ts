/**
 * PostgreSQL pgvector - Cluster Analysis
 *
 * K-means clustering on vector columns.
 * 1 tool total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";

import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { checkVectorColumnType, parseVector, truncateVector } from "./data.js";
import { parseSchemaAndTable } from "./data-insert-helpers.js";
import { asString } from "../../../../utils/type-guards.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import {
  buildProgressContext,
  sendProgress,
  type ProgressContext,
} from "../../../../utils/progress-utils.js";
import {
  VectorClusterOutputSchema,
  VectorClusterSchemaBase,
  VectorClusterSchema,
} from "../../schemas/index.js";

/**
 * Execute K-means iterations until convergence or maxIter.
 */
async function runKMeansIterations(
  adapter: PostgresAdapter,
  clusterSql: string,
  initialCentroids: string[],
  maxIter: number,
  progress: ProgressContext | undefined,
): Promise<{
  centroids: string[];
  iterationsRun: number;
  converged: boolean;
  aborted: boolean;
}> {
  let centroids = [...initialCentroids].sort();
  let stopped = false;
  let iterationsRun = 0;
  let converged = false;
  let aborted = false;
  await runSequential(
    Array.from({ length: maxIter }, (_, i) => i),
    async (iterIndex) => {
      if (stopped || progress?.signal?.aborted === true) {
        if (progress?.signal?.aborted === true && !converged) aborted = true;
        stopped = true;
        return;
      }
      const result = await adapter.executeQuery(clusterSql, [centroids]);
      iterationsRun = iterIndex + 1;
      const nextCentroids = (result.rows ?? [])
        .map((r: Record<string, unknown>) => asString(r["new_centroid"]))
        .sort();
      const iterConverged =
        nextCentroids.length === centroids.length &&
        nextCentroids.every((c, idx) => c === centroids[idx]);
      centroids = nextCentroids;
      await sendProgress(
        progress,
        iterationsRun,
        maxIter,
        `K-means iteration ${String(iterationsRun)} of ${String(maxIter)}...`,
      );
      if (iterConverged) {
        converged = true;
        stopped = true;
      }
    },
  );
  return { centroids, iterationsRun, converged, aborted };
}

function formatClusterCentroids(
  centroids: string[],
): Record<string, unknown>[] {
  return centroids.map((c) => {
    const parsedVec = parseVector(c);
    if (parsedVec === null) {
      return { vector: c };
    }
    if (parsedVec.length > 10) {
      const truncated = truncateVector(parsedVec, 10);
      return {
        preview: truncated.preview,
        dimensions: truncated.dimensions,
        truncated: truncated.truncated,
      };
    }
    return { vector: parsedVec };
  });
}

function validateClusterBounds(
  maxIter: number,
  sample: number,
): Record<string, unknown> | null {
  if (!Number.isSafeInteger(maxIter) || maxIter < 1 || maxIter > 100) {
    return {
      success: false,
      error: `Validation error: iterations must be an integer between 1 and 100, received "${String(maxIter)}"`,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      suggestion: "Provide an integer value between 1 and 100 for iterations",
    };
  }
  if (!Number.isSafeInteger(sample) || sample < 1 || sample > 100_000) {
    return {
      success: false,
      error: `Validation error: sampleSize must be an integer between 1 and 100000, received "${String(sample)}"`,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      suggestion:
        "Provide an integer value between 1 and 100000 for sampleSize",
    };
  }
  return null;
}

function validateClusterParams(
  k: number | undefined,
  table: string,
  column: string,
): Record<string, unknown> | null {
  if (k === undefined) {
    throw new ValidationError("k (or clusters alias) is required");
  }
  if (!Number.isSafeInteger(k) || k < 1 || k > 100) {
    return {
      success: false,
      error: `Validation error: k must be an integer between 1 and 100, received "${String(k)}"`,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      suggestion: "Provide an integer value between 1 and 100 for k (typically between 2 and 20)",
    };
  }
  if (table === "" || column === "") {
    return {
      success: false,
      error:
        table === ""
          ? "table (or tableName) parameter is required"
          : "column (or col) parameter is required",
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      suggestion:
        table === ""
          ? "Provide a valid table name via table or tableName"
          : "Provide a valid vector column name via column or col",
      requiredParams: ["table", "column"],
    };
  }
  return null;
}

function buildClusterSql(
  tableName: string,
  columnName: string,
  sample: number,
): string {
  return `
    WITH sample_vectors AS (
      SELECT ${columnName} as vec
      FROM ${tableName}
      WHERE ${columnName} IS NOT NULL
      LIMIT ${String(sample)}
    ),
    centroids AS (
      SELECT unnest($1::vector[]) as centroid
    )
    SELECT AVG(s.vec) as new_centroid
    FROM sample_vectors s
    CROSS JOIN LATERAL (
      SELECT centroid
      FROM centroids
      ORDER BY s.vec <-> centroid
      LIMIT 1
    ) c
    GROUP BY c.centroid
    ORDER BY c.centroid
  `;
}

async function handleVectorCluster(
  adapter: PostgresAdapter,
  params: unknown,
  context: RequestContext,
): Promise<unknown> {
  try {
    const parsed = VectorClusterSchema.parse(params);
    const paramErr = validateClusterParams(parsed.k, parsed.table, parsed.column);
    if (paramErr !== null) return paramErr;
    const k = parsed.k ?? 0;

    const maxIter = parsed.iterations ?? 10;
    const sample = parsed.sampleSize ?? 10000;
    const boundsErr = validateClusterBounds(maxIter, sample);
    if (boundsErr !== null) return boundsErr;
    const { resolvedTable, resolvedSchema } = parseSchemaAndTable(parsed.table, parsed.schema);
    const schemaName = resolvedSchema !== undefined && resolvedSchema.trim() !== "" ? resolvedSchema : "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    const columnName = sanitizeIdentifier(parsed.column);

    const typeCheck = await checkVectorColumnType(
      adapter,
      resolvedTable,
      parsed.column,
      schemaName,
    );
    if (!typeCheck.ok) return typeCheck.error;

    const sampleResult = await adapter.executeQuery(
      `SELECT vec FROM (SELECT ${columnName} as vec FROM ${tableName} WHERE ${columnName} IS NOT NULL LIMIT ${String(sample)}) sub ORDER BY RANDOM() LIMIT ${String(k)}`,
    );
    const vectors = (sampleResult.rows ?? []).map((r) => asString(r["vec"]));
    if (vectors.length < k) {
      return {
        success: false,
        error: `Cannot create ${String(k)} clusters with only ${String(vectors.length)} data points. Reduce k to at most ${String(vectors.length)} or increase sampleSize.`,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        suggestion: `Reduce k to at most ${String(vectors.length)} or increase sampleSize.`,
        k,
        availableDataPoints: vectors.length,
        sampleSize: sample,
      };
    }

    const progress = buildProgressContext(context);
    await sendProgress(progress, 0, maxIter, "Starting K-means clustering...");

    const run = await runKMeansIterations(
      adapter,
      buildClusterSql(tableName, columnName, sample),
      vectors.slice(0, k),
      maxIter,
      progress,
    );
    if (run.aborted) {
      return {
        success: false,
        error: "K-means clustering was aborted before completing.",
        code: "ABORTED",
        category: "internal",
        suggestion: "Retry with a smaller sampleSize or fewer iterations.",
        recoverable: true,
        iterations: run.iterationsRun,
      };
    }
    return {
      success: true,
      k,
      iterations: run.iterationsRun,
      converged: run.converged,
      sampleSize: sample,
      centroids: formatClusterCentroids(run.centroids),
      note: "For production clustering, consider using specialized libraries",
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_vector_cluster" });
  }
}

export function createVectorClusterTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_cluster",
    description:
      "Perform K-means clustering on vectors. Returns cluster centroids only (not row assignments). To assign rows to clusters, compare row vectors to centroids using pg_vector_distance.",
    group: "vector",
    inputSchema: VectorClusterSchemaBase,
    outputSchema: VectorClusterOutputSchema,
    annotations: readOnly("Vector Cluster"),
    icons: getToolIcons("vector", readOnly("Vector Cluster")),
    handler: async (params: unknown, context: RequestContext) =>
      handleVectorCluster(adapter, params, context),
  };
}
