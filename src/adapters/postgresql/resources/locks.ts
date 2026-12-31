/**
 * Locks Resource
 *
 * Lock contention detection and blocking query identification.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { MEDIUM_PRIORITY } from "../../../utils/resource-annotations.js";
import {
  asBoolean,
  asNullableNumber,
  asNumber,
  asString,
} from "../../../utils/type-guards.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../metadata-fencing.js";

interface LockWarning {
  severity: "HIGH" | "MEDIUM" | "INFO";
  message: string;
  recommendation?: string;
}

interface LockRow {
  locktype: string;
  mode: string;
  granted: boolean;
  pid: number;
  usename: string;
  application_name: string;
  client_addr: string;
  state: string;
  wait_event_type: string;
  wait_event: string;
  relation: string;
  query_preview: string;
  query_duration_seconds: number;
}

function mapLockRow(
  row: Record<string, unknown>,
  rawUntrusted: string[],
  nonce: string,
): LockRow {
  const appName = sanitizeLogText(asString(row["application_name"]).slice(0, 8192));
  const queryPreview = sanitizeLogText(
    redactPgSqlLiterals(asString(row["query_preview"]).slice(0, 8192)),
  ).substring(0, 100);
  if (queryPreview !== "") rawUntrusted.push(queryPreview);
  if (appName !== "") rawUntrusted.push(appName);
  const rawUsename = asString(row["usename"]);
  const rawRelation = asString(row["relation"]);
  return {
    locktype: asString(row["locktype"]),
    mode: asString(row["mode"]),
    granted: asBoolean(row["granted"]),
    pid: asNumber(row["pid"]),
    usename: rawUsename === "" ? "" : fenceMetadataIdentifier(rawUsename, nonce),
    application_name:
      appName === "" ? "" : fenceUntrustedContent(appName, 256, nonce),
    client_addr: asString(row["client_addr"]),
    state: asString(row["state"]),
    wait_event_type: asString(row["wait_event_type"]),
    wait_event: asString(row["wait_event"]),
    relation:
      rawRelation === "" ? "" : fenceMetadataIdentifier(rawRelation, nonce),
    query_preview:
      queryPreview === ""
        ? ""
        : fenceUntrustedContent(queryPreview, 4096, nonce),
    query_duration_seconds: asNumber(row["query_duration_seconds"]),
  };
}

function buildLockWarnings(
  totalLocks: number,
  blockingCount: number,
  truncated: boolean,
  shownCount: number,
  hasExactCounts: boolean,
): LockWarning[] {
  const warnings: LockWarning[] = [];

  if (blockingCount > 0) {
    warnings.push({
      severity: "HIGH",
      message: `${blockingCount.toString()} blocked queries detected`,
      recommendation:
        "Review blocking queries and consider terminating long-running transactions",
    });
  }

  if (totalLocks > 100) {
    warnings.push({
      severity: "MEDIUM",
      message: hasExactCounts
        ? `High number of locks (${totalLocks.toString()}) - showing top ${String(shownCount)}`
        : `High number of locks (${totalLocks.toString()}) - showing top ${String(shownCount)} (counts reflect the fetched slice)`,
      recommendation:
        "May indicate lock contention or long-running transactions",
    });
  } else if (truncated) {
    warnings.push({
      severity: "MEDIUM",
      message: hasExactCounts
        ? `Showing ${String(shownCount)} of ${String(totalLocks)} locks.`
        : `Showing ${String(shownCount)} of ${String(totalLocks)} locks (counts reflect the fetched slice).`,
    });
  }

  if (warnings.length === 0) {
    warnings.push({
      severity: "INFO",
      message: "No lock contention detected",
    });
  }

  return warnings;
}

// [INVARIANT]: ORDER BY l.granted (false < true) prioritizes blocking locks before LIMIT 50; pg_class filter (database = 0 or current DB) matches shared catalogs without cross-DB OID misresolution.
const LOCKS_QUERY = `
                WITH lock_counts AS (
                    SELECT
                        COUNT(*) as total_count,
                        COUNT(*) FILTER (WHERE NOT granted) as total_blocking,
                        COUNT(*) FILTER (WHERE granted) as total_active
                    FROM pg_locks
                    WHERE pid != pg_backend_pid()
                ),
                top_locks AS (
                    SELECT
                        l.locktype,
                        l.mode,
                        l.granted,
                        l.pid,
                        l.relation,
                        l.database,
                        l.classid,
                        l.objid,
                        l.page,
                        l.tuple,
                        l.virtualtransaction,
                        a.query_start
                    FROM pg_locks l
                    LEFT JOIN pg_stat_activity a ON l.pid = a.pid
                    WHERE l.pid != pg_backend_pid()
                    ORDER BY l.granted, a.query_start NULLS LAST, l.pid, l.locktype, l.mode, l.relation NULLS LAST, l.database NULLS LAST, l.classid NULLS LAST, l.objid NULLS LAST, l.page NULLS LAST, l.tuple NULLS LAST, l.virtualtransaction NULLS LAST
                    LIMIT 50
                )
                SELECT
                    tl.locktype,
                    tl.mode,
                    tl.granted,
                    tl.pid,
                    a.usename,
                    LEFT(a.application_name, 256) as application_name,
                    a.client_addr::text as client_addr,
                    a.state,
                    a.wait_event_type,
                    a.wait_event,
                    COALESCE(r.relname, tl.relation::text) as relation,
                    LEFT(a.query, 8193) as query_preview,
                    EXTRACT(EPOCH FROM (now() - a.query_start)) as query_duration_seconds,
                    lc.total_count,
                    lc.total_blocking,
                    lc.total_active
                FROM top_locks tl
                CROSS JOIN lock_counts lc
                LEFT JOIN pg_stat_activity a ON tl.pid = a.pid
                LEFT JOIN pg_class r ON tl.relation = r.oid AND (tl.database = 0 OR tl.database = (SELECT oid FROM pg_database WHERE datname = current_database()))
                ORDER BY tl.granted, tl.query_start NULLS LAST, tl.pid, tl.locktype, tl.mode, tl.relation NULLS LAST, tl.database NULLS LAST, tl.classid NULLS LAST, tl.objid NULLS LAST, tl.page NULLS LAST, tl.tuple NULLS LAST, tl.virtualtransaction NULLS LAST
            `;

const ACTIVE_SESSIONS_QUERY = `
                SELECT COUNT(*) as count FROM pg_stat_activity 
                WHERE pid != pg_backend_pid() 
                  AND state = 'active'
            `;

export function createLocksResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://locks",
    name: "Lock Information",
    description: "Current lock information with contention detection",
    mimeType: "application/json",
    annotations: MEDIUM_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const [locksResult, sessionResult] = await Promise.all([
        adapter.executeQuery(LOCKS_QUERY),
        adapter.executeQuery(ACTIVE_SESSIONS_QUERY),
      ]);
      const nonce = createResponseFenceNonce();
      const untrustedItems: string[] = [];
      const locks = (locksResult.rows ?? []).map((row) =>
        mapLockRow(row, untrustedItems, nonce),
      );
      const firstRow = locksResult.rows?.[0];
      const totalLocks = asNumber(firstRow?.["total_count"], locks.length);
      const activeSessions = asNumber(sessionResult.rows?.[0]?.["count"], 0);
      const rawBlocking = asNullableNumber(firstRow?.["total_blocking"]);
      const rawActive = asNullableNumber(firstRow?.["total_active"]);
      const blockingCount =
        rawBlocking ?? locks.filter((lock) => !lock.granted).length;
      const activeCount =
        rawActive ?? locks.filter((lock) => lock.granted).length;
      const hasExactCounts = rawBlocking !== null && rawActive !== null;
      const truncated = totalLocks > locks.length;
      const warnings = buildLockWarnings(
        totalLocks,
        blockingCount,
        truncated,
        locks.length,
        hasExactCounts,
      );

      const summary =
        totalLocks === 0
          ? `No locks detected. ${String(activeSessions)} active sessions. Empty result is normal when queries complete quickly.`
          : truncated
            ? `${String(totalLocks)} locks total (showing ${String(locks.length)} across ${String(new Set(locks.map((l) => l.pid)).size)} visible processes). ${String(activeSessions)} active sessions.`
            : `${String(totalLocks)} locks held by ${String(new Set(locks.map((l) => l.pid)).size)} processes. ${String(activeSessions)} active sessions.`;

      return {
        totalLocks,
        truncated,
        activeLocks: activeCount,
        blockingLocks: blockingCount,
        activeSessions,
        lockDetails: locks,
        ...(untrustedItems.length > 0
          ? {
              untrustedQueryDigest: fenceUntrustedContent(
                untrustedItems.join("\n"),
                4096,
                nonce,
              ),
            }
          : {}),
        warnings,
        summary,
      };
    },
  };
}
