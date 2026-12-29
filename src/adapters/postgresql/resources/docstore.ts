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
  MAX_ERROR_SCAN_CHARS,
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
            c.relname AS collection_name,
            pg_stat_get_live_tuples(c.oid) AS row_count,
            pg_size_pretty(pg_total_relation_size(c.oid)) AS size
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema()
            AND c.relkind IN ('r', 'p', 'm')
            AND EXISTS (
              SELECT 1 FROM pg_catalog.pg_attribute a1
              JOIN pg_catalog.pg_type t1 ON t1.oid = a1.atttypid
              WHERE a1.attrelid = c.oid AND a1.attnum > 0 AND NOT a1.attisdropped
                AND a1.attname = 'doc' AND t1.typname = 'jsonb'
            )
            AND EXISTS (
              SELECT 1 FROM pg_catalog.pg_attribute a2
              WHERE a2.attrelid = c.oid AND a2.attnum > 0 AND NOT a2.attisdropped
                AND a2.attname = '_id'
            )
          ORDER BY c.relname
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
          truncated,
          collections,
          note: "JSONB document collections detected by convention (doc JSONB + _id column)",
        };
      } catch (err: unknown) {
        const message = (err instanceof Error ? err.message : String(err)).slice(
          0,
          MAX_ERROR_SCAN_CHARS,
        );
        const sanitized = sanitizeLogText(redactPgSqlLiterals(message));
        logger.warn("Document store resource query failed", {
          error: sanitized.slice(0, 1024),
        });
        const nonce = createResponseFenceNonce();
        return {
          collectionCount: 0,
          truncated: false,
          collections: [],
          error: fenceUntrustedContent(sanitized, 4096, nonce),
        };
      }
    },
  };
}
