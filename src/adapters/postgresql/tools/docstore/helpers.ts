/**
 * PostgreSQL Document Store - Shared Helpers
 *
 * Utilities for document collection tools: identifier validation,
 * filter parsing, collection existence checks, and table reference escaping.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { sanitizeTableName } from "../../../../utils/identifiers.js";
import { ValidationError } from "../../../../types/errors.js";
import { exceedsJsonBracketDepth } from "../../schemas/jsonb/utils.js";

/** Dotted JSON document field path identifier (e.g., `address.city`). */
export const IDENTIFIER_RE =
  /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;

/** Strict PostgreSQL object identifier pattern (no dots; use isValidSqlIdentifier to also enforce the 63-byte UTF-8 limit). */
export const SQL_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;

export function isValidSqlIdentifier(name: string): boolean {
  return SQL_IDENTIFIER_RE.test(name) && Buffer.byteLength(name, "utf8") <= 63;
}

// Valid JSON path: $, $.field, $.field.sub, $.field[0], $[0], $[*]
export const JSON_PATH_RE =
  /^(\$)((\.([a-zA-Z_][a-zA-Z0-9_]*))((\[\d+\])|(\[\*\]))?)*((\[\d+\])|(\[\*\]))?$/;

const MAX_DOCSTORE_FILTER_BYTES = 65_536;
const MAX_DOCSTORE_IN_ELEMENTS = 1_000;

const COMPARISON_OPS: Record<string, string> = {
  $gt: ">",
  $gte: ">=",
  $lt: "<",
  $lte: "<=",
  $ne: "!=",
};

const ARRAY_OPS: Record<string, string> = {
  $in: "IN",
  $nin: "NOT IN",
};

interface FilterClause {
  where: string;
  params: unknown[];
}

function buildJsonPathCastFloat(field: string): string {
  const parts = field.split(".");
  if (parts.length === 1) return `(doc->>'${parts[0] ?? ""}')::float`;
  const last = parts.pop() ?? "";
  return (
    `(doc` + parts.map((p) => `->'${p}'`).join("") + `->>'${last}')::float`
  );
}

function buildJsonPath(field: string): string {
  const parts = field.split(".");
  if (parts.length === 1) return `doc->>'${parts[0] ?? ""}'`;
  const last = parts.pop() ?? "";
  return `doc` + parts.map((p) => `->'${p}'`).join("") + `->>'${last}'`;
}

const MAX_FILTER_DEPTH = 64;

function hasNestedOperators(obj: Record<string, unknown>, depth = 0): boolean {
  if (depth > MAX_FILTER_DEPTH) {
    throw new ValidationError(
      `Document filter exceeds maximum nesting depth (${String(MAX_FILTER_DEPTH)})`,
    );
  }
  for (const [key, val] of Object.entries(obj)) {
    if (key.startsWith("$")) return true;
    if (isRecord(val) && hasNestedOperators(val, depth + 1)) return true;
  }
  return false;
}

function assertJsonFilterPrimitive(val: unknown, context: string): string {
  if (typeof val === "number") {
    if (!Number.isFinite(val)) {
      throw new ValidationError(`Invalid non-finite numeric operand in ${context}`);
    }
    return String(val);
  }
  if (typeof val === "string" || typeof val === "boolean") {
    return String(val);
  }
  throw new ValidationError(
    `Unsupported non-primitive operand in ${context}; expected string, finite number, or boolean.`,
  );
}

function parseOperatorFilter(
  field: string,
  opObj: Record<string, unknown>,
  paramOffset: number,
): FilterClause | null {
  const opKeys = Object.keys(opObj);
  const op = opKeys[0];
  if (opKeys.length !== 1 || !op?.startsWith("$")) {
    return null;
  }

  const opVal = opObj[op];
  const compOp = COMPARISON_OPS[op];
  if (compOp !== undefined) {
    if (typeof opVal === "number") {
      if (!Number.isFinite(opVal)) {
        throw new ValidationError(`Invalid non-finite numeric operand for ${op}`);
      }
      return {
        where: `${buildJsonPathCastFloat(field)} ${compOp} $${String(paramOffset + 1)}::float`,
        params: [String(opVal)],
      };
    }
    return {
      where: `${buildJsonPath(field)} ${compOp} $${String(paramOffset + 1)}`,
      params: [assertJsonFilterPrimitive(opVal, op)],
    };
  }

  const arrOp = ARRAY_OPS[op];
  if (arrOp === undefined || !Array.isArray(opVal) || opVal.length === 0) {
    return null;
  }
  if (opVal.length > MAX_DOCSTORE_IN_ELEMENTS) {
    throw new ValidationError(
      `${op} array exceeds maximum length of ${String(MAX_DOCSTORE_IN_ELEMENTS)} elements`,
    );
  }

  const allNumbers = opVal.every((v) => typeof v === "number");
  const placeholders = opVal
    .map(
      (_, i) => `$${String(paramOffset + 1 + i)}${allNumbers ? "::float" : ""}`,
    )
    .join(", ");
  const lhs = allNumbers ? buildJsonPathCastFloat(field) : buildJsonPath(field);
  return {
    where: `${lhs} ${arrOp} (${placeholders})`,
    params: opVal.map((v) => assertJsonFilterPrimitive(v, op)),
  };
}

export function parseJsonObjectFilter(
  filter: string,
  paramOffset: number,
): FilterClause | null {
  const trimmed = filter.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_DOCSTORE_FILTER_BYTES) {
    throw new ValidationError(
      `Document filter exceeds maximum size of ${String(MAX_DOCSTORE_FILTER_BYTES)} bytes`,
    );
  }
  if (exceedsJsonBracketDepth(trimmed, MAX_FILTER_DEPTH)) {
    throw new ValidationError(
      `Document filter exceeds maximum nesting depth of ${String(MAX_FILTER_DEPTH)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(filter);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) return null;
  const keys = Object.keys(parsed);
  if (keys.length === 0 || !keys.every((k) => IDENTIFIER_RE.test(k))) {
    return null;
  }

  if (!hasNestedOperators(parsed)) {
    const firstKey = keys[0];
    if (keys.length === 1 && firstKey !== undefined) {
      const firstVal = parsed[firstKey];
      if (
        typeof firstVal === "string" ||
        typeof firstVal === "number" ||
        typeof firstVal === "boolean"
      ) {
        return {
          where: `${buildJsonPath(firstKey)} = $${String(paramOffset + 1)}`,
          params: [String(firstVal)],
        };
      }
    }
    return {
      where: `doc @> $${String(paramOffset + 1)}::jsonb`,
      params: [JSON.stringify(parsed)],
    };
  }

  const clauses: string[] = [];
  const params: unknown[] = [];
  let currentOffset = paramOffset;

  for (const [field, value] of Object.entries(parsed)) {
    if (isRecord(value)) {
      const opClause = parseOperatorFilter(field, value, currentOffset);
      if (opClause === null) {
        throw new ValidationError(
          "Unsupported filter structure: Nested operators are not supported. Use dot-notation (e.g., {'address.city': {'$gt': 'A'}}).",
        );
      }
      clauses.push(opClause.where);
      params.push(...opClause.params);
      currentOffset += opClause.params.length;
    } else {
      clauses.push(`${buildJsonPath(field)} = $${String(currentOffset + 1)}`);
      params.push(assertJsonFilterPrimitive(value, field));
      currentOffset += 1;
    }
  }

  return {
    where: clauses.join(" AND "),
    params,
  };
}

function parsePathExistenceFilter(
  filter: string,
  paramOffset: number,
): FilterClause {
  if (!filter.startsWith("$")) {
    throw new Error(
      `Invalid filter: "${filter}". Use JSON path ($.field), _id value, or field=value format.`,
    );
  }
  if (!JSON_PATH_RE.test(filter)) {
    throw new Error(
      `Invalid JSON path: "${filter}". Only alphanumeric field names, array indices, and dot notation are allowed.`,
    );
  }

  if (filter.includes("[")) {
    return {
      where: `jsonb_path_exists(doc, $${String(paramOffset + 1)}::jsonpath)`,
      params: [filter],
    };
  }
  if (filter === "$") {
    return { where: "doc IS NOT NULL", params: [] };
  }
  const pathParts = filter.substring(2).split(".");
  if (
    pathParts.length === 1 &&
    pathParts[0] !== undefined &&
    pathParts[0] !== ""
  ) {
    return {
      where: `doc ? $${String(paramOffset + 1)}`,
      params: [pathParts[0]],
    };
  }

  const pathArgs = pathParts
    .map((_p, i) => `$${String(paramOffset + 1 + i)}`)
    .join(", ");
  return {
    where: `jsonb_extract_path_text(doc, ${pathArgs}) IS NOT NULL`,
    params: pathParts,
  };
}

/**
 * Parse filter string into a WHERE clause with parameterized queries.
 * Supports:
 * - _id match: 32-char hex string → WHERE _id = $1
 * - JSON object: single-key equality, multi-key `@>` containment, `$gt`/`$gte`/`$lt`/`$lte`/`$ne`/`$in`/`$nin` operators
 * - Field equality: name=Alice → WHERE doc->>'name' = $1
 * - JSON path existence: $.name → WHERE doc ? $1, nested dot paths (`$.a.b`) → `jsonb_extract_path_text(doc, ...) IS NOT NULL`, array paths (`$.items[0]`, `$.items[*]`) → `jsonb_path_exists`
 */
export function parseDocFilter(filter: string, paramOffset = 0): FilterClause {
  if (/^[a-f0-9]{32}$/i.test(filter)) {
    return { where: `_id = $${String(paramOffset + 1)}`, params: [filter] };
  }

  const jsonClause = parseJsonObjectFilter(filter, paramOffset);
  if (jsonClause !== null) return jsonClause;

  const eqMatch = /^([a-zA-Z_][a-zA-Z0-9_.]*)=(.+)$/.exec(filter);
  if (eqMatch) {
    const field = eqMatch[1] ?? "";
    const value = eqMatch[2] ?? "";
    if (!IDENTIFIER_RE.test(field)) {
      throw new Error(
        `Invalid field name in filter: "${field}". Field names must be valid identifiers.`,
      );
    }
    return {
      where: `${buildJsonPath(field)} = $${String(paramOffset + 1)}`,
      params: [value],
    };
  }

  return parsePathExistenceFilter(filter, paramOffset);
}

/**
 * Check if a collection relation exists via `pg_catalog.pg_class` joined with `pg_catalog.pg_namespace`.
 * Returns a discriminated result distinguishing schema-not-found from collection-not-found,
 * plus `relkind` when the relation exists.
 */
export async function checkCollectionExists(
  adapter: PostgresAdapter,
  collection: string,
  schema?: string,
): Promise<
  | { exists: true; relkind?: string }
  | { exists: false; reason: "schema" | "collection"; name: string }
> {
  const schemaName = normalizeDocSchema(schema);
  const [schemaCheck, result] = await Promise.all([
    adapter.executeQuery(
      "SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1",
      [schemaName],
    ),
    adapter.executeQuery(
      `SELECT c.relkind FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2`,
      [schemaName, collection],
    ),
  ]);
  if (!schemaCheck?.rows || schemaCheck.rows.length === 0) {
    return { exists: false, reason: "schema", name: schemaName };
  }
  const firstRow = result.rows?.[0];
  if (firstRow !== undefined) {
    return {
      exists: true,
      ...(typeof firstRow["relkind"] === "string"
        ? { relkind: firstRow["relkind"] }
        : {}),
    };
  }
  return { exists: false, reason: "collection", name: collection };
}

/**
 * Normalize omitted or blank document-store schema names to `"public"`.
 */
export function normalizeDocSchema(schema?: string): string {
  return schema === undefined || schema.trim() === "" ? "public" : schema;
}

/**
 * Build a validated, double-quoted PostgreSQL table reference.
 */
export function escapeTableRef(name: string, schema?: string): string {
  return sanitizeTableName(name, normalizeDocSchema(schema));
}
