/**
 * PostgreSQL Resource - Document Store
 *
 * Lists JSONB document collections in the current schema.
 */
import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import { logger } from "../../../utils/logger.js";
import { asNumber } from "../../../utils/type-guards.js";
import { MEDIUM_PRIORITY } from "../../../utils/resource-annotations.js";
import { fenceMetadataIdentifier } from "../metadata-fencing.js";

export function createDocstoreResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://docstore",
    name: "Document Store Collections",
    description: "JSONB document collections in the current schema",
    mimeType: "application/json",
    annotations: MEDIUM_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      try {
        const result = await adapter.executeQuery(`
          SELECT
            t.table_name AS collection_name,
            pg_stat_get_live_tuples(c.oid) AS row_count,
            pg_size_pretty(pg_total_relation_size(c.oid)) AS size
          FROM information_schema.tables t
          JOIN pg_class c ON c.relname = t.table_name
          JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.table_schema
          WHERE t.table_schema = current_schema()
            AND c.relkind IN ('r', 'p', 'm')
            AND EXISTS (
              SELECT 1 FROM information_schema.columns c1
              WHERE c1.table_schema = t.table_schema AND c1.table_name = t.table_name
                AND c1.column_name = 'doc' AND c1.udt_name = 'jsonb'
            )
            AND EXISTS (
              SELECT 1 FROM information_schema.columns c2
              WHERE c2.table_schema = t.table_schema AND c2.table_name = t.table_name
                AND c2.column_name = '_id'
            )
          ORDER BY t.table_name
          LIMIT 101
        `);

        const rawRows = result.rows ?? [];
        const truncated = rawRows.length > 100;
        const nonce = createResponseFenceNonce();
        const collections = rawRows.slice(0, 100).map((row) => ({
          ...row,
          row_count: asNumber(row["row_count"]),
          ...(typeof row["collection_name"] === "string"
            ? {
                collection_name: fenceMetadataIdentifier(
                  row["collection_name"],
                  nonce,
                ),
              }
            : {}),
        }));
        return {
          collectionCount: collections.length,
          ...(truncated ? { truncated: true } : {}),
          collections,
          note: "JSONB document collections detected by convention (doc JSONB + _id column)",
        };
      } catch (err: unknown) {
        const message = (err instanceof Error ? err.message : String(err)).slice(
          0,
          8192,
        );
        const sanitized = sanitizeLogText(redactPgSqlLiterals(message));
        logger.warn("Document store resource query failed", {
          error: sanitized.slice(0, 1024),
        });
        return {
          collectionCount: 0,
          collections: [],
          error: fenceUntrustedContent(sanitized, 4096),
        };
      }
    },
  };
}
