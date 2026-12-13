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

interface ReplicationInfo {
  role: string;
  replicationSlots: Record<string, unknown>[];
  replicationStats: Record<string, unknown>[];
  walStatus: Record<string, unknown>;
  replicationDelay?: string;
  statusMessage: string;
}

async function fetchPrimaryReplicationState(adapter: PostgresAdapter): Promise<{
  role: string;
  statusMessage: string;
  replicationSlots: Record<string, unknown>[];
  replicationStats: Record<string, unknown>[];
}> {
  const slotsResult = await adapter.executeQuery(`
        SELECT slot_name, slot_type, database, active,
               restart_lsn, confirmed_flush_lsn, wal_status, safe_wal_size
        FROM pg_replication_slots
    `);
  const replicationSlots = slotsResult.rows ?? [];

  const statsResult = await adapter.executeQuery(`
        SELECT client_addr, application_name, state, sync_state,
               replay_lsn, write_lag, flush_lag, replay_lag
        FROM pg_stat_replication
    `);
  const replicationStats = statsResult.rows ?? [];

  const hasReplicationSlots = replicationSlots.length > 0;
  const hasConnectedReplicas = replicationStats.length > 0;

  if (!hasReplicationSlots && !hasConnectedReplicas) {
    return {
      role: "standalone",
      statusMessage:
        "Standalone PostgreSQL server with no replication configured. This is expected if you do not require high availability or read replicas.",
      replicationSlots,
      replicationStats,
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

  return { role: "primary", statusMessage, replicationSlots, replicationStats };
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
    ttlMs: 10_000,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const roleResult = await adapter.executeQuery(
        "SELECT pg_is_in_recovery() as is_replica",
      );
      const isReplica = roleResult.rows?.[0]?.["is_replica"] === true;

      const replicaState: {
        role: string;
        statusMessage: string;
        replicationSlots: Record<string, unknown>[];
        replicationStats: Record<string, unknown>[];
      } = {
        role: "replica",
        statusMessage:
          "This server is a replica receiving data from a primary server.",
        replicationSlots: [],
        replicationStats: [],
      };
      const state = isReplica
        ? replicaState
        : await fetchPrimaryReplicationState(adapter);

      const replicationInfo: ReplicationInfo = {
        role: state.role,
        replicationSlots: state.replicationSlots,
        replicationStats: state.replicationStats,
        walStatus: {},
        statusMessage: state.statusMessage,
      };

      if (isReplica) {
        replicationInfo.replicationDelay = await fetchReplicaDelay(adapter);
      }

      try {
        const walResult = await adapter.executeQuery(`
                    SELECT pg_current_wal_lsn() as current_wal_lsn,
                           pg_walfile_name(pg_current_wal_lsn()) as current_wal_file
                `);
        replicationInfo.walStatus = walResult.rows?.[0] ?? {};
      } catch {
        replicationInfo.walStatus = {
          note: "WAL position unavailable (replica mode)",
        };
      }

      return replicationInfo;
    },
  };
}
