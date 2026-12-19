/**
 * PostgreSQL Performance Tools - Connection Analysis
 *
 * Detects unusual connection patterns: concentration by user/application,
 * idle-in-transaction buildup, and overall connection pressure.
 *
 * Tools:
 *   - pg_detect_connection_spike: connection concentration detection
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  DetectConnectionSpikeOutputSchema,
  ConnectionSpikeInputBase,
  ConnectionSpikeInput,
} from "../../schemas/performance.js";
import { toNum, toStr, riskFromScore } from "./anomaly-detection.js";

// =============================================================================
// pg_detect_connection_spike
// =============================================================================

interface ConnectionConcentration {
  dimension: string;
  value: string;
  count: number;
  percent: number;
}

function computeConnectionRiskScore(
  usagePercent: number,
  concentrationCount: number,
  totalIdleTx: number,
): number {
  let score = 0;
  if (usagePercent >= 90) score += 40;
  else if (usagePercent >= 80) score += 25;
  else if (usagePercent >= 70) score += 10;
  if (concentrationCount >= 2) score += 30;
  else if (concentrationCount >= 1) score += 15;
  if (totalIdleTx >= 5) score += 25;
  else if (totalIdleTx >= 1) score += 10;
  return score;
}

function appendStatusWarnings(
  warnings: string[],
  idleTxCounts: { totalIdleTx: number; longIdleTx: number },
  usagePercent: number,
): void {
  const { totalIdleTx, longIdleTx } = idleTxCounts;
  if (longIdleTx > 0) {
    warnings.push(
      `${String(longIdleTx)} connection(s) idle in transaction for >5 minutes — these hold locks and block autovacuum`,
    );
  }
  if (totalIdleTx >= 5) {
    warnings.push(
      `${String(totalIdleTx)} total idle-in-transaction connections — check for uncommitted transactions`,
    );
  }
  if (usagePercent >= 90) {
    warnings.push(
      `Critical connection pressure: ${String(usagePercent)}% of max_connections in use`,
    );
  } else if (usagePercent >= 80) {
    warnings.push(
      `High connection pressure: ${String(usagePercent)}% of max_connections in use`,
    );
  }
}

function analyzeConnectionConcentrations(
  userRows: readonly Record<string, unknown>[],
  appRows: readonly Record<string, unknown>[],
  idleTxCounts: { totalIdleTx: number; longIdleTx: number },
  totalConnections: number,
  usagePercent: number,
  warningPercent: number,
): {
  concentrations: ConnectionConcentration[];
  warnings: string[];
  riskScore: number;
} {
  const concentrations: ConnectionConcentration[] = [];
  const warnings: string[] = [];

  for (const row of userRows) {
    const count = toNum(row["count"]);
    const percent =
      totalConnections > 0
        ? Math.round((count / totalConnections) * 100 * 10) / 10
        : 0;
    if (percent >= warningPercent) {
      const user = fenceUntrustedContent(
        sanitizeLogText(toStr(row["usename"], "unknown")),
      );
      concentrations.push({ dimension: "user", value: user, count, percent });
      warnings.push(
        `User '${user}' holds ${String(percent)}% of connections (${String(count)}/${String(totalConnections)})`,
      );
    }
  }

  for (const row of appRows) {
    const count = toNum(row["count"]);
    const percent =
      totalConnections > 0
        ? Math.round((count / totalConnections) * 100 * 10) / 10
        : 0;
    const rawApp = toStr(row["app_name"]);
    if (percent >= warningPercent && rawApp !== "") {
      const cleanedApp = sanitizeLogText(rawApp);
      const fencedApp = fenceUntrustedContent(cleanedApp);
      concentrations.push({
        dimension: "application",
        value: fencedApp,
        count,
        percent,
      });
      warnings.push(
        `Application '${fencedApp}' holds ${String(percent)}% of connections (${String(count)}/${String(totalConnections)})`,
      );
    }
  }

  appendStatusWarnings(warnings, idleTxCounts, usagePercent);

  const riskScore = computeConnectionRiskScore(
    usagePercent,
    concentrations.length,
    idleTxCounts.totalIdleTx,
  );

  return { concentrations, warnings, riskScore };
}

async function handleDetectConnectionSpike(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = ConnectionSpikeInput.parse(params);

    const warningPercent = parsed.warningPercent ?? 70;
    if (warningPercent < 10 || warningPercent > 100) {
      throw new ValidationError("warningPercent must be between 10 and 100");
    }

    const combinedResult = await adapter.executeQuery(`
      WITH act AS (
        SELECT state, usename, COALESCE(application_name, '') AS app_name, state_change
        FROM pg_stat_activity
        WHERE pid != pg_backend_pid()
      )
      SELECT
        current_setting('max_connections')::int AS max_connections,
        COALESCE((SELECT json_agg(t) FROM (SELECT state, count(*) AS count FROM act GROUP BY state ORDER BY count DESC) t), '[]'::json) AS by_state,
        COALESCE((SELECT json_agg(t) FROM (SELECT usename, count(*) AS count FROM act GROUP BY usename ORDER BY count DESC) t), '[]'::json) AS by_user,
        COALESCE((SELECT json_agg(t) FROM (SELECT app_name, count(*) AS count FROM act GROUP BY app_name ORDER BY count DESC) t), '[]'::json) AS by_app,
        (SELECT count(*) FROM act WHERE state = 'idle in transaction') AS total_idle_tx,
        (SELECT count(*) FROM act WHERE state = 'idle in transaction' AND EXTRACT(EPOCH FROM (now() - state_change)) > 300) AS long_idle_tx
    `);
    const summaryRow = combinedResult.rows?.[0];
    const asRows = (val: unknown): Record<string, unknown>[] =>
      Array.isArray(val)
        ? val.filter(
            (item): item is Record<string, unknown> =>
              typeof item === "object" && item !== null && !Array.isArray(item),
          )
        : [];

    const byState = asRows(summaryRow?.["by_state"]);
    const totalConnections = byState.reduce(
      (sum: number, r: Record<string, unknown>) => sum + toNum(r["count"]),
      0,
    );
    const maxConnections = toNum(summaryRow?.["max_connections"]);
    const usagePercent =
      maxConnections > 0
        ? Math.round((totalConnections / maxConnections) * 100 * 10) / 10
        : 0;

    const idleTxCounts = {
      totalIdleTx: toNum(summaryRow?.["total_idle_tx"]),
      longIdleTx: toNum(summaryRow?.["long_idle_tx"]),
    };

    const { concentrations, warnings, riskScore } =
      analyzeConnectionConcentrations(
        asRows(summaryRow?.["by_user"]),
        asRows(summaryRow?.["by_app"]),
        idleTxCounts,
        totalConnections,
        usagePercent,
        warningPercent,
      );

    return {
      success: true as const,
      totalConnections,
      maxConnections,
      usagePercent,
      byState: byState.map((r: Record<string, unknown>) => ({
        state: toStr(r["state"], "null"),
        count: toNum(r["count"]),
      })),
      concentrations,
      warnings,
      riskLevel: riskFromScore(riskScore),
      summary:
        warnings.length === 0
          ? `No connection anomalies detected (${String(totalConnections)}/${String(maxConnections)} connections, ${String(usagePercent)}% usage)`
          : `${String(warnings.length)} warning(s) detected: ${String(totalConnections)}/${String(maxConnections)} connections (${String(usagePercent)}% usage)`,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_detect_connection_spike",
    });
  }
}

export function createDetectConnectionSpikeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_detect_connection_spike",
    description:
      "Detects unusual connection patterns by analyzing concentration " +
      "by user, application, and state. Flags when a single " +
      "user or application monopolizes the connection pool, or when " +
      "idle-in-transaction connections accumulate.",
    inputSchema: ConnectionSpikeInputBase,
    outputSchema: DetectConnectionSpikeOutputSchema,
    group: "performance",
    annotations: readOnly("Detect Connection Spike"),
    icons: getToolIcons("performance", readOnly("Detect Connection Spike")),
    handler: (params: unknown, _context: RequestContext) =>
      handleDetectConnectionSpike(adapter, params),
  };
}
