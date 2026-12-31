/**
 * PostgreSQL pg_stat_kcache - Shared Helpers
 *
 * Version-aware column name detection for pg_stat_kcache.
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../../../../utils/pg-sql-redactor.js";

/**
 * Column naming in pg_stat_kcache changed in version 2.2:
 * - Old (< 2.2): user_time, system_time, reads, writes
 * - New (>= 2.2): exec_user_time, exec_system_time, exec_reads, exec_writes
 *
 * These column names are shared between the pg_stat_kcache VIEW and
 * the pg_stat_kcache() FUNCTION. The VIEW also has _blks variants,
 * but the byte-based names work for both contexts.
 */
export interface KcacheColumns {
  userTime: string;
  systemTime: string;
  reads: string; // bytes (not blocks!)
  writes: string; // bytes (not blocks!)
  minflts: string;
  majflts: string;
}

/** [INVARIANT]: Shared hoisted strict bound matching `pg_kcache_*` documented `1..100` limit contract. */
export const KcacheLimitSchema = z.preprocess(
  coerceStrictNumber,
  z
    .number()
    .int()
    .min(1)
    .max(100)
    .refine(Number.isSafeInteger, {
      error: "limit must be a safe integer between 1 and 100",
    })
    .optional(),
);

/** [INVARIANT]: Fetch +256 chars headroom (capped at 8448 = 8192 + 256) so redaction markers fit before post-redaction slicing to previewLen. */
export function resolveKcacheSqlPreviewLength(previewLen: number): number {
  return Math.min(previewLen + 256, 8448);
}

export async function getKcacheColumnNames(
  adapter: PostgresAdapter,
): Promise<KcacheColumns> {
  const result = await adapter.executeQuery(`
        SELECT c.column_name
        FROM information_schema.columns c
        JOIN pg_catalog.pg_extension e ON e.extname = 'pg_stat_kcache'
        JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
        WHERE c.table_schema = n.nspname
          AND c.table_name = 'pg_stat_kcache'
          AND c.column_name = 'exec_user_time'
    `);
  const isNewVersion = (result.rows?.length ?? 0) > 0;

  if (isNewVersion) {
    return {
      userTime: "exec_user_time",
      systemTime: "exec_system_time",
      reads: "exec_reads",
      writes: "exec_writes",
      minflts: "exec_minflts",
      majflts: "exec_majflts",
    };
  }
  return {
    userTime: "user_time",
    systemTime: "system_time",
    reads: "reads",
    writes: "writes",
    minflts: "minflts",
    majflts: "majflts",
  };
}

/**
 * [INVARIANT]: Redact SQL literals, strip C0/C1/BiDi control characters, slice to
 * `maxLength` (when provided) after redaction, and wrap non-empty `query_preview`
 * values in a single per-response 128-bit nonce XML fence to match `postgres://kcache`.
 */
export function fenceKcacheQueryPreviewRows(
  rows: Record<string, unknown>[],
  maxLength?: number,
): Record<string, unknown>[] {
  const nonce = createResponseFenceNonce();
  return rows.map((row) => {
    const preview = row["query_preview"];
    if (typeof preview !== "string" || preview === "") {
      return row;
    }
    const redacted = sanitizeLogText(redactPgSqlLiterals(preview));
    const bounded =
      maxLength !== undefined && redacted.length > maxLength
        ? redacted.slice(0, maxLength)
        : redacted;
    return {
      ...row,
      query_preview: fenceUntrustedContent(bounded, undefined, nonce),
    };
  });
}

export function compactZeroRows(
  rows: Record<string, unknown>[],
  compact: boolean,
): Record<string, unknown>[] {
  if (!compact) return rows;
  return rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (value !== 0 && value !== "0" && value !== "0 bytes") {
        obj[key] = value;
      }
    }
    return obj;
  });
}
