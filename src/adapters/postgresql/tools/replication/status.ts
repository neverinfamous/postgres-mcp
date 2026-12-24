/**
 * PostgreSQL Replication Tools — Primary/Replica Status, Recovery & Lag
 *
 * 3 tools: pg_replication_status, pg_recovery_status, pg_replication_lag.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { z } from "zod";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import {
  asNullableIsoString,
  asNullableNumber,
  asNumber,
  asString,
} from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  ReplicationStatusOutputSchema,
  RecoveryStatusOutputSchema,
  ReplicationLagSchemaBase,
  ReplicationLagSchema,
  ReplicationLagOutputSchema,
} from "../../schemas/index.js";

const EMPTY_SCHEMA_BASE = z.object({});
const EMPTY_STRICT_SCHEMA = z.object({}).strict();

function sanitizeReplicationRow(
  row: Record<string, unknown>,
  nonce = createResponseFenceNonce(),
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const key of ["application_name", "client_hostname"]) {
    if (typeof out[key] === "string") {
      out[key] = fenceUntrustedContent(sanitizeLogText(out[key]), 256, nonce);
    }
  }
  for (const key of ["state", "sync_state"]) {
    if (typeof out[key] === "string") {
      out[key] = sanitizeLogText(out[key]);
    }
  }
  return out;
}

// =============================================================================
// pg_replication_status
// =============================================================================

export function createReplicationStatusTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("Replication Status");
  return {
    name: "pg_replication_status",
    description: "Check replication status and lag.",
    group: "replication",
    inputSchema: EMPTY_SCHEMA_BASE,
    outputSchema: ReplicationStatusOutputSchema,
    annotations,
    icons: getToolIcons("replication", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        EMPTY_STRICT_SCHEMA.parse(params ?? {});
        const recoveryResult = await adapter.executeQuery(
          `SELECT pg_is_in_recovery() as is_replica`,
        );
        const isReplica = recoveryResult.rows?.[0]?.["is_replica"];

        if (isReplica === true) {
          const sql = `SELECT
                              now() - pg_last_xact_replay_timestamp() as replay_lag,
                              pg_last_wal_receive_lsn() as receive_lsn,
                              pg_last_wal_replay_lsn() as replay_lsn`;
          const result = await adapter.executeQuery(sql);
          return { success: true, role: "replica", ...result.rows?.[0] };
        }
        const sql = `SELECT client_addr, state, sent_lsn, write_lsn, flush_lsn, replay_lsn,
                            now() - backend_start as connection_duration
                            FROM pg_stat_replication`;
        const result = await adapter.executeQuery(sql);
        const nonce = createResponseFenceNonce();
        return {
          success: true,
          role: "primary",
          replicas: (result.rows ?? []).map((row) =>
            sanitizeReplicationRow(row, nonce),
          ),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_replication_status",
        });
      }
    },
  };
}

// =============================================================================
// pg_recovery_status
// =============================================================================

export function createRecoveryStatusTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("Recovery Status");
  return {
    name: "pg_recovery_status",
    description: "Check if server is in recovery mode (replica).",
    group: "replication",
    inputSchema: EMPTY_SCHEMA_BASE,
    outputSchema: RecoveryStatusOutputSchema,
    annotations,
    icons: getToolIcons("replication", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        EMPTY_STRICT_SCHEMA.parse(params ?? {});
        const sql = `SELECT pg_is_in_recovery() as in_recovery,
                          CASE WHEN pg_is_in_recovery()
                              THEN pg_last_xact_replay_timestamp()
                              ELSE NULL
                          END as last_replay_timestamp`;
        const result = await adapter.executeQuery(sql);
        const row = result.rows?.[0];
        return {
          success: true,
          ...row,
          ...(row !== undefined
            ? {
                last_replay_timestamp: asNullableIsoString(
                  row["last_replay_timestamp"],
                ),
              }
            : {}),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_recovery_status" });
      }
    },
  };
}

// =============================================================================
// pg_replication_lag
// =============================================================================

async function queryReplicaLag(
  adapter: PostgresAdapter,
): Promise<Record<string, unknown>> {
  const lagRes = await adapter.executeQuery(`
    SELECT
      EXTRACT(EPOCH FROM (now() - pg_last_xact_replay_timestamp())) AS replay_lag_seconds,
      pg_last_wal_receive_lsn()::text AS receive_lsn,
      pg_last_wal_replay_lsn()::text AS replay_lsn,
      pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()) AS replay_lag_bytes
  `);
  const row = lagRes.rows?.[0];
  return {
    success: true,
    role: "replica",
    replayLagSeconds:
      row?.["replay_lag_seconds"] != null ? asNumber(row["replay_lag_seconds"]) : null,
    maxReplayLagBytes:
      row?.["replay_lag_bytes"] != null ? asNumber(row["replay_lag_bytes"]) : null,
    receiveLsn: row?.["receive_lsn"] != null ? asString(row["receive_lsn"]) : null,
    replayLsn: row?.["replay_lsn"] != null ? asString(row["replay_lsn"]) : null,
  };
}

async function queryPrimaryReplicationLag(
  adapter: PostgresAdapter,
  applicationName?: string,
): Promise<Record<string, unknown>> {
  const whereClause =
    applicationName !== undefined ? "WHERE application_name = $1" : "";
  const queryParams = applicationName !== undefined ? [applicationName] : [];
  const sql = `
    SELECT
      pid, application_name, client_addr::text AS client_addr, state, sync_state,
      pg_wal_lsn_diff(pg_current_wal_lsn(), sent_lsn) AS pending_bytes,
      pg_wal_lsn_diff(sent_lsn, write_lsn) AS write_lag_bytes,
      pg_wal_lsn_diff(write_lsn, flush_lsn) AS flush_lag_bytes,
      pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes,
      EXTRACT(EPOCH FROM write_lag) AS write_lag_seconds,
      EXTRACT(EPOCH FROM flush_lag) AS flush_lag_seconds,
      EXTRACT(EPOCH FROM replay_lag) AS replay_lag_seconds
    FROM pg_stat_replication
    ${whereClause}
    ORDER BY replay_lag_bytes DESC NULLS LAST
  `;
  const res = await adapter.executeQuery(sql, queryParams);
  const nonce = createResponseFenceNonce();
  const replicas = (res.rows ?? []).map((row) => ({
    ...sanitizeReplicationRow(row, nonce),
    pending_bytes: asNullableNumber(row["pending_bytes"]),
    write_lag_bytes: asNullableNumber(row["write_lag_bytes"]),
    flush_lag_bytes: asNullableNumber(row["flush_lag_bytes"]),
    replay_lag_bytes:
      row["replay_lag_bytes"] != null ? asNumber(row["replay_lag_bytes"]) : null,
  }));
  let maxLag: number | null = null;
  for (const r of replicas) {
    const bytes = r.replay_lag_bytes;
    if (typeof bytes === "number" && (maxLag === null || bytes > maxLag)) {
      maxLag = bytes;
    }
  }
  return { success: true, role: "primary", replicas, maxReplayLagBytes: maxLag };
}

export function createReplicationLagTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("Replication Lag");
  return {
    name: "pg_replication_lag",
    description:
      "Measure physical replication lag in bytes (pg_wal_lsn_diff) and seconds across connected standbys or local replica.",
    group: "replication",
    inputSchema: ReplicationLagSchemaBase,
    outputSchema: ReplicationLagOutputSchema,
    annotations,
    icons: getToolIcons("replication", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { applicationName } = ReplicationLagSchema.parse(params);
        const recResult = await adapter.executeQuery(
          `SELECT pg_is_in_recovery() AS is_replica`,
        );
        const isReplica = recResult.rows?.[0]?.["is_replica"] === true;
        return isReplica
          ? await queryReplicaLag(adapter)
          : await queryPrimaryReplicationLag(adapter, applicationName);
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_replication_lag" });
      }
    },
  };
}
