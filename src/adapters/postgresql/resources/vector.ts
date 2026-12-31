/**
 * pgvector Status Resource
 *
 * Provides pgvector extension status, vector columns, and index information.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type { ResourceDefinition } from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import { stringifyWithTokenEstimate } from "../../../utils/tokens.js";
import { toStr } from "../../../utils/query-helpers.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  MAX_ERROR_SCAN_CHARS,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import { fenceMetadataComment } from "../metadata-fencing.js";
import {
  createEmptyVectorData,
  findUnindexedVectorColumns,
  populateFencedVectorData,
  recordVectorTruncationNotes,
  type VectorColumn,
  type VectorIndex,
  type VectorResourceData,
} from "./vector-helpers.js";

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
     JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY((idx.indkey::int2[])[0 : idx.indnkeyatts - 1])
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
      MAX_ERROR_SCAN_CHARS,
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
