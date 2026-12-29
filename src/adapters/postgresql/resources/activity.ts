/**
 * Activity Resource
 *
 * Current database connections and running queries with blocking detection.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { HIGH_PRIORITY } from "../../../utils/resource-annotations.js";
import { fenceMetadataIdentifier } from "../metadata-fencing.js";
import { toStr } from "../../../utils/query-helpers.js";
import { getPgSqlState } from "../tools/core/error-helpers.js";
import {
  MAX_ERROR_SCAN_CHARS,
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";

interface BlockingRelationship {
  blockerPid: number;
  blockerQuery: string;
  blockedPid: number;
  blockedQuery: string;
  blockedDuration: string;
}

interface BlockingSummary {
  blockingRelationships: BlockingRelationship[];
  blockingCount: number;
  blockedCount: number;
  blockingTruncated?: boolean;
  blockingError?: string;
}

function isUndefinedFunctionError(err: unknown): boolean {
  return getPgSqlState(err) === "42883";
}

const ACTIVITY_QUERY = `
    SELECT pid, usename, datname, client_addr, state,
           query_start, state_change,
           now() - query_start as duration,
           CASE 
               WHEN now() - query_start < interval '1 second' THEN '<1s'
               WHEN now() - query_start < interval '1 minute' THEN 
                   EXTRACT(EPOCH FROM (now() - query_start))::int || 's'
               WHEN now() - query_start < interval '1 hour' THEN 
                   EXTRACT(EPOCH FROM (now() - query_start))::int / 60 || 'm ' ||
                   EXTRACT(EPOCH FROM (now() - query_start))::int % 60 || 's'
               ELSE 
                   EXTRACT(EPOCH FROM (now() - query_start))::int / 3600 || 'h ' ||
                   (EXTRACT(EPOCH FROM (now() - query_start))::int % 3600) / 60 || 'm'
           END as duration_formatted,
           LEFT(query, 8193) as query_preview,
           wait_event_type,
           wait_event
    FROM pg_stat_activity
    WHERE pid != pg_backend_pid()
    ORDER BY query_start NULLS LAST, pid
    LIMIT 101
`;

const STATE_COUNTS_QUERY = `
    SELECT state, count(*) as count
    FROM pg_stat_activity
    WHERE pid != pg_backend_pid()
    GROUP BY state
`;

const BLOCKING_QUERY = `
    SELECT 
        blocker.pid as blocker_pid,
        LEFT(blocker.query, 8193) as blocker_query,
        blocked.pid as blocked_pid,
        LEFT(blocked.query, 8193) as blocked_query,
        CASE 
            WHEN now() - blocked.query_start < interval '1 second' THEN '<1s'
            WHEN now() - blocked.query_start < interval '1 minute' THEN 
                EXTRACT(EPOCH FROM (now() - blocked.query_start))::int || 's'
            ELSE 
                EXTRACT(EPOCH FROM (now() - blocked.query_start))::int / 60 || 'm'
        END as blocked_duration
    FROM pg_stat_activity blocked
    JOIN LATERAL unnest(pg_blocking_pids(blocked.pid)) as blocker_pid ON true
    JOIN pg_stat_activity blocker ON blocker.pid = blocker_pid
    WHERE blocked.pid != pg_backend_pid()
      AND blocked.wait_event_type = 'Lock'
    ORDER BY blocked.query_start NULLS LAST, blocked.pid, blocker.pid
    LIMIT 21
`;

async function fetchBlockingSummary(
  adapter: PostgresAdapter,
  rawUntrusted: string[],
  nonce: string,
): Promise<BlockingSummary> {
  try {
    const blockingResult = await adapter.executeQuery(BLOCKING_QUERY);
    if (!blockingResult.rows || blockingResult.rows.length === 0) {
      return { blockingRelationships: [], blockingCount: 0, blockedCount: 0 };
    }
    const blockingTruncated = blockingResult.rows.length > 20;
    const slicedRows = blockingTruncated
      ? blockingResult.rows.slice(0, 20)
      : blockingResult.rows;

    const fencePeerSql = (raw: unknown): string => {
      const sanitized = sanitizeLogText(
        redactPgSqlLiterals(toStr(raw).slice(0, 8192)),
      ).substring(0, 100);
      if (sanitized === "") return "";
      rawUntrusted.push(sanitized);
      return fenceUntrustedContent(sanitized, 4096, nonce);
    };

    const blockingRelationships = slicedRows.map((row) => ({
      blockerPid: Number(row["blocker_pid"]),
      blockerQuery: fencePeerSql(row["blocker_query"]),
      blockedPid: Number(row["blocked_pid"]),
      blockedQuery: fencePeerSql(row["blocked_query"]),
      blockedDuration: toStr(row["blocked_duration"]),
    }));

    const blockers = new Set(blockingRelationships.map((r) => r.blockerPid));
    const blocked = new Set(blockingRelationships.map((r) => r.blockedPid));
    return {
      blockingRelationships,
      blockingCount: blockers.size,
      blockedCount: blocked.size,
      ...(blockingTruncated ? { blockingTruncated: true } : {}),
    };
  } catch (err: unknown) {
    if (isUndefinedFunctionError(err)) {
      // pg_blocking_pids is unavailable in PostgreSQL < 9.6
      return { blockingRelationships: [], blockingCount: 0, blockedCount: 0 };
    }
    const rawMessage = (err instanceof Error ? err.message : String(err)).slice(
      0,
      MAX_ERROR_SCAN_CHARS,
    );
    const msg = fenceUntrustedContent(
      sanitizeLogText(redactPgSqlLiterals(rawMessage)),
      4096,
      nonce,
    );
    return {
      blockingRelationships: [],
      blockingCount: 0,
      blockedCount: 0,
      blockingError: msg,
    };
  }
}

function summarizeConnectionCounts(
  countRows: readonly Record<string, unknown>[],
  rows: readonly Record<string, unknown>[],
): { total: number; activeCount: number; idleCount: number } {
  if (countRows.length === 0) {
    return {
      total: rows.length,
      activeCount: rows.filter((r) => r["state"] === "active").length,
      idleCount: rows.filter((r) => r["state"] === "idle").length,
    };
  }
  let total = 0;
  let activeCount = 0;
  let idleCount = 0;
  for (const c of countRows) {
    const n = Number(c["count"] ?? 0);
    if (!Number.isFinite(n)) continue;
    total += n;
    if (c["state"] === "active") activeCount += n;
    else if (c["state"] === "idle") idleCount += n;
  }
  return { total, activeCount, idleCount };
}

function sanitizeActivityRow(
  r: Record<string, unknown>,
  rowUntrusted: string[],
  nonce: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...r };
  if (typeof out["usename"] === "string") {
    out["usename"] = fenceMetadataIdentifier(out["usename"], nonce);
  }
  if (typeof out["datname"] === "string") {
    out["datname"] = fenceMetadataIdentifier(out["datname"], nonce);
  }
  const rawPreview = out["query_preview"];
  if (typeof rawPreview !== "string") return out;
  const truncated = rawPreview.length > 8192;
  const redacted = sanitizeLogText(
    redactPgSqlLiterals(rawPreview.slice(0, 8192)),
  );
  const cleaned =
    truncated || redacted.length > 200
      ? `${redacted.substring(0, 200)}...`
      : redacted;
  if (cleaned !== "") rowUntrusted.push(cleaned);
  out["query_preview"] =
    cleaned === "" ? "" : fenceUntrustedContent(cleaned, 4096, nonce);
  return out;
}

// [BOUNDARY]: Private uncached (ttlMs: 0) cluster-wide resource; fetchBlockingSummary uses LIMIT 21 as a 20-row truncation sentinel.
export function createActivityResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://activity",
    name: "Active Connections",
    description:
      "Current database connections, running queries with duration, and blocking relationship detection",
    mimeType: "application/json",
    annotations: HIGH_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const nonce = createResponseFenceNonce();
      const rawUntrusted: string[] = [];
      const [result, counts, blockingSummary] = await Promise.all([
        adapter.executeQuery(ACTIVITY_QUERY),
        adapter.executeQuery(STATE_COUNTS_QUERY),
        fetchBlockingSummary(adapter, rawUntrusted, nonce),
      ]);
      const {
        blockingRelationships,
        blockingCount,
        blockedCount,
        blockingTruncated,
        blockingError,
      } = blockingSummary;

      const rawRows = result.rows ?? [];
      const rowUntrusted: string[] = [];
      const rows = rawRows
        .slice(0, 100)
        .map((r: Record<string, unknown>) =>
          sanitizeActivityRow(r, rowUntrusted, nonce),
        );
      const untrustedQueries = [...rowUntrusted, ...rawUntrusted];
      const countRows = Array.isArray(counts.rows) ? counts.rows : [];
      const { total, activeCount, idleCount } = summarizeConnectionCounts(
        countRows,
        rows,
      );
      const truncated = rawRows.length > 100 || total > rows.length;

      return {
        connections: result.rows == null ? result.rows : rows,
        total,
        truncated,
        byState: counts.rows,
        activeQueries: activeCount,
        idleConnections: idleCount,
        blockingRelationships,
        blockingCount,
        blockedCount,
        blockingTruncated: Boolean(blockingTruncated),
        ...(blockingError !== undefined ? { blockingError } : {}),
        ...(untrustedQueries.length > 0
          ? {
              untrustedQueryDigest: fenceUntrustedContent(
                untrustedQueries.join("\n"),
                4096,
                nonce,
              ),
            }
          : {}),
        summary:
          blockedCount > 0
            ? `${String(total)} connections (${String(activeCount)} active). ${String(blockedCount)} queries blocked by ${String(blockingCount)} blocker(s)${blockingTruncated ? " (truncated to 20)" : ""}.`
            : blockingError !== undefined
              ? `${String(total)} connections (${String(activeCount)} active, ${String(idleCount)} idle). Blocking check failed.`
              : `${String(total)} connections (${String(activeCount)} active, ${String(idleCount)} idle). No blocking detected.`,
      };
    },
  };
}
