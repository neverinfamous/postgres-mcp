/**
 * postgres-mcp - Execution-Time Granular Scope Target Extraction
 *
 * [INVARIANT]: Every exported extractor fails closed (returning `[]`)
 * when relations cannot be statically scoped or when multi-dot identifiers appear.
 */

import { extractSqlRelations } from "../utils/pg-sql-relations.js";
import { tokenizePgSql, type PgToken } from "../utils/pg-sql-lexer.js";
import { isRecord } from "../utils/type-guards.js";
import {
  extractCreateTableSecondaryTargets,
  extractSequenceOwnedByTarget,
  type DdlTargetDeps,
} from "./scope-ddl-targets.js";
import {
  extractSequenceFunctionTargets,
  SEQUENCE_TARGET_FUNCTIONS,
} from "./scope-regclass-targets.js";

export interface ScopedTarget {
  readonly schema: string;
  readonly table?: string;
}

const TABLE_ARG_KEYS = [
  "table",
  "tableName",
  "parent",
  "parentTable",
  "partition",
  "partitionTable",
  "partitionName",
  "targetTable",
  "collection",
] as const;

const SCHEMA_TOOLS_USING_NAME = new Set([
  "pg_create_schema",
  "pg_drop_schema",
]);

const MIGRATION_TRACKING_TOOLS = new Set([
  "pg_migration_init",
  "pg_migration_record",
  "pg_migration_history",
  "pg_migration_status",
]);

const NON_SQL_QUERY_TOOLS = new Set([
  "pg_text_search",
  "pg_text_rank",
  "pg_text_headline",
  "pg_fuzzy_match",
  "pg_trigram_similarity",
  "pg_like_search",
  "pg_regexp_match",
  "pg_hybrid_search",
  "pg_ltree_match",
]);

const NON_SQL_FILTER_TOOLS = new Set([
  "pg_doc_find",
  "pg_doc_modify",
  "pg_doc_remove",
]);

const NON_RELATION_NAME_TOOLS = new Set([
  "pg_role_create",
  "pg_role_drop",
  "pg_role_attributes",
  "pg_role_grants",
  "pg_role_set",
  "pg_cron_schedule",
  "pg_cron_schedule_in_database",
  "pg_cron_unschedule",
  "pg_cron_alter_job",
  "pg_transaction_savepoint",
  "pg_transaction_release",
  "pg_transaction_rollback_to",
  "pg_set_config",
  "pg_show_settings",
  "pg_create_index",
  "pg_vector_create_index",
  "pg_doc_create_index",
  "pg_spatial_index",
  "pg_create_fts_index",
  "pg_table_sizes",
  "pg_performance_baseline",
]);

const SQL_ARG_KEYS = [
  "sql",
  "query",
  "statement",
  "migrationSql",
  "rollbackSql",
  "query1",
  "query2",
  "sql1",
  "sql2",
  "sqlA",
  "sqlB",
  "queryA",
  "queryB",
  "definition",
] as const;

const SQL_FRAGMENT_ARG_KEYS = [
  "where",
  "condition",
  "filter",
  "having",
  "partitionKey",
  "subpartitionKey",
  "forValues",
] as const;

const RELATION_NAME_ALIASES = [
  "name",
  "object",
  "objectName",
  "viewName",
  "view",
  "sequenceName",
  "sequence",
] as const;

const SCHEMA_NAME_ALIASES = ["name", "schemaName", "schema"] as const;

function readQuotedOrPlainSegment(
  raw: string,
  start: number,
): { value: string; next: number } | null {
  if (raw[start] === '"') {
    let out = "";
    for (let i = start + 1; i < raw.length; i++) {
      if (raw[i] !== '"') {
        out += raw[i] ?? "";
        continue;
      }
      if (raw[i + 1] === '"') {
        out += '"';
        i++;
        continue;
      }
      return out.trim() === "" ? null : { value: out, next: i + 1 };
    }
    return null;
  }
  let i = start;
  while (i < raw.length && raw[i] !== "." && !/\s/.test(raw[i] ?? "")) {
    if (raw[i] === '"') return null;
    i++;
  }
  return i === start
    ? null
    : {
        value: raw.slice(start, i).replace(/[A-Z]/g, (c) => c.toLowerCase()),
        next: i,
      };
}

function splitQualifiedRelation(
  rawTable: string,
  defaultSchema: string,
): { target: ScopedTarget; embeddedSchema?: string } | null {
  const s = rawTable.trim();
  if (s === "") return null;
  const first = readQuotedOrPlainSegment(s, 0);
  if (first === null) return null;
  let pos = first.next;
  while (pos < s.length && /\s/.test(s[pos] ?? "")) pos++;
  if (pos === s.length) return { target: { schema: defaultSchema, table: first.value } };
  if (s[pos] !== ".") return null;
  pos++;
  while (pos < s.length && /\s/.test(s[pos] ?? "")) pos++;
  const second = readQuotedOrPlainSegment(s, pos);
  if (second?.next !== s.length) return null;
  return {
    target: { schema: first.value, table: second.value },
    embeddedSchema: first.value,
  };
}

function pushQualifiedRelation(
  rawTable: string,
  defaultSchema: string,
  explicitSchema: string | undefined,
  targets: ScopedTarget[],
): boolean {
  const parsed = splitQualifiedRelation(rawTable, defaultSchema);
  if (parsed === null) return false;
  targets.push(parsed.target);
  if (
    explicitSchema !== undefined &&
    parsed.embeddedSchema !== undefined &&
    parsed.embeddedSchema !== explicitSchema &&
    parsed.target.table !== undefined
  ) {
    // [INVARIANT]: Authorize BOTH embedded and explicit schemas when both are supplied.
    targets.push({ schema: explicitSchema, table: parsed.target.table });
  }
  return true;
}

function scanSqlAndSequenceTargets(
  sql: string,
  targets: ScopedTarget[],
): { ok: boolean; extracted: ReturnType<typeof extractSqlRelations>; seqCount: number } {
  let tokens: PgToken[];
  try {
    tokens = tokenizePgSql(sql);
  } catch {
    return { ok: false, extracted: [], seqCount: 0 };
  }
  const extracted = extractSqlRelations(sql, tokens);
  const seq = extractSequenceFunctionTargets(tokens, targets);
  return { ok: seq.ok, extracted, seqCount: seq.count };
}

const DDL_TARGET_DEPS: DdlTargetDeps = {
  sequenceTargetFunctions: SEQUENCE_TARGET_FUNCTIONS,
  pushQualifiedRelation,
  scanSqlAndSequenceTargets,
};

function extractSqlTargets(
  toolName: string,
  args: Record<string, unknown>,
  targets: ScopedTarget[],
): boolean {
  let hasTargetlessStatement = false;
  const skipQueryKey = NON_SQL_QUERY_TOOLS.has(toolName);
  const skipFilterKey = NON_SQL_FILTER_TOOLS.has(toolName);

  for (const sqlKey of SQL_ARG_KEYS) {
    if (skipQueryKey && sqlKey === "query") continue;
    const sqlVal = args[sqlKey];
    if (typeof sqlVal === "string" && sqlVal.trim() !== "") {
      const scanned = scanSqlAndSequenceTargets(sqlVal, targets);
      if (!scanned.ok) return true;
      if (scanned.extracted.length === 0 && scanned.seqCount === 0) hasTargetlessStatement = true;
      // [INVARIANT]: Raw SQL ignores `args.schema`; unqualified relations resolve against `"public"`.
      for (const rel of scanned.extracted) {
        targets.push({ schema: rel.schema ?? "public", table: rel.table });
      }
    }
  }
  // [INVARIANT]: SQL fragment predicates are scanned for subqueries and sequence
  // function calls without failing closed on plain predicates (unlike full SQL keys).
  for (const fragKey of SQL_FRAGMENT_ARG_KEYS) {
    if (skipFilterKey && fragKey === "filter") continue;
    const fragVal = args[fragKey];
    if (typeof fragVal === "string" && fragVal.trim() !== "") {
      const scanned = scanSqlAndSequenceTargets(fragVal, targets);
      if (!scanned.ok) return true;
      for (const rel of scanned.extracted) {
        targets.push({ schema: rel.schema ?? "public", table: rel.table });
      }
    }
  }
  // [INVARIANT]: `key` is a preprocessor alias for `partitionKey` on `pg_create_partitioned_table`
  // (excluded from global `SQL_FRAGMENT_ARG_KEYS` because pgcrypto tools use `key` for secrets).
  if (
    toolName === "pg_create_partitioned_table" &&
    typeof args["key"] === "string" &&
    args["key"].trim() !== ""
  ) {
    const scanned = scanSqlAndSequenceTargets(args["key"], targets);
    if (!scanned.ok) return true;
    for (const rel of scanned.extracted) {
      targets.push({ schema: rel.schema ?? "public", table: rel.table });
    }
  }
  if (Array.isArray(args["statements"])) {
    for (const stmt of args["statements"]) {
      const stmtSql =
        typeof stmt === "string"
          ? stmt
          : isRecord(stmt)
            ? (stmt["sql"] ?? stmt["query"])
            : undefined;
      if (typeof stmtSql === "string" && stmtSql.trim() !== "") {
        const scanned = scanSqlAndSequenceTargets(stmtSql, targets);
        if (!scanned.ok) return true;
        if (scanned.extracted.length === 0 && scanned.seqCount === 0) hasTargetlessStatement = true;
        // [INVARIANT]: Raw SQL ignores `args.schema`; unqualified relations resolve against `"public"`.
        for (const rel of scanned.extracted) {
          targets.push({ schema: rel.schema ?? "public", table: rel.table });
        }
      }
    }
  }
  return hasTargetlessStatement;
}

function parseBalancedSchemaIdentifier(raw: string): string | null {
  const s = raw.trim();
  if (s === "") return null;
  const seg = readQuotedOrPlainSegment(s, 0);
  if (seg?.next !== s.length || seg.value === "") return null;
  return seg.value;
}

function extractExplicitSchema(args: Record<string, unknown>): string | null | undefined {
  let resolved: string | undefined;
  for (const key of ["schema", "schemaName"] as const) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") {
      const clean = parseBalancedSchemaIdentifier(val);
      if (clean === null) return null;
      if (resolved !== undefined && resolved !== clean) return null;
      resolved = clean;
    }
  }
  return resolved;
}

function collectNamedRelationTargets(
  toolName: string,
  args: Record<string, unknown>,
  defaultSchema: string,
  explicitSchema: string | undefined,
  targets: ScopedTarget[],
): boolean {
  const siblingEmbeddedSchemas = new Set<string>();
  const unqualifiedSiblingTables: string[] = [];
  const collectRelationArg = (val: string): boolean => {
    if (!pushQualifiedRelation(val, defaultSchema, explicitSchema, targets)) {
      return false;
    }
    if (explicitSchema === undefined) {
      const parsed = splitQualifiedRelation(val, defaultSchema);
      if (parsed !== null) {
        if (parsed.embeddedSchema !== undefined) {
          siblingEmbeddedSchemas.add(parsed.embeddedSchema);
        } else if (parsed.target.table !== undefined) {
          unqualifiedSiblingTables.push(parsed.target.table);
        }
      }
    }
    return true;
  };
  if (SCHEMA_TOOLS_USING_NAME.has(toolName)) {
    for (const key of SCHEMA_NAME_ALIASES) {
      const val = args[key];
      if (typeof val === "string" && val.trim() !== "") {
        const clean = parseBalancedSchemaIdentifier(val);
        if (clean === null) return false;
        targets.push({ schema: clean });
      }
    }
  } else if (!NON_RELATION_NAME_TOOLS.has(toolName)) {
    for (const key of RELATION_NAME_ALIASES) {
      const val = args[key];
      if (typeof val === "string" && val.trim() !== "" && !collectRelationArg(val)) {
        return false;
      }
    }
  }
  for (const key of TABLE_ARG_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "" && !collectRelationArg(val)) {
      return false;
    }
  }
  if (toolName === "pg_partman_undo_partition") {
    const val = args["target"];
    if (typeof val === "string" && val.trim() !== "" && !collectRelationArg(val)) {
      return false;
    }
  }
  // [INVARIANT]: Authorize unqualified sibling tables against every sibling embedded schema when args.schema is omitted.
  if (explicitSchema === undefined && siblingEmbeddedSchemas.size > 0) {
    for (const embSchema of siblingEmbeddedSchemas) {
      if (embSchema === defaultSchema) continue;
      for (const tbl of unqualifiedSiblingTables) {
        targets.push({ schema: embSchema, table: tbl });
      }
    }
  }
  return true;
}

export function extractTargetsFromArgs(
  toolName: string,
  args: unknown,
): ScopedTarget[] {
  if (!isRecord(args)) return [];
  // [INVARIANT]: `pg_table_sizes` fails closed when `pattern` (or its `table`/`name`
  // aliases) is set or `schema` is omitted because LIKE matching cannot be scoped statically.
  if (
    toolName === "pg_table_sizes" &&
    (args["pattern"] !== undefined ||
      args["table"] !== undefined ||
      args["name"] !== undefined ||
      args["schema"] === undefined)
  ) {
    return [];
  }
  // [INVARIANT]: Cluster-wide diagnostic and cross-schema cascade traversal cannot
  // be statically scoped under `schema:*`/`table:*:*` tokens; fail closed.
  if (
    toolName === "pg_diagnose_database_performance" ||
    toolName === "pg_cascade_simulator"
  ) {
    return [];
  }

  const explicitSchema = extractExplicitSchema(args);
  if (explicitSchema === null) return [];
  const defaultSchema = explicitSchema ?? "public";
  const targets: ScopedTarget[] = [];

  if (MIGRATION_TRACKING_TOOLS.has(toolName)) {
    targets.push({ schema: defaultSchema, table: "_mcp_schema_versions" });
  }
  if (!collectNamedRelationTargets(toolName, args, defaultSchema, explicitSchema, targets)) {
    return [];
  }
  if (
    (toolName === "pg_create_table" ||
      toolName === "pg_create_partitioned_table") &&
    !extractCreateTableSecondaryTargets(
      args,
      defaultSchema,
      explicitSchema,
      targets,
      DDL_TARGET_DEPS,
    )
  ) {
    return [];
  }
  if (toolName === "pg_create_sequence" && !extractSequenceOwnedByTarget(args["ownedBy"], defaultSchema, targets)) {
    return [];
  }
  // [INVARIANT]: Returning `[]` triggers a fail-closed `InsufficientScopeError` in
  // `authorizeToolCall` rather than skipping granular scope checks.
  if (extractSqlTargets(toolName, args, targets)) return [];
  if (explicitSchema !== undefined && !targets.some((t) => t.schema === explicitSchema)) {
    targets.push({ schema: explicitSchema });
  }
  return targets;
}
