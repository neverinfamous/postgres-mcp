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
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";

interface ReplicationInfo {
  role: string;
  replicationSlots: Record<string, unknown>[];
  replicationStats: Record<string, unknown>[];
  walStatus: Record<string, unknown>;
  replicationDelay?: string;
  statusMessage: string;
  untrustedClientLabels?: string;
}

async function fetchPrimaryReplicationState(adapter: PostgresAdapter): Promise<{
  role: string;
  statusMessage: string;
  replicationSlots: Record<string, unknown>[];
  replicationStats: Record<string, unknown>[];
  walStatus: Record<string, unknown>;
}> {
  const [slotsResult, statsResult, walResult] = await Promise.all([
    adapter.executeQuery(`
        SELECT slot_name, slot_type, database, active,
               restart_lsn, confirmed_flush_lsn, wal_status, safe_wal_size
        FROM pg_replication_slots
    `),
    adapter.executeQuery(`
        SELECT client_addr, application_name, state, sync_state,
               replay_lsn, write_lag, flush_lag, replay_lag
        FROM pg_stat_replication
    `),
    adapter
      .executeQuery(`
        SELECT pg_current_wal_lsn() as current_wal_lsn,
               pg_walfile_name(pg_current_wal_lsn()) as current_wal_file
      `)
      .catch(() => null),
  ]);
  const replicationSlots: Record<string, unknown>[] = (slotsResult.rows ?? []).map(
    (row): Record<string, unknown> => ({
      ...row,
      ...(typeof row["slot_name"] === "string"
        ? { slot_name: sanitizeLogText(row["slot_name"]) }
        : {}),
    }),
  );
  const replicationStats: Record<string, unknown>[] = (statsResult.rows ?? []).map(
    (row): Record<string, unknown> => ({
      ...row,
      ...(typeof row["application_name"] === "string"
        ? { application_name: sanitizeLogText(row["application_name"]) }
        : {}),
    }),
  );
  const walStatus: Record<string, unknown> =
    walResult?.rows?.[0] ?? { note: "WAL position unavailable" };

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
        };
      }

      const state = await fetchPrimaryReplicationState(adapter);
      const labels = [
        ...state.replicationSlots
          .map((s) => (typeof s["slot_name"] === "string" ? s["slot_name"] : ""))
          .filter(Boolean),
        ...state.replicationStats
          .map((r) =>
            typeof r["application_name"] === "string" ? r["application_name"] : "",
          )
          .filter(Boolean),
      ];
      const replicationInfo: ReplicationInfo = {
        role: state.role,
        replicationSlots: state.replicationSlots,
        replicationStats: state.replicationStats,
        walStatus: state.walStatus,
        statusMessage: state.statusMessage,
        ...(labels.length > 0
          ? { untrustedClientLabels: fenceUntrustedContent(labels.join(", ")) }
          : {}),
      };
      return replicationInfo;
    },
  };
}
