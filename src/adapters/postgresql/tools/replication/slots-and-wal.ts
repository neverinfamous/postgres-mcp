/**
 * PostgreSQL Replication Tools — Replication Slots, WAL Status & WAL Receiver
 *
 * 3 tools: pg_replication_slots, pg_wal_status, pg_wal_receiver.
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
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  asNullableIsoString,
  asNullableNumber,
  asNumber,
  asString,
} from "../../../../utils/type-guards.js";
import { logger } from "../../../../utils/logger.js";
import {
  formatHandlerErrorResponse,
  formatPostgresError,
} from "../core/error-helpers.js";
import {
  ReplicationSlotsSchemaBase,
  ReplicationSlotsSchema,
  ReplicationSlotsOutputSchema,
  WalStatusOutputSchema,
  WalReceiverOutputSchema,
} from "../../schemas/index.js";

const EMPTY_SCHEMA_BASE = z.object({});
const EMPTY_STRICT_SCHEMA = z.object({}).strict();


function sanitizeSlotRow(
  row: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  return {
    ...row,
    ...(typeof row["slot_name"] === "string"
      ? { slot_name: fenceMetadataIdentifier(row["slot_name"], nonce) }
      : {}),
    ...(typeof row["plugin"] === "string"
      ? { plugin: fenceMetadataIdentifier(row["plugin"], nonce) }
      : {}),
    ...(typeof row["database"] === "string"
      ? { database: fenceMetadataIdentifier(row["database"], nonce) }
      : {}),
    ...(row["safe_wal_size"] != null
      ? { safe_wal_size: asNullableNumber(row["safe_wal_size"]) }
      : {}),
    ...(row["retained_wal_bytes"] != null
      ? { retained_wal_bytes: asNumber(row["retained_wal_bytes"]) }
      : {}),
  };
}

export function createReplicationSlotsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("Replication Slots");
  return {
    name: "pg_replication_slots",
    description:
      "Inspect physical and logical replication slots, active status, wal_status, and retained WAL bytes.",
    group: "replication",
    inputSchema: ReplicationSlotsSchemaBase,
    outputSchema: ReplicationSlotsOutputSchema,
    annotations,
    icons: getToolIcons("replication", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { slotType, activeOnly, limit } = ReplicationSlotsSchema.parse(params);
        const clauses: string[] = [];
        const queryParams: unknown[] = [];
        if (slotType !== undefined) {
          queryParams.push(slotType);
          clauses.push(`slot_type = $${String(queryParams.length)}`);
        }
        if (activeOnly === true) {
          clauses.push("active = true");
        }
        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const effLimit = limit ?? 50;
        const sql = `
          SELECT
            slot_name,
            plugin,
            slot_type,
            database,
            temporary,
            active,
            active_pid,
            restart_lsn::text AS restart_lsn,
            confirmed_flush_lsn::text AS confirmed_flush_lsn,
            wal_status,
            safe_wal_size,
            CASE
              WHEN NOT pg_is_in_recovery() AND restart_lsn IS NOT NULL
              THEN pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)
              ELSE NULL
            END AS retained_wal_bytes
          FROM pg_replication_slots
          ${whereSql}
          ORDER BY active DESC, slot_name ASC
          LIMIT ${String(effLimit + 1)}
        `;
        const res = await adapter.executeQuery(sql, queryParams);
        const rawRows = res.rows ?? [];
        const truncated = rawRows.length > effLimit;
        const pageRows = truncated ? rawRows.slice(0, effLimit) : rawRows;
        const nonce = createResponseFenceNonce();
        const slots: Record<string, unknown>[] = pageRows.map((row) =>
          sanitizeSlotRow(row, nonce),
        );
        const activeCount = slots.filter((s) => s["active"] === true).length;
        return {
          success: true,
          slots,
          count: slots.length,
          activeCount,
          inactiveCount: slots.length - activeCount,
          ...(truncated ? { truncated: true } : {}),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_replication_slots" });
      }
    },
  };
}


function normalizeTimestampCols(
  row: Record<string, unknown> | null,
  cols: readonly string[],
): Record<string, unknown> | null {
  if (row === null) return null;
  const out: Record<string, unknown> = { ...row };
  for (const col of cols) {
    if (Object.hasOwn(out, col)) {
      out[col] = asNullableIsoString(out[col]);
    }
  }
  return out;
}

export function createWalStatusTool(adapter: PostgresAdapter): ToolDefinition {
  const annotations = readOnly("WAL Status");
  return {
    name: "pg_wal_status",
    description:
      "Get current WAL LSN, active WAL segment file, pg_stat_wal counters, and pg_stat_archiver health.",
    group: "replication",
    inputSchema: EMPTY_SCHEMA_BASE,
    outputSchema: WalStatusOutputSchema,
    annotations,
    icons: getToolIcons("replication", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        EMPTY_STRICT_SCHEMA.parse(params ?? {});
        const recResult = await adapter.executeQuery(
          `SELECT pg_is_in_recovery() AS is_replica`,
        );
        const isReplica = recResult.rows?.[0]?.["is_replica"] === true;

        const lsnQuery = isReplica
          ? `SELECT pg_last_wal_receive_lsn()::text AS current_lsn, NULL::text AS current_wal_file`
          : `SELECT pg_current_wal_lsn()::text AS current_lsn, pg_walfile_name(pg_current_wal_lsn()) AS current_wal_file`;

        const [lsnRes, walRes, archiverRes] = await Promise.allSettled([
          adapter.executeQuery(lsnQuery),
          adapter.executeQuery(`SELECT * FROM pg_stat_wal`),
          adapter.executeQuery(`SELECT * FROM pg_stat_archiver`),
        ]);

        if (lsnRes.status === "rejected") {
          throw lsnRes.reason;
        }
        const lsnRow = lsnRes.value.rows?.[0];
        const warnings: string[] = [];
        const logSectionError = (section: string, reason: unknown): void => {
          const msg = sanitizeLogText(
            formatPostgresError(reason, { tool: "pg_wal_status" }),
          );
          logger.warning(`pg_wal_status section "${section}" failed`, {
            code: "WAL_STATUS_SECTION_FAILED",
            error: msg,
          });
          warnings.push(`${section}: ${msg}`);
        };
        if (walRes.status === "rejected") {
          logSectionError("walStats", walRes.reason);
        }
        if (archiverRes.status === "rejected") {
          logSectionError("archiverStats", archiverRes.reason);
        }
        const walRow =
          walRes.status === "fulfilled" ? walRes.value.rows?.[0] ?? null : null;
        const archiverRow =
          archiverRes.status === "fulfilled"
            ? archiverRes.value.rows?.[0] ?? null
            : null;

        return {
          success: true,
          role: isReplica ? "replica" : "primary",
          currentLsn:
            lsnRow?.["current_lsn"] != null ? asString(lsnRow["current_lsn"]) : null,
          currentWalFile:
            lsnRow?.["current_wal_file"] != null
              ? asString(lsnRow["current_wal_file"])
              : null,
          walStats: normalizeTimestampCols(walRow, ["stats_reset"]),
          archiverStats: normalizeTimestampCols(archiverRow, [
            "last_archived_time",
            "last_failed_time",
            "stats_reset",
          ]),
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_wal_status" });
      }
    },
  };
}


const WAL_RECEIVER_TIMESTAMP_COLS = [
  "last_msg_send_time",
  "last_msg_receipt_time",
  "latest_end_time",
] as const;

function sanitizeWalReceiverRow(
  rawRow: Record<string, unknown>,
): Record<string, unknown> {
  const nonce = createResponseFenceNonce();
  const sanitized: Record<string, unknown> = { ...rawRow };
  for (const col of WAL_RECEIVER_TIMESTAMP_COLS) {
    if (col in sanitized) {
      sanitized[col] = asNullableIsoString(sanitized[col]);
    }
  }
  // [BOUNDARY]: Always redact upstream credentials and fence pg_stat_wal_receiver strings.
  if (typeof sanitized["conninfo"] === "string") {
    sanitized["conninfo"] = fenceUntrustedContent(
      sanitizeLogText(sanitized["conninfo"]),
      1024,
      nonce,
    );
  }
  if (typeof sanitized["slot_name"] === "string") {
    sanitized["slot_name"] = fenceMetadataIdentifier(
      sanitized["slot_name"],
      nonce,
    );
  }
  if (typeof sanitized["sender_host"] === "string") {
    sanitized["sender_host"] = fenceUntrustedContent(
      sanitizeLogText(sanitized["sender_host"]),
      256,
      nonce,
    );
  }
  return sanitized;
}

export function createWalReceiverTool(adapter: PostgresAdapter): ToolDefinition {
  const annotations = readOnly("WAL Receiver Status");
  return {
    name: "pg_wal_receiver",
    description:
      "Inspect upstream streaming replication WAL receiver state on a hot standby (credentials redacted).",
    group: "replication",
    inputSchema: EMPTY_SCHEMA_BASE,
    outputSchema: WalReceiverOutputSchema,
    annotations,
    icons: getToolIcons("replication", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        EMPTY_STRICT_SCHEMA.parse(params ?? {});
        const [recRes, recvRes] = await Promise.all([
          adapter.executeQuery(`SELECT pg_is_in_recovery() AS in_recovery`),
          adapter.executeQuery(`
            SELECT
              pid,
              status,
              receive_start_lsn::text AS receive_start_lsn,
              receive_start_tli,
              written_lsn::text AS written_lsn,
              flushed_lsn::text AS flushed_lsn,
              received_tli,
              last_msg_send_time,
              last_msg_receipt_time,
              latest_end_lsn::text AS latest_end_lsn,
              latest_end_time,
              slot_name,
              sender_host,
              sender_port,
              conninfo
            FROM pg_stat_wal_receiver
          `),
        ]);
        const inRecovery = recRes.rows?.[0]?.["in_recovery"] === true;
        const rawRow = recvRes.rows?.[0];
        if (!rawRow) {
          return {
            success: true,
            inRecovery,
            configured: false,
            receiver: null,
          };
        }
        const sanitized = sanitizeWalReceiverRow(rawRow);
        return {
          success: true,
          inRecovery,
          configured: true,
          receiver: sanitized,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_wal_receiver" });
      }
    },
  };
}
