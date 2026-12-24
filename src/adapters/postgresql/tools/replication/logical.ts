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
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { asNullableIsoString } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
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
        const { includeTables = true, limit = 50 } =
          LogicalReplicationSchema.parse(params);
        const lim = String(limit);

        const [pubRes, pubTablesRes, subRes, subStatsRes] =
          await Promise.allSettled([
            adapter.executeQuery(
              `SELECT pubname, puballtables, pubinsert, pubupdate, pubdelete, pubtruncate FROM pg_publication ORDER BY pubname LIMIT ${lim}`,
            ),
            includeTables
              ? adapter.executeQuery(
                  `SELECT pubname, schemaname, tablename FROM pg_publication_tables ORDER BY pubname, schemaname, tablename LIMIT ${lim}`,
                )
              : Promise.resolve({ rows: [] }),
            adapter.executeQuery(
              `SELECT subname, subenabled, subslotname, subpublications, subconninfo FROM pg_subscription ORDER BY subname LIMIT ${lim}`,
            ),
            adapter.executeQuery(
              `SELECT subname, pid, relid, received_lsn::text AS received_lsn, last_msg_send_time, last_msg_receipt_time, latest_end_lsn::text AS latest_end_lsn, latest_end_time FROM pg_stat_subscription ORDER BY subname LIMIT ${lim}`,
            ),
          ]);

        if (pubRes.status === "rejected") {
          throw pubRes.reason;
        }
        const publications = (pubRes.value.rows ?? []).map((row) => ({
          ...row,
          ...(typeof row["pubname"] === "string"
            ? { pubname: sanitizeLogText(row["pubname"]) }
            : {}),
        }));
        const publicationTables =
          pubTablesRes.status === "fulfilled"
            ? pubTablesRes.value.rows ?? []
            : [];
        // [BOUNDARY]: Always redact credentials from pg_subscription.subconninfo.
        const subscriptions = (
          subRes.status === "fulfilled" ? subRes.value.rows ?? [] : []
        ).map((row) => ({
          ...row,
          ...(typeof row["subname"] === "string"
            ? { subname: sanitizeLogText(row["subname"]) }
            : {}),
          ...(typeof row["subconninfo"] === "string"
            ? { subconninfo: sanitizeLogText(row["subconninfo"]) }
            : {}),
        }));
        const subscriptionStats = (
          subStatsRes.status === "fulfilled" ? subStatsRes.value.rows ?? [] : []
        ).map(mapSubscriptionStatRow);

        return {
          success: true,
          publications,
          publicationTables,
          subscriptions,
          subscriptionStats,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_logical_replication",
        });
      }
    },
  };
}
