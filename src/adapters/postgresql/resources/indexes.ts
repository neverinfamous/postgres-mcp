/**
 * Indexes Resource
 *
 * Index usage statistics with unused/rarely-used detection and DROP recommendations.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { MEDIUM_PRIORITY } from "../../../utils/resource-annotations.js";
import {
  asBoolean,
  asNullableIsoString,
  asNumber,
  asString,
} from "../../../utils/type-guards.js";
import {
  InvalidIdentifierError,
  quoteCatalogIdentifier,
} from "../../../utils/identifiers.js";
import { createResponseFenceNonce } from "../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataQualifiedIdentifier,
  fenceMetadataSqlExpr,
} from "../metadata-fencing.js";

function tryQuoteIndexTarget(schema: string, indexName: string): string | null {
  try {
    return `${quoteCatalogIdentifier(schema)}.${quoteCatalogIdentifier(indexName)}`;
  } catch (err: unknown) {
    if (err instanceof InvalidIdentifierError) return null;
    throw err;
  }
}
interface IndexRecommendation {
  type:
    | "UNUSED_INDEX"
    | "RARELY_USED"
    | "RECENTLY_CREATED"
    | "EMPTY_TABLE"
    | "HEALTHY"
    | "TRUNCATED";
  priority?: "HIGH" | "MEDIUM" | "LOW" | "INFO";
  index?: string;
  table?: string;
  size?: string;
  scans?: number;
  tableRows?: number;
  action?: string;
  benefit?: string;
  message?: string;
}

interface IndexRow {
  schemaname: string;
  tablename: string;
  indexname: string;
  index_scans: number;
  tuples_read: number;
  tuples_fetched: number;
  index_size: string;
  size_bytes: number;
  last_idx_scan: string | null;
  potentially_new: boolean;
  table_rows: number;
}

function mapIndexRow(row: Record<string, unknown>): IndexRow {
  return {
    schemaname: asString(row["schemaname"]),
    tablename: asString(row["tablename"]),
    indexname: asString(row["indexname"]),
    index_scans: asNumber(row["index_scans"]),
    tuples_read: asNumber(row["tuples_read"]),
    tuples_fetched: asNumber(row["tuples_fetched"]),
    index_size: asString(row["index_size"]),
    size_bytes: asNumber(row["size_bytes"]),
    last_idx_scan: asNullableIsoString(row["last_idx_scan"]),
    potentially_new: asBoolean(row["potentially_new"]),
    table_rows: asNumber(row["table_rows"]),
  };
}

function pushUnusedIndexRecommendations(
  recommendations: IndexRecommendation[],
  trulyUnusedIndexes: readonly IndexRow[],
): void {
  for (const idx of trulyUnusedIndexes.slice(0, 5)) {
    const quotedIndex = tryQuoteIndexTarget(idx.schemaname, idx.indexname);
    recommendations.push({
      type: "UNUSED_INDEX",
      priority: "HIGH",
      index: `${idx.schemaname}.${idx.indexname}`,
      table: idx.tablename,
      size: idx.index_size,
      scans: idx.index_scans,
      action:
        quotedIndex !== null
          ? `DROP INDEX IF EXISTS ${quotedIndex};`
          : "-- Review index manually (identifier could not be safely quoted)",
      benefit: `Reclaim ${idx.index_size} and reduce write overhead`,
    });
  }
}

function buildIndexRecommendations(
  emptyTableIndexes: readonly IndexRow[],
  potentiallyNewIndexes: readonly IndexRow[],
  trulyUnusedIndexes: readonly IndexRow[],
  rarelyUsed: readonly IndexRow[],
  truncated: boolean,
): IndexRecommendation[] {
  const recommendations: IndexRecommendation[] = [];

  for (const idx of emptyTableIndexes.slice(0, 3)) {
    recommendations.push({
      type: "EMPTY_TABLE",
      priority: "INFO",
      index: `${idx.schemaname}.${idx.indexname}`,
      table: idx.tablename,
      size: idx.index_size,
      scans: idx.index_scans,
      tableRows: idx.table_rows,
      message:
        "Index has 0 scans because table is empty. Will be used when data is inserted.",
    });
  }

  for (const idx of potentiallyNewIndexes.slice(0, 3)) {
    recommendations.push({
      type: "RECENTLY_CREATED",
      priority: "LOW",
      index: `${idx.schemaname}.${idx.indexname}`,
      table: idx.tablename,
      size: idx.index_size,
      scans: idx.index_scans,
      tableRows: idx.table_rows,
      message: `Index has 0 scans on active table (${String(idx.table_rows)} rows). May be newly created or for rarely-run queries.`,
    });
  }

  pushUnusedIndexRecommendations(recommendations, trulyUnusedIndexes);

  for (const idx of rarelyUsed.slice(0, 3)) {
    recommendations.push({
      type: "RARELY_USED",
      priority: "MEDIUM",
      index: `${idx.schemaname}.${idx.indexname}`,
      table: idx.tablename,
      size: idx.index_size,
      scans: idx.index_scans,
      action: `-- Review before dropping: ${idx.schemaname}.${idx.indexname}`,
      benefit: `${idx.index_scans.toString()} scans for ${idx.index_size} index`,
    });
  }

  if (truncated) {
    recommendations.push({
      type: "TRUNCATED",
      message:
        "Index analysis stopped at 50 indexes (additional indexes were not inspected)",
    });
  } else if (recommendations.length === 0) {
    recommendations.push({
      type: "HEALTHY",
      message: "No obvious index optimization opportunities found",
    });
  }

  return recommendations;
}

// [INVARIANT]: Fence identifiers only at egress after tryQuoteIndexTarget quotes raw catalog names; analysis inspects LIMIT 51 (50-row cap) while indexDetails displays 20 rows, and PG 16+ last_idx_scan IS NULL guards false DROP INDEX recs.
function fenceIndexesOutput(
  indexes: readonly IndexRow[],
  recommendations: readonly IndexRecommendation[],
): { indexDetails: IndexRow[]; recommendations: IndexRecommendation[] } {
  const nonce = createResponseFenceNonce();
  return {
    indexDetails: indexes.slice(0, 20).map((idx) => ({
      ...idx,
      schemaname: fenceMetadataIdentifier(idx.schemaname, nonce),
      tablename: fenceMetadataIdentifier(idx.tablename, nonce),
      indexname: fenceMetadataIdentifier(idx.indexname, nonce),
    })),
    recommendations: recommendations.map((r) => ({
      ...r,
      ...(r.index !== undefined
        ? { index: fenceMetadataQualifiedIdentifier(r.index, nonce) }
        : {}),
      ...(r.table !== undefined
        ? { table: fenceMetadataIdentifier(r.table, nonce) }
        : {}),
      ...(r.action !== undefined
        ? {
            action: r.action.trimStart().startsWith("--")
              ? fenceMetadataComment(r.action, nonce)
              : fenceMetadataSqlExpr(r.action, nonce),
          }
        : {}),
    })),
  };
}

export function createIndexesResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://indexes",
    name: "Index Statistics",
    description:
      "Index usage statistics with unused/rarely-used detection and DROP recommendations",
    mimeType: "application/json",
    annotations: MEDIUM_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const indexResult = await adapter.executeQuery(`
                SELECT
                    sui.schemaname,
                    sui.relname as tablename,
                    sui.indexrelname as indexname,
                    sui.idx_scan as index_scans,
                    sui.idx_tup_read as tuples_read,
                    sui.idx_tup_fetch as tuples_fetched,
                    pg_size_pretty(pg_relation_size(sui.indexrelid)) as index_size,
                    pg_relation_size(sui.indexrelid) as size_bytes,
                    sui.last_idx_scan,
                    (sui.idx_scan = 0 AND sui.last_idx_scan IS NULL) as potentially_new,
                    COALESCE(sut.n_live_tup, 0) as table_rows
                FROM pg_stat_user_indexes sui
                LEFT JOIN pg_stat_user_tables sut ON sui.relid = sut.relid
                WHERE sui.schemaname NOT IN ('pg_catalog', 'information_schema')
                ORDER BY sui.idx_scan ASC, pg_relation_size(sui.indexrelid) DESC, sui.schemaname, sui.relname, sui.indexrelname
                LIMIT 51
            `);
      const allRows = indexResult.rows ?? [];
      const truncated = allRows.length > 50;
      const indexes = allRows.slice(0, 50).map(mapIndexRow);

      const emptyTableIndexes = indexes.filter(
        (idx) => idx.index_scans === 0 && idx.table_rows === 0,
      );
      const potentiallyNewIndexes = indexes.filter(
        (idx) =>
          idx.index_scans === 0 && idx.potentially_new && idx.table_rows > 0,
      );
      const trulyUnusedIndexes = indexes.filter(
        (idx) =>
          idx.index_scans === 0 &&
          !idx.potentially_new &&
          idx.table_rows > 0 &&
          idx.size_bytes > 1024 * 1024,
      );
      const rarelyUsed = indexes.filter(
        (idx) =>
          idx.index_scans > 0 &&
          idx.index_scans < 100 &&
          idx.size_bytes > 10 * 1024 * 1024,
      );

      const recommendations = buildIndexRecommendations(
        emptyTableIndexes,
        potentiallyNewIndexes,
        trulyUnusedIndexes,
        rarelyUsed,
        truncated,
      );
      const fenced = fenceIndexesOutput(indexes, recommendations);

      return {
        totalIndexes: indexes.length,
        truncated,
        emptyTableIndexes: emptyTableIndexes.length,
        potentiallyNewIndexes: potentiallyNewIndexes.length,
        unusedIndexes: trulyUnusedIndexes.length,
        rarelyUsedIndexes: rarelyUsed.length,
        indexDetails: fenced.indexDetails,
        recommendations: fenced.recommendations,
        summary: `Analyzed ${indexes.length.toString()} indexes. Found ${trulyUnusedIndexes.length.toString()} unused on active tables, ${emptyTableIndexes.length.toString()} on empty tables, ${potentiallyNewIndexes.length.toString()} potentially new, and ${rarelyUsed.length.toString()} rarely-used.`,
      };
    },
  };
}
