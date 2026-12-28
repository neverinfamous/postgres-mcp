/**
 * postgres-mcp — Partitioning Preprocessing
 *
 * Preprocessing functions to normalize partition parameters.
 * Handles aliases, schema.table parsing, and bounds construction.
 */

import { isRecord } from "../../../../utils/type-guards.js";

/**
 * Parse schema from schema.table format identifier
 * Returns { name, schema } or undefined if input is undefined, null, or empty.
 */
export function parseSchemaFromIdentifier(
  value: unknown,
):
  | { name: string; schema: string | undefined }
  | { name: unknown; schema: undefined }
  | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string" && value.includes(".")) {
    const parts = value.split(".");
    const [schemaPart, namePart] = parts;
    if (
      parts.length === 2 &&
      schemaPart !== undefined &&
      namePart !== undefined &&
      schemaPart !== "" &&
      namePart !== ""
    ) {
      return { name: namePart, schema: schemaPart };
    }
  }
  return { name: value, schema: undefined };
}

/**
 * Escape embedded single quotes in SQL string literals.
 * Doubles `'` → `''` per SQL standard to prevent broken DDL or injection
 * when interpolating user-provided values into partition bound clauses.
 */
function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function stripMatchingAliasPrefix(
  result: Record<string, unknown>,
  keys: readonly string[],
  schema: unknown,
): void {
  for (const key of keys) {
    const val = result[key];
    if (typeof val !== "string" || !val.includes(".")) continue;
    const parsedAlias = parseSchemaFromIdentifier(val);
    if (parsedAlias && parsedAlias.schema === schema && typeof parsedAlias.name === "string") {
      result[key] = parsedAlias.name;
    }
  }
}

/**
 * Normalize schema.table identifiers for parent and partition alias fields.
 */
function normalizeIdentifierAliases(result: Record<string, unknown>): void {
  const parsedParent = parseSchemaFromIdentifier(
    result["parent"] ?? result["parentTable"] ?? result["table"],
  );
  const parsedPartition = parseSchemaFromIdentifier(
    result["name"] ?? result["partition"] ?? result["partitionTable"] ?? result["partitionName"],
  );
  // [INVARIANT]: Do not hoist parent's embedded schema into `result.schema` when the partition/name specifies a different schema, or handleCreatePartition/attach will falsely reject a valid cross-schema partition as a schema conflict.
  const hasCrossSchemaPartition =
    parsedParent?.schema !== undefined &&
    parsedPartition?.schema !== undefined &&
    parsedParent.schema !== parsedPartition.schema;

  if (parsedParent?.schema && result["schema"] === undefined && !hasCrossSchemaPartition) {
    result["schema"] = parsedParent.schema;
  }
  if (
    parsedParent &&
    typeof parsedParent.name === "string" &&
    (parsedParent.schema === undefined || result["schema"] === parsedParent.schema)
  ) {
    stripMatchingAliasPrefix(result, ["parent", "parentTable", "table"], result["schema"]);
  }

  if (parsedPartition?.schema && result["schema"] === undefined && !hasCrossSchemaPartition) {
    result["schema"] = parsedPartition.schema;
  }
  if (
    parsedPartition &&
    typeof parsedPartition.name === "string" &&
    (parsedPartition.schema === undefined || result["schema"] === parsedPartition.schema)
  ) {
    stripMatchingAliasPrefix(result, ["name", "partition", "partitionTable", "partitionName"], result["schema"]);
  }
}

/**
 * Resolve partition naming and bound aliases into canonical fields.
 */
function normalizeBoundAliases(result: Record<string, unknown>): void {
  if (result["parentTable"] !== undefined && result["parent"] === undefined) {
    result["parent"] = result["parentTable"];
  }
  if (result["table"] !== undefined && result["parent"] === undefined) {
    result["parent"] = result["table"];
  }
  if (result["partitionName"] !== undefined && result["name"] === undefined) {
    result["name"] = result["partitionName"];
  }
  if (result["name"] !== undefined && result["partitionName"] === undefined) {
    result["partitionName"] = result["name"];
  }
  if (
    result["partitionName"] !== undefined &&
    result["partition"] === undefined
  ) {
    result["partition"] = result["partitionName"];
  }
  if (
    result["partitionTable"] !== undefined &&
    result["partition"] === undefined
  ) {
    result["partition"] = result["partitionTable"];
  }
  if (result["rangeFrom"] !== undefined && result["from"] === undefined) {
    result["from"] = result["rangeFrom"];
  }
  if (result["rangeTo"] !== undefined && result["to"] === undefined) {
    result["to"] = result["rangeTo"];
  }
  if (result["listValues"] !== undefined && result["values"] === undefined) {
    result["values"] = result["listValues"];
  }
  if (result["hashModulus"] !== undefined && result["modulus"] === undefined) {
    result["modulus"] = result["hashModulus"];
  }
  if (
    result["hashRemainder"] !== undefined &&
    result["remainder"] === undefined
  ) {
    result["remainder"] = result["hashRemainder"];
  }
  if (result["default"] === true && result["isDefault"] === undefined) {
    result["isDefault"] = result["default"];
  }
}

/**
 * Synthesize `forValues` from range, list, hash, or default shorthand params.
 */
function buildForValuesClause(result: Record<string, unknown>): void {
  if (result["forValues"] !== undefined) return;

  if (typeof result["from"] === "string" && typeof result["to"] === "string") {
    result["forValues"] = `FROM ('${escapeSqlLiteral(result["from"])}') TO ('${escapeSqlLiteral(result["to"])}')`;
    return;
  }

  if (Array.isArray(result["values"])) {
    const rawVals: unknown[] = result["values"];
    const stringVals: string[] = [];
    for (const v of rawVals) {
      if (typeof v !== "string") return;
      stringVals.push(v);
    }
    if (stringVals.length === 0) return;
    const quotedValues = stringVals
      .map((v) => `'${escapeSqlLiteral(v)}'`)
      .join(", ");
    result["forValues"] = `IN (${quotedValues})`;
    return;
  }

  const mod = result["modulus"];
  const rem = result["remainder"];
  if (
    typeof mod === "number" &&
    typeof rem === "number" &&
    Number.isSafeInteger(mod) &&
    Number.isSafeInteger(rem) &&
    mod >= 1 &&
    rem >= 0 &&
    rem < mod
  ) {
    result["forValues"] = `WITH (MODULUS ${String(mod)}, REMAINDER ${String(rem)})`;
    return;
  }

  if (result["isDefault"] === true) {
    // [INVARIANT]: Sentinel string consumed by partitioning handlers to emit DEFAULT instead of FOR VALUES
    result["forValues"] = "__DEFAULT__";
  }
}

/**
 * Preprocess partition aliases (`parentTable`/`table` -> `parent`, `partitionName` <-> `name`, `partitionName`/`partitionTable` -> `partition`), build `forValues` (`rangeFrom`/`rangeTo`/`from`/`to`, `listValues`/`values`, `hashModulus`/`hashRemainder`/`modulus`/`remainder`, `default` -> `isDefault`), and lowercase `subpartitionBy`.
 */
export function preprocessPartitionParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }

  const result: Record<string, unknown> = { ...input };
  normalizeIdentifierAliases(result);
  normalizeBoundAliases(result);
  buildForValuesClause(result);

  if (typeof result["subpartitionBy"] === "string") {
    result["subpartitionBy"] = result["subpartitionBy"].toLowerCase();
  }

  return result;
}
