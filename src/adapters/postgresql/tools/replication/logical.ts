/**
 * PostgreSQL Replication Tools — Logical Publications & Subscriptions
 *
 * 1 tool: pg_logical_replication.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import { asNullableIsoString } from "../../../../utils/type-guards.js";
import { logger } from "../../../../utils/logger.js";
import {
  formatHandlerErrorResponse,
  formatPostgresError,
} from "../core/error-helpers.js";
import {
  LogicalReplicationSchemaBase,
  LogicalReplicationSchema,
  LogicalReplicationOutputSchema,
} from "../../schemas/index.js";

function mapSubscriptionStatRow(
  row: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...row,
    last_msg_send_time: asNullableIsoString(row["last_msg_send_time"]),
    last_msg_receipt_time: asNullableIsoString(row["last_msg_receipt_time"]),
    latest_end_time: asNullableIsoString(row["latest_end_time"]),
  };
}

function fenceLogicalRow(
  row: Record<string, unknown>,
  fields: readonly string[],
  nonce: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const field of fields) {
    if (typeof out[field] === "string") {
      out[field] = fenceMetadataIdentifier(out[field], nonce);
    }
  }
  return out;
}

async function handleLogicalReplication(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  const { includeTables = true, limit = 50 } = LogicalReplicationSchema.parse(params);
  const lim = String(limit);
  const [pubRes, pubTablesRes, subRes, subStatsRes] = await Promise.allSettled([
    adapter.executeQuery(
      `SELECT pubname, puballtables, pubinsert, pubupdate, pubdelete, pubtruncate FROM pg_publication ORDER BY pubname LIMIT ${lim}`,
    ),
    includeTables
      ? adapter.executeQuery(
          `SELECT pubname, schemaname, tablename FROM pg_publication_tables ORDER BY pubname, schemaname, tablename LIMIT ${lim}`,
        )
      : Promise.resolve({ rows: [] }),
    adapter.executeQuery(
      `SELECT subname, subenabled, subslotname, subpublications, subconninfo FROM pg_subscription WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY subname LIMIT ${lim}`,
    ),
    adapter.executeQuery(
      `SELECT subname, pid, relid, received_lsn::text AS received_lsn, last_msg_send_time, last_msg_receipt_time, latest_end_lsn::text AS latest_end_lsn, latest_end_time FROM pg_stat_subscription ORDER BY subname LIMIT ${lim}`,
    ),
  ]);
  if (pubRes.status === "rejected") throw pubRes.reason;
  const warnings: string[] = [];
  const logSectionError = (section: string, reason: unknown): void => {
    const msg = sanitizeLogText(
      formatPostgresError(reason, { tool: "pg_logical_replication" }),
    );
    logger.warning(`pg_logical_replication section "${section}" failed`, {
      code: "LOGICAL_REPLICATION_SECTION_FAILED",
      error: msg,
    });
    warnings.push(`${section}: ${msg}`);
  };
  if (pubTablesRes.status === "rejected") logSectionError("publicationTables", pubTablesRes.reason);
  if (subRes.status === "rejected") logSectionError("subscriptions", subRes.reason);
  if (subStatsRes.status === "rejected") logSectionError("subscriptionStats", subStatsRes.reason);
  const nonce = createResponseFenceNonce();
  const publications = (pubRes.value.rows ?? []).map((r) => fenceLogicalRow(r, ["pubname"], nonce));
  const publicationTables = (pubTablesRes.status === "fulfilled" ? pubTablesRes.value.rows ?? [] : []).map((r) =>
    fenceLogicalRow(r, ["pubname", "schemaname", "tablename"], nonce),
  );
  // [BOUNDARY]: Always redact credentials and fence pg_subscription.subconninfo.
  const subscriptions = (subRes.status === "fulfilled" ? subRes.value.rows ?? [] : []).map((row) => ({
    ...fenceLogicalRow(row, ["subname", "subslotname"], nonce),
    ...(Array.isArray(row["subpublications"])
      ? {
          subpublications: row["subpublications"].map((pub: unknown) =>
            typeof pub === "string"
              ? fenceMetadataIdentifier(pub, nonce)
              : pub,
          ),
        }
      : {}),
    ...(typeof row["subconninfo"] === "string"
      ? { subconninfo: fenceUntrustedContent(sanitizeLogText(row["subconninfo"]), 1024, nonce) }
      : {}),
  }));
  const subscriptionStats = (subStatsRes.status === "fulfilled" ? subStatsRes.value.rows ?? [] : []).map((row) =>
    fenceLogicalRow(mapSubscriptionStatRow(row), ["subname"], nonce),
  );
  return {
    success: true,
    publications,
    publicationTables,
    subscriptions,
    subscriptionStats,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function createLogicalReplicationTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnly("Logical Replication Topology");
  return {
    name: "pg_logical_replication",
    description:
      "Inspect logical replication publications, published tables, subscriptions (credentials redacted), and worker stats.",
    group: "replication",
    inputSchema: LogicalReplicationSchemaBase,
    outputSchema: LogicalReplicationOutputSchema,
    annotations,
    icons: getToolIcons("replication", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleLogicalReplication(adapter, params);
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_logical_replication",
        });
      }
    },
  };
}
