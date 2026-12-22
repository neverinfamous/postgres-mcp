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

function splitQualifiedRelation(
  rawTable: string,
  defaultSchema: string,
): { target: ScopedTarget; embeddedSchema?: string } | null {
  const clean = rawTable.replace(/"/g, "").trim();
  if (clean === "") return null;
  const firstDot = clean.indexOf(".");
  if (firstDot === -1) return { target: { schema: defaultSchema, table: clean } };
  const secondDot = clean.indexOf(".", firstDot + 1);
  if (secondDot !== -1 || firstDot === 0 || firstDot === clean.length - 1) {
    return null;
  }
  const embeddedSchema = clean.slice(0, firstDot).trim();
  const table = clean.slice(firstDot + 1).trim();
  if (embeddedSchema === "" || table === "") return null;
  return { target: { schema: embeddedSchema, table }, embeddedSchema };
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

const SEQUENCE_TARGET_FUNCTIONS = new Set([
  "nextval",
  "currval",
  "setval",
  "pg_sequence_last_value",
  "pg_sequence_parameters",
]);

function readRegclassSegment(
  raw: string,
  start: number,
): { value: string; next: number } | null {
  if (raw[start] === '"') {
    let out = "";
    for (let i = start + 1; i < raw.length; i++) {
      if (raw[i] !== '"') { out += raw[i] ?? ""; continue; }
      if (raw[i + 1] === '"') { out += '"'; i++; continue; }
      return out === "" ? null : { value: out, next: i + 1 };
    }
    return null;
  }
  const ch = raw[start];
  if (ch === undefined || !/[a-zA-Z_\u0080-\uFFFF]/.test(ch)) return null;
  let i = start;
  while (i < raw.length && raw[i] !== "." && !/\s/.test(raw[i] ?? "")) {
    if (raw[i] === '"') return null;
    i++;
  }
  return i === start
    ? null
    : { value: raw.slice(start, i).replace(/[A-Z]/g, (c) => c.toLowerCase()), next: i };
}

function parseRegclassTarget(raw: string): ScopedTarget | null {
  const s = raw.trim();
  const first = readRegclassSegment(s, 0);
  if (first === null) return null;
  let pos = first.next;
  while (pos < s.length && /\s/.test(s[pos] ?? "")) pos++;
  if (pos === s.length) return { schema: "public", table: first.value };
  if (s[pos] !== ".") return null;
  pos++;
  while (pos < s.length && /\s/.test(s[pos] ?? "")) pos++;
  const second = readRegclassSegment(s, pos);
  return second?.next === s.length ? { schema: first.value, table: second.value } : null;
}

function extractSequenceFunctionTargets(
  tokens: readonly PgToken[],
  targets: ScopedTarget[],
): { ok: boolean; count: number } {
  let count = 0;
  // [INVARIANT]: Scan `nextval`/`currval`/`setval`/`pg_sequence_last_value`/
  // `pg_sequence_parameters(...)` lexically so E-strings, dollar-quoted literals,
  // and quoted function names cannot bypass sequence scope extraction; fail closed
  // on any non-literal argument.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const isSeqFn =
      (tok?.kind === "word" && SEQUENCE_TARGET_FUNCTIONS.has(tok.lower)) ||
      (tok?.kind === "ident" && SEQUENCE_TARGET_FUNCTIONS.has(tok.lower));
    if (!isSeqFn || tokens[i + 1]?.kind !== "lparen") continue;
    const arg = tokens[i + 2];
    if (arg?.kind !== "string" || arg.raw.trim() === "") {
      return { ok: false, count };
    }
    // [INVARIANT]: Fail closed unless the literal argument immediately terminates
    // at `)` (`nextval`/`currval`/`pg_sequence_*`) or `,` (`setval`), optionally
    // after `::regclass` or `::pg_catalog.regclass`, blocking `||` and adjacent-literal
    // concatenation.
    let nextIdx = i + 3;
    const maybeCastFirst = tokens[nextIdx];
    const maybeCastSecond = tokens[nextIdx + 1];
    if (
      maybeCastFirst?.kind === "op" &&
      maybeCastFirst.raw === ":" &&
      maybeCastSecond?.kind === "op" &&
      maybeCastSecond.raw === ":"
    ) {
      const castTok = tokens[nextIdx + 2];
      if (
        (castTok?.kind === "word" || castTok?.kind === "ident") &&
        castTok.lower === "regclass"
      ) {
        nextIdx += 3;
      } else if (
        (castTok?.kind === "word" || castTok?.kind === "ident") &&
        castTok.lower === "pg_catalog" &&
        tokens[nextIdx + 3]?.kind === "dot" &&
        (tokens[nextIdx + 4]?.kind === "word" ||
          tokens[nextIdx + 4]?.kind === "ident") &&
        tokens[nextIdx + 4]?.lower === "regclass"
      ) {
        nextIdx += 5;
      } else {
        return { ok: false, count };
      }
    }
    const terminator = tokens[nextIdx];
    const validTerminator =
      tok.lower === "setval"
        ? terminator?.kind === "comma"
        : terminator?.kind === "rparen";
    if (!validTerminator) {
      return { ok: false, count };
    }
    const seqTarget = parseRegclassTarget(arg.raw);
    if (seqTarget === null) {
      return { ok: false, count };
    }
    targets.push(seqTarget);
    count++;
  }
  return { ok: true, count };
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

function extractExplicitSchema(args: Record<string, unknown>): string | null | undefined {
  for (const key of ["schema", "schemaName"] as const) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") {
      const clean = val.replace(/"/g, "").trim();
      return clean === "" ? null : clean;
    }
  }
  return undefined;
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
        const clean = val.replace(/"/g, "").trim();
        if (clean === "") return false;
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
  // [INVARIANT]: Cluster-wide diagnostic cannot be statically scoped; fail closed.
  if (toolName === "pg_diagnose_database_performance") return [];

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
