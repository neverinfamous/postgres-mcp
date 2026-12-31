/**
 * pgvector Status Resource Helpers
 *
 * Pure data structures, unindexed-column analysis, recommendation builders,
 * and egress metadata fencing helpers for `postgres://vector`.
 */

import {
  InvalidIdentifierError,
  makeBoundedCatalogIndexName,
  quoteCatalogIdentifier,
} from "../../../utils/identifiers.js";
import { SMALL_TABLE_THRESHOLD } from "../../../utils/query-helpers.js";
import { asString } from "../../../utils/type-guards.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../metadata-fencing.js";

export interface VectorColumn {
  schema: string;
  table: string;
  column: string;
  dimensions: number;
  rowCount: number;
}

export interface VectorIndex {
  schema: string;
  table: string;
  indexName: string;
  indexType: string;
  column: string;
  size: string;
  options: string | null;
}

export interface UnindexedVectorColumn {
  column: string;
  suggestedHnswSql: string;
  suggestedIvfflatSql: string;
}

export interface VectorResourceData {
  extensionInstalled: boolean;
  extensionVersion: string | null;
  vectorColumns: VectorColumn[];
  columnCount: number;
  indexes: VectorIndex[];
  indexCount: number;
  hnswIndexCount: number;
  ivfflatIndexCount: number;
  unindexedColumns: UnindexedVectorColumn[];
  truncated: boolean;
  indexTypeGuidance?: {
    hnsw: string;
    ivfflat: string;
    recommendation: string;
  };
  recommendations: string[];
  error?: string;
}

export function createEmptyVectorData(): VectorResourceData {
  return {
    extensionInstalled: false,
    extensionVersion: null,
    vectorColumns: [],
    columnCount: 0,
    indexes: [],
    indexCount: 0,
    hnswIndexCount: 0,
    ivfflatIndexCount: 0,
    unindexedColumns: [],
    truncated: false,
    recommendations: [],
  };
}

export function findUnindexedVectorColumns(
  vectorColumns: readonly VectorColumn[],
  indexes: readonly VectorIndex[],
  existingIndexRows: readonly Record<string, unknown>[],
): {
  unindexedColumns: UnindexedVectorColumn[];
  unindexedKeys: Set<string>;
  smallTableCount: number;
} {
  const indexedColumns = new Set(
    indexes.map((i) => JSON.stringify([i.schema, i.table, i.column])),
  );
  const existingIndexNames = new Set(
    existingIndexRows.map((r) => asString(r["indexname"])),
  );

  const unindexedCols = vectorColumns.filter(
    (c) =>
      !indexedColumns.has(JSON.stringify([c.schema, c.table, c.column])) &&
      c.rowCount >= SMALL_TABLE_THRESHOLD,
  );
  const smallTableCount = vectorColumns.filter(
    (c) =>
      !indexedColumns.has(JSON.stringify([c.schema, c.table, c.column])) &&
      c.rowCount < SMALL_TABLE_THRESHOLD,
  ).length;

  const unindexedColumns: UnindexedVectorColumn[] = [];
  for (const c of unindexedCols) {
    const hnswName = makeBoundedCatalogIndexName(
      `idx_${c.table}_${c.column}_hnsw`,
      existingIndexNames,
    );
    existingIndexNames.add(hnswName);
    const ivfflatName = makeBoundedCatalogIndexName(
      `idx_${c.table}_${c.column}_ivfflat`,
      existingIndexNames,
    );
    existingIndexNames.add(ivfflatName);
    try {
      const qSchema = quoteCatalogIdentifier(c.schema);
      const qTable = quoteCatalogIdentifier(c.table);
      const qCol = quoteCatalogIdentifier(c.column);
      unindexedColumns.push({
        column: `${c.schema}.${c.table}.${c.column}`,
        suggestedHnswSql: `CREATE INDEX IF NOT EXISTS ${quoteCatalogIdentifier(hnswName)} ON ${qSchema}.${qTable} USING hnsw (${qCol} vector_cosine_ops);`,
        suggestedIvfflatSql: `CREATE INDEX IF NOT EXISTS ${quoteCatalogIdentifier(ivfflatName)} ON ${qSchema}.${qTable} USING ivfflat (${qCol} vector_l2_ops) WITH (lists = 100);`,
      });
    } catch (err: unknown) {
      if (!(err instanceof InvalidIdentifierError)) throw err;
      unindexedColumns.push({
        column: `${c.schema}.${c.table}.${c.column}`,
        suggestedHnswSql:
          "-- Create HNSW index manually (identifier could not be safely quoted)",
        suggestedIvfflatSql:
          "-- Create IVFFlat index manually (identifier could not be safely quoted)",
      });
    }
  }

  return {
    unindexedColumns,
    unindexedKeys: new Set(
      unindexedCols.map((c) => JSON.stringify([c.schema, c.table, c.column])),
    ),
    smallTableCount,
  };
}

export function fenceQualifiedColumn(qualified: string, nonce: string): string {
  const parts = qualified.split(".");
  return parts.length === 3
    ? parts.map((p) => fenceMetadataIdentifier(p, nonce)).join(".")
    : fenceMetadataIdentifier(qualified, nonce);
}

export function populateVectorRecommendations(
  result: VectorResourceData,
  smallTableCount: number,
  nonce: string,
  indexesTruncated: boolean,
  unindexedKeys: ReadonlySet<string> = new Set(),
): void {
  if (result.columnCount === 0) {
    result.recommendations.push(
      "No vector columns found. Use pg_vector_add_column to add vector columns to tables.",
    );
  }
  if (result.unindexedColumns.length > 0) {
    const columnNames = result.unindexedColumns
      .slice(0, 3)
      .map((c) => fenceQualifiedColumn(c.column, nonce))
      .join(", ");
    const ellipsis = result.unindexedColumns.length > 3 ? "..." : "";
    result.recommendations.push(
      `${String(result.unindexedColumns.length)} vector column(s) on larger tables without indexes: ${columnNames}${ellipsis}. See unindexedColumns for ready-to-use CREATE INDEX SQL.`,
    );
  }
  if (smallTableCount > 0 && result.unindexedColumns.length === 0) {
    result.recommendations.push(
      `${String(smallTableCount)} unindexed vector column(s) on small tables (<${String(SMALL_TABLE_THRESHOLD)} rows). Indexes optional for small tables.`,
    );
  }

  for (const col of result.vectorColumns) {
    const isUnindexed = unindexedKeys.has(
      JSON.stringify([col.schema, col.table, col.column]),
    );
    if (col.rowCount > 100000 && isUnindexed) {
      result.recommendations.push(
        `Large unindexed vector column: ${fenceMetadataIdentifier(col.table, nonce)}.${fenceMetadataIdentifier(col.column, nonce)} (${String(col.rowCount)} rows). HNSW index strongly recommended.`,
      );
    }
  }

  if (
    !indexesTruncated &&
    result.ivfflatIndexCount > 0 &&
    result.hnswIndexCount === 0
  ) {
    result.recommendations.push(
      "Using IVFFlat indexes only. Consider HNSW for better query performance (higher build cost).",
    );
  }

  result.indexTypeGuidance = {
    hnsw: "HNSW (Hierarchical Navigating Small Worlds): Higher recall, faster queries. Best for most use cases. Higher memory and build time. Recommended for production.",
    ivfflat:
      'IVFFlat (Inverted File with Flat compression): Faster to build, lower memory. Requires tuning "lists" parameter (sqrt(rows) recommended). Better for prototyping or resource-constrained environments.',
    recommendation: indexesTruncated
      ? "Vector index catalog exceeded 200 entries; index-type exclusivity guidance skipped."
      : result.indexCount === 0
        ? "Start with HNSW for best query performance. Use IVFFlat if build time or memory is a constraint."
        : result.hnswIndexCount > 0 && result.ivfflatIndexCount === 0
          ? "Using HNSW indexes - optimal for query performance."
          : result.ivfflatIndexCount > 0 && result.hnswIndexCount === 0
            ? "Using IVFFlat indexes only. Consider migrating to HNSW for better query performance."
            : "Mixed index types detected. Consider migrating IVFFlat to HNSW for consistent performance.",
  };
}

export function populateFencedVectorData(
  result: VectorResourceData,
  vectorColumns: VectorColumn[],
  indexes: VectorIndex[],
  unindexedColumns: UnindexedVectorColumn[],
  unindexedKeys: ReadonlySet<string>,
  smallTableCount: number,
  nonce: string,
  indexesTruncated: boolean,
): void {
  const rawRecommendations: string[] = [];
  const tempResult: VectorResourceData = {
    ...result,
    vectorColumns,
    columnCount: vectorColumns.length,
    indexes,
    indexCount: indexes.length,
    hnswIndexCount: indexes.filter((i) => i.indexType === "hnsw").length,
    ivfflatIndexCount: indexes.filter((i) => i.indexType === "ivfflat").length,
    unindexedColumns,
    recommendations: rawRecommendations,
  };
  populateVectorRecommendations(
    tempResult,
    smallTableCount,
    nonce,
    indexesTruncated,
    unindexedKeys,
  );

  // [INVARIANT]: Fence catalog identifiers and pg_get_indexdef SQL only at egress after raw lookups finish.
  result.columnCount = tempResult.columnCount;
  result.indexCount = tempResult.indexCount;
  result.hnswIndexCount = tempResult.hnswIndexCount;
  result.ivfflatIndexCount = tempResult.ivfflatIndexCount;
  result.vectorColumns = vectorColumns.map((c) => ({
    ...c,
    schema: fenceMetadataIdentifier(c.schema, nonce),
    table: fenceMetadataIdentifier(c.table, nonce),
    column: fenceMetadataIdentifier(c.column, nonce),
  }));
  result.indexes = indexes.map((idx) => ({
    ...idx,
    schema: fenceMetadataIdentifier(idx.schema, nonce),
    table: fenceMetadataIdentifier(idx.table, nonce),
    indexName: fenceMetadataIdentifier(idx.indexName, nonce),
    column: fenceMetadataIdentifier(idx.column, nonce),
    options:
      idx.options !== null ? fenceMetadataSqlExpr(idx.options, nonce) : null,
  }));
  result.unindexedColumns = unindexedColumns.map((u) => ({
    column: fenceQualifiedColumn(u.column, nonce),
    suggestedHnswSql: u.suggestedHnswSql.trimStart().startsWith("--")
      ? fenceMetadataComment(u.suggestedHnswSql, nonce)
      : fenceMetadataSqlExpr(u.suggestedHnswSql, nonce),
    suggestedIvfflatSql: u.suggestedIvfflatSql.trimStart().startsWith("--")
      ? fenceMetadataComment(u.suggestedIvfflatSql, nonce)
      : fenceMetadataSqlExpr(u.suggestedIvfflatSql, nonce),
  }));
  if (tempResult.indexTypeGuidance !== undefined) {
    result.indexTypeGuidance = tempResult.indexTypeGuidance;
  }
  result.recommendations = rawRecommendations;
}

export function recordVectorTruncationNotes(
  result: VectorResourceData,
  columnsTruncated: boolean,
  catalogsTruncated: boolean,
): void {
  if (columnsTruncated) {
    result.truncated = true;
    result.recommendations.push(
      "Vector column analysis stopped at 200 columns (additional columns were not inspected).",
    );
  }
  if (catalogsTruncated) {
    result.truncated = true;
    result.recommendations.push(
      "Unindexed vector column analysis was skipped because the index catalog query reached its LIMIT (200 vector / 500 total indexes).",
    );
  }
}
