/**
 * Pool Resource
 *
 * MCP server connection pool statistics with external pooler detection.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import { logger } from "../../../utils/logger.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
} from "../metadata-fencing.js";

interface ExternalPoolerInfo {
  detected: boolean;
  type: "pgbouncer" | "pgpool" | "none";
  hint?: string;
}

async function detectExternalPooler(
  adapter: PostgresAdapter,
): Promise<ExternalPoolerInfo> {
  const externalPooler: ExternalPoolerInfo = {
    detected: false,
    type: "none",
  };

  try {
    const pgbouncerCheck = await adapter.executeQuery(`
      SELECT COUNT(*) as count FROM pg_database WHERE datname = 'pgbouncer'
    `);
    const hasPgbouncerDb =
      Number(pgbouncerCheck.rows?.[0]?.["count"] ?? 0) > 0;

    if (hasPgbouncerDb) {
      externalPooler.detected = true;
      externalPooler.type = "pgbouncer";
      externalPooler.hint =
        'pgbouncer database detected. Use "SHOW POOLS" on pgbouncer admin database for pooler stats.';
      return externalPooler;
    }

    const appNameCheck = await adapter.executeQuery(`
      SELECT
        COUNT(*) FILTER (WHERE application_name ILIKE '%pgbouncer%') as pgbouncer_count,
        COUNT(*) FILTER (WHERE application_name ILIKE '%pgpool%') as pgpool_count,
        COUNT(*) as count
      FROM pg_stat_activity
      WHERE application_name ILIKE '%pgbouncer%' OR application_name ILIKE '%pgpool%'
    `);
    const appRow = appNameCheck.rows?.[0];
    const pgbouncerCount = Number(appRow?.["pgbouncer_count"] ?? 0);
    const pgpoolCount = Number(appRow?.["pgpool_count"] ?? 0);
    const totalCount = Number(appRow?.["count"] ?? 0);
    if (pgbouncerCount > 0) {
      externalPooler.detected = true;
      externalPooler.type = "pgbouncer";
      externalPooler.hint =
        "Connections via external pooler detected. This resource shows MCP internal pool stats only.";
    } else if (pgpoolCount > 0) {
      externalPooler.detected = true;
      externalPooler.type = "pgpool";
      externalPooler.hint =
        "Connections via external pooler detected. This resource shows MCP internal pool stats only.";
    } else if (totalCount > 0) {
      externalPooler.detected = true;
      externalPooler.type = "pgbouncer";
      externalPooler.hint =
        "Connections via external pooler detected. This resource shows MCP internal pool stats only.";
    }
  } catch (err: unknown) {
    const message = (err instanceof Error ? err.message : String(err)).slice(
      0,
      8192,
    );
    const sanitized = sanitizeLogText(redactPgSqlLiterals(message));
    logger.warn("External pooler detection failed", {
      error: sanitized.slice(0, 1024),
    });
  }

  return externalPooler;
}

function sanitizePoolHealth(
  rawHealth: Awaited<
    ReturnType<NonNullable<ReturnType<PostgresAdapter["getPool"]>>["checkHealth"]>
  >,
): Record<string, unknown> {
  const nonce = createResponseFenceNonce();
  return {
    ...rawHealth,
    ...(typeof rawHealth.error === "string" && rawHealth.error !== ""
      ? {
          error: fenceUntrustedContent(
            sanitizeLogText(redactPgSqlLiterals(rawHealth.error.slice(0, 8192))),
            4096,
            nonce,
          ),
        }
      : {}),
    ...(typeof rawHealth.version === "string" && rawHealth.version !== ""
      ? { version: fenceMetadataComment(rawHealth.version, nonce) }
      : {}),
    ...(rawHealth.details !== undefined
      ? {
          details: {
            ...rawHealth.details,
            ...(typeof rawHealth.details["database"] === "string" &&
            rawHealth.details["database"] !== ""
              ? {
                  database: fenceMetadataIdentifier(
                    rawHealth.details["database"],
                    nonce,
                  ),
                }
              : {}),
          },
        }
      : {}),
  };
}

export function createPoolResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://pool",
    name: "Connection Pool",
    description:
      "MCP server connection pool statistics with external pooler detection",
    mimeType: "application/json",
    annotations: LOW_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const pool = adapter.getPool();
      if (!pool) {
        return { error: "Pool not initialized" };
      }

      const stats = pool.getStats();
      const health = sanitizePoolHealth(await pool.checkHealth());

      let status: "idle" | "active" | "busy" | "empty";
      if (stats.total === 0) {
        status = "empty";
      } else if (stats.active > 0 && stats.active >= stats.total - 1) {
        status = "busy";
      } else if (stats.active > 0) {
        status = "active";
      } else {
        status = "idle";
      }

      const externalPooler = await detectExternalPooler(adapter);

      let note = "Reports the MCP server internal connection pool.";
      if (status === "empty" || status === "idle") {
        note += " Values of 0 are normal when the pool is idle.";
      }
      if (externalPooler.detected) {
        note += ` External pooler (${externalPooler.type}) detected - see externalPooler.hint for querying pooler stats.`;
      } else {
        note +=
          " For external poolers like PgBouncer, query the pgbouncer admin database directly.";
      }

      return {
        stats,
        health,
        isInitialized: pool.isInitialized(),
        status,
        externalPooler,
        note,
      };
    },
  };
}
