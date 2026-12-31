/**
 * PostgreSQL Core Tools - Object Detail Helpers
 *
 * [INVARIANT]: All catalog identifier fields are fenced with `fenceMetadataIdentifier`
 * and SQL expression/definition/source fields with `fenceMetadataSqlExpr` at egress.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { asBoolean, asNumber } from "../../../../utils/type-guards.js";
import { sanitizeTableName } from "../../../../utils/identifiers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
  fenceTableInfo,
} from "../../metadata-fencing.js";

function fenceFields(
  row: Record<string, unknown>,
  identFields: readonly string[],
  sqlFields: readonly string[] = [],
  nonce?: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const field of identFields) {
    const raw = out[field];
    if (typeof raw === "string" && raw !== "") {
      out[field] = fenceMetadataIdentifier(raw, nonce);
    }
  }
  for (const field of sqlFields) {
    const raw = out[field];
    if (typeof raw === "string" && raw !== "") {
      out[field] = fenceMetadataSqlExpr(raw, nonce);
    }
  }
  return out;
}

async function fetchSequenceDetails(
  adapter: PostgresAdapter,
  schemaName: string,
  name: string,
  nonce: string,
): Promise<Record<string, unknown>> {
  let out: Record<string, unknown> = {};
  const qualifiedSeq = sanitizeTableName(name, schemaName);
  const [metaResult, valueResult] = await Promise.all([
    adapter.executeQuery(
      `SELECT s.seqstart as start_value, s.seqmin as min_value, s.seqmax as max_value,
              s.seqincrement as increment, s.seqcycle as cycle, s.seqcache as cache,
              pg_get_userbyid(c.relowner) as owner
       FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2`,
      [schemaName, name],
    ),
    adapter.executeQuery(
      `SELECT last_value, is_called FROM ${qualifiedSeq}`,
    ).catch(() => null), // Best-effort sequence value read; unprivileged callers may lack SELECT on the sequence
  ]);
  const metaRow = metaResult.rows?.[0];
  if (metaRow) {
    out = { ...out, ...fenceFields(metaRow, ["owner"], [], nonce) };
  }
  const seqRow = valueResult?.rows?.[0];
  if (seqRow) {
    const lastValue = asNumber(seqRow["last_value"]);
    const isCalled = asBoolean(seqRow["is_called"]);
    out["last_value"] = lastValue;
    out["is_called"] = isCalled;
    out["current_value"] = isCalled
      ? lastValue
      : `${String(lastValue)} (not yet used, next call returns this value)`;
  }
  return out;
}

async function fetchFunctionDetails(
  adapter: PostgresAdapter,
  schemaName: string,
  name: string,
  nonce: string,
): Promise<Record<string, unknown>> {
  const result = await adapter.executeQuery(
    `SELECT p.proname as name, pg_get_function_arguments(p.oid) as arguments,
            pg_get_function_result(p.oid) as return_type, p.prosrc as source,
            l.lanname as language, p.provolatile as volatility,
            pg_get_userbyid(p.proowner) as owner
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     JOIN pg_language l ON l.oid = p.prolang
     WHERE p.proname = $1 AND n.nspname = $2`,
    [name, schemaName],
  );
  const funcRow = result.rows?.[0];
  if (!funcRow) return {};
  const fenced = fenceFields(
    funcRow,
    ["name", "language", "owner"],
    ["arguments", "return_type", "source"],
    nonce,
  );
  return { ...fenced, returnType: fenced["return_type"] };
}

async function fetchIndexDetails(
  adapter: PostgresAdapter,
  schemaName: string,
  name: string,
  nonce: string,
): Promise<Record<string, unknown>> {
  const result = await adapter.executeQuery(
    `SELECT i.relname as index_name, t.relname as table_name, am.amname as index_type,
            pg_get_indexdef(i.oid) as definition, ix.indisunique as is_unique,
            ix.indisprimary as is_primary, pg_size_pretty(pg_relation_size(i.oid)) as size
     FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid
     JOIN pg_class t ON t.oid = ix.indrelid JOIN pg_am am ON am.oid = i.relam
     JOIN pg_namespace n ON n.oid = i.relnamespace
     WHERE i.relname = $1 AND n.nspname = $2`,
    [name, schemaName],
  );
  const idxRow = result.rows?.[0];
  return idxRow
    ? fenceFields(
        idxRow,
        ["index_name", "table_name", "index_type"],
        ["definition"],
        nonce,
      )
    : {};
}

/**
 * Fetch detailed metadata for a single PostgreSQL object with per-response
 * identifier and SQL-expression fencing applied at egress.
 */
export async function fetchObjectTypeDetails(
  adapter: PostgresAdapter,
  objectType: string,
  name: string,
  schemaName: string,
): Promise<Record<string, unknown>> {
  const nonce = createResponseFenceNonce();
  const details: Record<string, unknown> = {
    name: fenceMetadataIdentifier(name, nonce),
    schema: fenceMetadataIdentifier(schemaName, nonce),
    type: objectType,
  };
  if (objectType === "view" || objectType === "materialized_view") {
    const relkind = objectType === "view" ? "v" : "m";
    const [tableInfo, viewDefResult] = await Promise.all([
      adapter.describeTable(name, schemaName),
      adapter.executeQuery(
        `SELECT pg_get_viewdef(c.oid, true) as definition
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind = '${relkind}'`,
        [name, schemaName],
      ),
    ]);
    const viewRow = viewDefResult.rows?.[0];
    return {
      ...details,
      ...fenceTableInfo(tableInfo, nonce),
      ...(viewRow
        ? { ...fenceFields(viewRow, [], ["definition"], nonce), hasDefinition: true }
        : {}),
    };
  }
  if (objectType === "table" || objectType === "partitioned_table") {
    return {
      ...details,
      ...fenceTableInfo(await adapter.describeTable(name, schemaName), nonce),
    };
  }
  if (objectType === "function") {
    return { ...details, ...(await fetchFunctionDetails(adapter, schemaName, name, nonce)) };
  }
  if (objectType === "sequence") {
    return { ...details, ...(await fetchSequenceDetails(adapter, schemaName, name, nonce)) };
  }
  if (objectType === "index") {
    return { ...details, ...(await fetchIndexDetails(adapter, schemaName, name, nonce)) };
  }
  return details;
}
