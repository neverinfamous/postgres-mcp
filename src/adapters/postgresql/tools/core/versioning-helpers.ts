/**
 * PostgreSQL Core Tools — Optimistic Concurrency Control Helpers
 */

import { createHash } from "node:crypto";
import {
  ConflictError,
  ResourceNotFoundError,
  ValidationError,
} from "../../../../types/errors.js";
import {
  sanitizeIdentifier,
  sanitizeIdentifiers,
  validateIdentifier,
} from "../../../../utils/identifiers.js";

const MAX_PG_IDENT_BYTES = 63;

export function buildOccArtifactNames(
  table: string,
  column: string,
): { triggerName: string; functionName: string } {
  validateIdentifier(table);
  validateIdentifier(column);
  const suffix = `${table}_${column}`;
  const rawFn = `fn_occ_${suffix}`;
  const rawTrg = `trg_occ_${suffix}`;
  return {
    functionName: truncatePgIdentifier(rawFn),
    triggerName: truncatePgIdentifier(rawTrg),
  };
}

// [INVARIANT]: Appends an 8-hex SHA-256 suffix when truncating past PostgreSQL's 63-byte limit to avoid collisions.
function truncatePgIdentifier(raw: string): string {
  if (Buffer.byteLength(raw, "utf8") <= MAX_PG_IDENT_BYTES) {
    validateIdentifier(raw);
    return raw;
  }
  const hashSuffix = `_${createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 8)}`;
  const maxPrefixBytes = MAX_PG_IDENT_BYTES - Buffer.byteLength(hashSuffix, "utf8");
  let prefix = "";
  let bytes = 0;
  for (const ch of raw) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxPrefixBytes) break;
    prefix += ch;
    bytes += chBytes;
  }
  const out = `${prefix}${hashSuffix}`;
  validateIdentifier(out);
  return out;
}

export function buildParameterizedFilter(
  filter: Record<string, unknown>,
  startParamIndex = 1,
): { whereClause: string; params: unknown[]; nextParamIndex: number } {
  const entries = Object.entries(filter).filter(([, v]) => v !== undefined);
  if (entries.length === 0) {
    throw new ValidationError(
      "filter must contain at least one defined column equality predicate",
    );
  }

  const predicates: string[] = [];
  const params: unknown[] = [];
  let idx = startParamIndex;

  for (const [col, val] of entries) {
    const quotedCol = sanitizeIdentifier(col);
    if (val === null) {
      predicates.push(`${quotedCol} IS NULL`);
    } else {
      predicates.push(`${quotedCol} = $${String(idx)}`);
      params.push(val);
      idx += 1;
    }
  }

  return {
    whereClause: predicates.join(" AND "),
    params,
    nextParamIndex: idx,
  };
}

/**
 * [INVARIANT]: Excludes `versionColumn` from `data` assignments and increments it
 * via `COALESCE(..., 0) + 1` to stay aligned with the `OLD`-based trigger in `versioning.ts`.
 */
export function buildParameterizedSetClause(
  data: Record<string, unknown>,
  versionColumn: string,
  startParamIndex = 1,
): { setClause: string; params: unknown[]; nextParamIndex: number } {
  const entries = Object.entries(data).filter(
    ([col, val]) => val !== undefined && col !== versionColumn,
  );
  if (entries.length === 0) {
    throw new ValidationError(
      `data must contain at least one non-version column to update (excluding "${versionColumn}")`,
    );
  }

  const assignments: string[] = [];
  const params: unknown[] = [];
  let idx = startParamIndex;

  for (const [col, val] of entries) {
    const quotedCol = sanitizeIdentifier(col);
    assignments.push(`${quotedCol} = $${String(idx)}`);
    params.push(val);
    idx += 1;
  }

  const quotedVersion = sanitizeIdentifier(versionColumn);
  assignments.push(
    `${quotedVersion} = COALESCE(${quotedVersion}, 0) + 1`,
  );

  return {
    setClause: assignments.join(", "),
    params,
    nextParamIndex: idx,
  };
}

export function buildSelectProjection(
  select: readonly string[] | undefined,
  versionColumn: string,
): string {
  if (!select || select.length === 0) {
    return "*";
  }
  const cols = select.includes(versionColumn)
    ? [...select]
    : [...select, versionColumn];
  return sanitizeIdentifiers(cols).join(", ");
}

export function parseRowVersion(
  row: Record<string, unknown>,
  column: string,
): number {
  const raw = row[column];
  if (typeof raw === "number" && Number.isSafeInteger(raw)) {
    return raw;
  }
  if (typeof raw === "string" && /^-?\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new ValidationError(
    `Column "${column}" does not exist or does not hold an integer version value`,
  );
}

export function buildVersionConflictOrNotFound(
  existingRows: readonly Record<string, unknown>[],
  qualifiedLabel: string,
  versionColumn: string,
  expectedVersion: number,
): ConflictError | ResourceNotFoundError | ValidationError {
  if (existingRows.length === 0) {
    return new ResourceNotFoundError(
      `No row matched filter in ${qualifiedLabel}`,
      { table: qualifiedLabel },
      {
        code: "ROW_NOT_FOUND",
        resourceType: "row",
        resourceName: qualifiedLabel,
      },
    );
  }
  if (existingRows.length > 1) {
    return new ValidationError(
      `Filter matched ${String(existingRows.length)} rows in ${qualifiedLabel}; OCC requires a unique row filter`,
    );
  }
  const first = existingRows[0];
  const currentVersion = first ? parseRowVersion(first, versionColumn) : 0;
  return new ConflictError(
    `Optimistic concurrency version conflict on ${qualifiedLabel}: expected ${String(expectedVersion)}, current is ${String(currentVersion)}`,
    { expectedVersion, currentVersion, table: qualifiedLabel },
    {
      code: "VERSION_CONFLICT",
      conflictType: "optimistic_version",
      suggestion:
        "Re-read the latest row with pg_check_version, merge your changes, and retry pg_conditional_update with the updated expectedVersion.",
    },
  );
}
