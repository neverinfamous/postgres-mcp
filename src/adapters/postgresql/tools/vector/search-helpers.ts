/**
 * PostgreSQL pgvector - Search & Index Helpers
 *
 * [INTENT]: Pure pgvector index config builder (ops class, WITH clause, bounded index name).
 * [INVARIANT]: Enforces positive safe-integer bounds on `lists`/`m`/`efConstruction`
 * and truncates auto-generated index names to 63 UTF-8 bytes via `makeBoundedCatalogIndexName`.
 */

import {
  makeBoundedCatalogIndexName,
  sanitizeIdentifier,
} from "../../../../utils/identifiers.js";
import { ValidationError } from "../../../../types/errors.js";

const INDEX_OPS_MAP: Record<string, string> = {
  l2: "vector_l2_ops",
  cosine: "vector_cosine_ops",
  inner_product: "vector_ip_ops",
};

export interface VectorIndexConfig {
  indexNameRaw: string;
  indexName: string;
  opsClass: string;
  withClause: string;
  appliedParams: Record<string, number>;
}

export function buildVectorIndexConfig(
  table: string,
  column: string,
  indexType: "ivfflat" | "hnsw",
  metric: string,
  customIndexName: string | undefined,
  lists: number | undefined,
  m: number | undefined,
  efConstruction: number | undefined,
): VectorIndexConfig {
  const metricSuffix = metric !== "l2" ? `_${metric}` : "";
  const indexNameRaw =
    customIndexName ??
    makeBoundedCatalogIndexName(
      `idx_${table}_${column}_${indexType}${metricSuffix}`,
      new Set(),
    );
  const isIvfflat = indexType === "ivfflat";
  const resolvedLists = lists ?? 100;
  const resolvedM = m ?? 16;
  const resolvedEf = efConstruction ?? 64;
  if (
    !Number.isSafeInteger(resolvedLists) ||
    resolvedLists < 1 ||
    !Number.isSafeInteger(resolvedM) ||
    resolvedM < 1 ||
    !Number.isSafeInteger(resolvedEf) ||
    resolvedEf < 1
  ) {
    throw new ValidationError(
      "Index parameters (lists, m, efConstruction) must be positive integers",
    );
  }
  const appliedParams = isIvfflat
    ? { lists: resolvedLists }
    : { m: resolvedM, efConstruction: resolvedEf };
  const withClause = isIvfflat
    ? `WITH(lists = ${String(resolvedLists)})`
    : `WITH(m = ${String(resolvedM)}, ef_construction = ${String(resolvedEf)})`;
  return {
    indexNameRaw,
    indexName: sanitizeIdentifier(indexNameRaw),
    opsClass: INDEX_OPS_MAP[metric] ?? "vector_l2_ops",
    withClause,
    appliedParams,
  };
}
