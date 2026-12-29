/**
 * Replication Resource
 *
 * Primary/replica status, replication slots, WAL status, and lag monitoring.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import {
  MAX_ERROR_SCAN_CHARS,
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import { logger } from "../../../utils/logger.js";
import { getPgSqlState } from "../tools/core/error-helpers.js";
import { fenceMetadataIdentifier } from "../metadata-fencing.js";

interface ReplicationInfo {
  role: string;
  replicationSlots: Record<string, unknown>[];
  replicationStats: Record<string, unknown>[];
  walStatus: Record<string, unknown>;
  replicationDelay?: string;
  statusMessage: string;
  truncated: boolean;
  untrustedClientLabels?: string;
}

function fenceReplicationRows(
  slotRows: readonly Record<string, unknown>[],
  statRows: readonly Record<string, unknown>[],
  nonce: string,
): {
  replicationSlots: Record<string, unknown>[];
  replicationStats: Record<string, unknown>[];
  rawLabels: string[];
} {
  const rawLabels: string[] = [];
  const replicationSlots = slotRows.map((row): Record<string, unknown> => {
    const slotName =
      typeof row["slot_name"] === "string"
        ? sanitizeLogText(row["slot_name"].slice(0, 8192))
        : undefined;
    if (slotName) rawLabels.push(slotName);
    const database =
      typeof row["database"] === "string" ? row["database"] : undefined;
    return {
      ...row,
      ...(slotName !== undefined
        ? { slot_name: fenceUntrustedContent(slotName, 256, nonce) }
        : {}),
      ...(database !== undefined
        ? { database: fenceMetadataIdentifier(database, nonce) }
        : {}),
    };
  });
  const replicationStats = statRows.map((row): Record<string, unknown> => {
    const appName =
      typeof row["application_name"] === "string"
        ? sanitizeLogText(row["application_name"].slice(0, 8192))
        : undefined;
    if (appName) rawLabels.push(appName);
    return {
      ...row,
      ...(appName !== undefined
        ? { application_name: fenceUntrustedContent(appName, 256, nonce) }
        : {}),
    };
  });
  return { replicationSlots, replicationStats, rawLabels };
}

async function fetchPrimaryWalStatus(
  adapter: PostgresAdapter,
): Promise<Record<string, unknown>> {
  const walResult = await adapter
    .executeQuery(`
        SELECT pg_current_wal_lsn() as current_wal_lsn,
               pg_walfile_name(pg_current_wal_lsn()) as current_wal_file
      `)
    .catch((err: unknown) => {
      const state = getPgSqlState(err);
      // [INTENT]: Suppress warn logs for expected SQLSTATEs 25006 (read-only/standby) and 42501 (insufficient privilege).
      if (state !== "25006" && state !== "42501") {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn("Primary WAL position lookup failed", {
          error: sanitizeLogText(redactPgSqlLiterals(msg.slice(0, MAX_ERROR_SCAN_CHARS))).slice(
            0,
            1024,
          ),
        });
      }
      return null;
    });
  return walResult?.rows?.[0] ?? { note: "WAL position unavailable" };
}

const REPLICATION_ROW_LIMIT = 100;

async function fetchPrimaryReplicationState(
  adapter: PostgresAdapter,
  nonce: string,
): Promise<{
  role: string;
  statusMessage: string;
  replicationSlots: Record<string, unknown>[];
  replicationStats: Record<string, unknown>[];
  walStatus: Record<string, unknown>;
  truncated: boolean;
  rawLabels: string[];
}> {
  const [slotsResult, statsResult, walStatus] = await Promise.all([
    adapter.executeQuery(`
        SELECT slot_name, slot_type, database, active,
               restart_lsn, confirmed_flush_lsn, wal_status, safe_wal_size
        FROM pg_replication_slots
        ORDER BY slot_name
        LIMIT ${String(REPLICATION_ROW_LIMIT + 1)}
    `),
    adapter.executeQuery(`
        SELECT client_addr, application_name, state, sync_state,
               replay_lsn, write_lag, flush_lag, replay_lag
        FROM pg_stat_replication
        ORDER BY application_name, client_addr, pid
        LIMIT ${String(REPLICATION_ROW_LIMIT + 1)}
    `),
    fetchPrimaryWalStatus(adapter),
  ]);
  const rawSlots = slotsResult.rows ?? [];
  const rawStats = statsResult.rows ?? [];
  const truncated =
    rawSlots.length > REPLICATION_ROW_LIMIT ||
    rawStats.length > REPLICATION_ROW_LIMIT;
  const { replicationSlots, replicationStats, rawLabels } =
    fenceReplicationRows(
      rawSlots.slice(0, REPLICATION_ROW_LIMIT),
      rawStats.slice(0, REPLICATION_ROW_LIMIT),
      nonce,
    );

  const hasReplicationSlots = replicationSlots.length > 0;
  const hasConnectedReplicas = replicationStats.length > 0;

  if (!hasReplicationSlots && !hasConnectedReplicas) {
    return {
      role: "standalone",
      statusMessage:
        "Standalone PostgreSQL server with no replication configured. This is expected if you do not require high availability or read replicas.",
      replicationSlots,
      replicationStats,
      walStatus,
      truncated,
      rawLabels,
    };
  }

  const activeSlots = replicationSlots.filter(
    (s) => s["active"] === true,
  ).length;
  const statusMessage = hasConnectedReplicas
    ? `Primary server with ${replicationStats.length.toString()} connected replica(s).`
    : activeSlots === 0 && hasReplicationSlots
      ? `Primary server with ${replicationSlots.length.toString()} replication slot(s) but no connected replicas. Check replica connectivity.`
      : "Primary server configured for replication.";

  return {
    role: "primary",
    statusMessage,
    replicationSlots,
    replicationStats,
    walStatus,
    truncated,
    rawLabels,
  };
}

async function fetchReplicaDelay(adapter: PostgresAdapter): Promise<string> {
  const lagResult = await adapter.executeQuery(`
        SELECT now() - pg_last_xact_replay_timestamp() AS replication_delay
    `);
  const delay = lagResult.rows?.[0]?.["replication_delay"];
  if (typeof delay === "string") return delay;
  if (delay != null) return JSON.stringify(delay);
  return "Unknown";
}

export function createReplicationResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://replication",
    name: "Replication Status",
    description:
      "Primary/replica status, replication slots, WAL status, and lag monitoring",
    mimeType: "application/json",
    annotations: LOW_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const roleResult = await adapter.executeQuery(
        "SELECT pg_is_in_recovery() as is_replica",
      );
      const isReplica = roleResult.rows?.[0]?.["is_replica"] === true;

      if (isReplica) {
        // [INTENT]: pg_current_wal_lsn() always errors in recovery mode, so skip it on replicas.
        const replicationDelay = await fetchReplicaDelay(adapter);
        return {
          role: "replica",
          replicationSlots: [],
          replicationStats: [],
          walStatus: { note: "WAL position unavailable (replica mode)" },
          replicationDelay,
          statusMessage:
            "This server is a replica receiving data from a primary server.",
          truncated: false,
        };
      }

      const nonce = createResponseFenceNonce();
      const state = await fetchPrimaryReplicationState(adapter, nonce);
      const replicationInfo: ReplicationInfo = {
        role: state.role,
        replicationSlots: state.replicationSlots,
        replicationStats: state.replicationStats,
        walStatus: state.walStatus,
        statusMessage: state.statusMessage,
        truncated: state.truncated,
        ...(state.rawLabels.length > 0
          ? {
              untrustedClientLabels: fenceUntrustedContent(
                state.rawLabels.join(", "),
                4096,
                nonce,
              ),
            }
          : {}),
      };
      return replicationInfo;
    },
  };
}
