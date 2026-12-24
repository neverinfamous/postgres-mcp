/**
 * pgvector Status Resource
 *
 * Provides pgvector extension status, vector columns, and index information.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type { ResourceDefinition } from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import { stringifyWithTokenEstimate } from "../../../utils/tokens.js";
import {
  InvalidIdentifierError,
  makeBoundedCatalogIndexName,
  quoteCatalogIdentifier,
} from "../../../utils/identifiers.js";
import { toStr, SMALL_TABLE_THRESHOLD } from "../../../utils/query-helpers.js";
import { asString } from "../../../utils/type-guards.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../metadata-fencing.js";

interface VectorColumn {
  schema: string;
  table: string;
  column: string;
  dimensions: number;
  rowCount: number;
}

interface VectorIndex {
  schema: string;
  table: string;
  indexName: string;
  indexType: string;
  column: string;
  size: string;
  options: string | null;
}

interface UnindexedVectorColumn {
  column: string;
  suggestedHnswSql: string;
  suggestedIvfflatSql: string;
}

interface VectorResourceData {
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

function createEmptyVectorData(): VectorResourceData {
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

async function fetchVectorColumns(
  adapter: PostgresAdapter,
): Promise<{ vectorColumns: VectorColumn[]; truncated: boolean }> {
  const columnsResult = await adapter.executeQuery(
    `SELECT n.nspname as schema_name, c.relname as table_name,
            a.attname as column_name,
            COALESCE(
                (regexp_match(format_type(a.atttypid, a.atttypmod), 'vector\\((\\d+)\\)'))[1]::int,
                0
            ) as dimensions,
            COALESCE(s.n_live_tup, 0) as row_count
     FROM pg_attribute a
     JOIN pg_class c ON a.attrelid = c.oid
     JOIN pg_namespace n ON c.relnamespace = n.oid
     JOIN pg_type t ON a.atttypid = t.oid
     LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
     WHERE t.typname = 'vector'
       AND c.relkind IN ('r', 'p', 'm')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY n.nspname, c.relname, a.attname
     LIMIT 201`,
  );

  const rawRows = columnsResult.rows ?? [];
  const truncated = rawRows.length > 200;
  const vectorColumns = rawRows.slice(0, 200).map((row) => ({
    schema: toStr(row["schema_name"]),
    table: toStr(row["table_name"]),
    column: toStr(row["column_name"]),
    dimensions: Number(row["dimensions"] ?? 0),
    rowCount: Number(row["row_count"] ?? 0),
  }));
  return { vectorColumns, truncated };
}

async function fetchVectorIndexes(
  adapter: PostgresAdapter,
): Promise<VectorIndex[]> {
  const indexResult = await adapter.executeQuery(
    `SELECT n.nspname as schema_name, t.relname as table_name,
            i.relname as index_name, am.amname as index_type,
            a.attname as column_name,
            pg_size_pretty(pg_relation_size(i.oid)) as index_size,
            LEFT(pg_get_indexdef(idx.indexrelid), 8193) as options
     FROM pg_index idx
     JOIN pg_class i ON idx.indexrelid = i.oid
     JOIN pg_class t ON idx.indrelid = t.oid
     JOIN pg_namespace n ON t.relnamespace = n.oid
     JOIN pg_am am ON i.relam = am.oid
     JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(idx.indkey)
     WHERE am.amname IN ('hnsw', 'ivfflat')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')
     ORDER BY n.nspname, t.relname, i.relname, a.attname
     LIMIT 201`,
  );

  return (indexResult.rows ?? []).map((row) => ({
    schema: toStr(row["schema_name"]),
    table: toStr(row["table_name"]),
    indexName: toStr(row["index_name"]),
    indexType: toStr(row["index_type"]),
    column: toStr(row["column_name"]),
    size: toStr(row["index_size"]) || "0 bytes",
    options: typeof row["options"] === "string" ? row["options"] : null,
  }));
}

function findUnindexedVectorColumns(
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
    unindexedKeys: new Set(unindexedCols.map((c) => JSON.stringify([c.schema, c.table, c.column]))),
    smallTableCount,
  };
}

function fenceQualifiedColumn(qualified: string, nonce: string): string {
  const parts = qualified.split(".");
  return parts.length === 3
    ? parts.map((p) => fenceMetadataIdentifier(p, nonce)).join(".")
    : fenceMetadataIdentifier(qualified, nonce);
}

function populateVectorRecommendations(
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

  const unindexedSet = unindexedKeys;
  for (const col of result.vectorColumns) {
    const isUnindexed = unindexedSet.has(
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

function populateFencedVectorData(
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

function recordVectorTruncationNotes(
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

async function populateVectorData(
  adapter: PostgresAdapter,
  result: VectorResourceData,
  nonce: string,
): Promise<void> {
  try {
    const [colRes, indexes, existingIdxRes] = await Promise.all([
      fetchVectorColumns(adapter),
      fetchVectorIndexes(adapter),
      adapter.executeQuery(
        `SELECT indexname FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY indexname, schemaname LIMIT 501`,
      ),
    ]);
    const vectorColumns = colRes.vectorColumns;
    const cappedIndexes = indexes.slice(0, 200);
    const existingIdxRows = existingIdxRes.rows ?? [];
    // [INVARIANT]: Suppress unindexed suggestions when index queries exceed LIMIT to avoid false positives.
    const catalogsTruncated =
      indexes.length > 200 || existingIdxRows.length > 500;
    const { unindexedColumns, unindexedKeys, smallTableCount } =
      catalogsTruncated
        ? {
            unindexedColumns: [],
            unindexedKeys: new Set<string>(),
            smallTableCount: 0,
          }
        : findUnindexedVectorColumns(
            vectorColumns,
            cappedIndexes,
            existingIdxRows,
          );
    populateFencedVectorData(
      result,
      vectorColumns,
      cappedIndexes,
      unindexedColumns,
      unindexedKeys,
      smallTableCount,
      nonce,
      indexes.length > 200,
    );
    recordVectorTruncationNotes(result, colRes.truncated, catalogsTruncated);
  } catch (err: unknown) {
    const message = (err instanceof Error ? err.message : String(err)).slice(
      0,
      8192,
    );
    result.error = fenceUntrustedContent(
      sanitizeLogText(redactPgSqlLiterals(message)),
      4096,
      nonce,
    );
    result.recommendations.push(
      "Error querying pgvector data. Check permissions on vector columns and indexes.",
    );
  }
}

export function createVectorResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://vector",
    name: "pgvector Status",
    description:
      "pgvector extension status, vector columns, index types, and performance recommendations",
    mimeType: "application/json",
    annotations: LOW_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (): Promise<string> => {
      const result = createEmptyVectorData();
      const extCheck = await adapter.executeQuery(
        `SELECT extversion FROM pg_extension WHERE extname = 'vector'`,
      );
      if (!extCheck.rows || extCheck.rows.length === 0) {
        result.recommendations.push(
          "pgvector extension is not installed. Use pg_vector_create_extension to enable vector similarity search.",
        );
        return stringifyWithTokenEstimate(result);
      }

      const nonce = createResponseFenceNonce();
      result.extensionInstalled = true;
      const extVersion = extCheck.rows[0]?.["extversion"];
      result.extensionVersion =
        typeof extVersion === "string"
          ? fenceMetadataComment(extVersion, nonce)
          : null;

      await populateVectorData(adapter, result, nonce);
      return stringifyWithTokenEstimate(result);
    },
  };
}
