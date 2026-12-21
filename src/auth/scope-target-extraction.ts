/**
 * postgres-mcp - Execution-Time Granular Scope Target Extraction
 *
 * Extracted from `scope-enforcement.ts` to keep auth modules below 450 lines.
 * [INVARIANT]: Every exported extractor fails closed (returning `[]` or `false`)
 * when relations cannot be statically scoped or when multi-dot identifiers appear.
 */

import { extractSqlRelations } from "../utils/pg-sql-classifier.js";
import { tokenizePgSql } from "../utils/pg-sql-lexer.js";
import { isRecord } from "../utils/type-guards.js";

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
  "pg_doc_count",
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
  const firstDot = clean.indexOf(".");
  if (firstDot === -1) {
    return { target: { schema: defaultSchema, table: clean } };
  }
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

function extractSqlExpressionRelations(
  expr: string,
  targets: ScopedTarget[],
): boolean {
  for (const rel of extractSqlRelations(expr)) {
    targets.push({ schema: rel.schema ?? "public", table: rel.table });
  }
  let tokens: ReturnType<typeof tokenizePgSql>;
  try {
    tokens = tokenizePgSql(expr);
  } catch {
    return false;
  }
  // [INVARIANT]: Scan `nextval(...)` lexically so E-strings, dollar-quoted literals,
  // and quoted function names cannot bypass sequence scope extraction; fail closed
  // on any non-literal argument.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const isNextval =
      (tok?.kind === "word" && tok.lower === "nextval") ||
      (tok?.kind === "ident" && tok.raw === "nextval");
    if (!isNextval || tokens[i + 1]?.kind !== "lparen") continue;
    const arg = tokens[i + 2];
    if (arg?.kind !== "string" || arg.raw.trim() === "") {
      return false;
    }
    if (!pushQualifiedRelation(arg.raw, "public", undefined, targets)) {
      return false;
    }
  }
  return true;
}

function extractReferenceTarget(
  refs: unknown,
  defaultSchema: string,
  explicitSchema: string | undefined,
  targets: ScopedTarget[],
): boolean {
  if (isRecord(refs) && typeof refs["table"] === "string" && refs["table"].trim() !== "") {
    return pushQualifiedRelation(refs["table"], defaultSchema, explicitSchema, targets);
  }
  if (typeof refs === "string" && refs.trim() !== "") {
    const parenIdx = refs.indexOf("(");
    const refTable = parenIdx >= 0 ? refs.slice(0, parenIdx) : refs;
    return pushQualifiedRelation(refTable, defaultSchema, explicitSchema, targets);
  }
  return true;
}

function extractCreateTableSecondaryTargets(
  args: Record<string, unknown>,
  defaultSchema: string,
  explicitSchema: string | undefined,
  targets: ScopedTarget[],
): boolean {
  const columns = args["columns"];
  if (Array.isArray(columns)) {
    for (const col of columns) {
      if (!isRecord(col)) continue;
      if (!extractReferenceTarget(col["references"], defaultSchema, explicitSchema, targets)) {
        return false;
      }
      for (const exprKey of ["default", "defaultValue", "check"] as const) {
        const expr = col[exprKey];
        if (typeof expr === "string" && expr.trim() !== "" && !extractSqlExpressionRelations(expr, targets)) {
          return false;
        }
      }
    }
  }
  const constraints = args["constraints"];
  if (Array.isArray(constraints)) {
    for (const c of constraints) {
      if (!isRecord(c)) continue;
      if (!extractReferenceTarget(c["references"], defaultSchema, explicitSchema, targets)) {
        return false;
      }
      const expr = c["expression"];
      if (typeof expr === "string" && expr.trim() !== "" && !extractSqlExpressionRelations(expr, targets)) {
        return false;
      }
    }
  }
  return true;
}

function extractSequenceOwnedByTarget(
  ownedBy: unknown,
  defaultSchema: string,
  targets: ScopedTarget[],
): boolean {
  if (typeof ownedBy !== "string" || ownedBy.trim() === "") return true;
  const parts = ownedBy.split(".").map((p) => p.replace(/"/g, "").trim());
  if (parts.length === 2 && parts[0] && parts[1]) {
    targets.push({ schema: defaultSchema, table: parts[0] });
    return true;
  }
  if (parts.length === 3 && parts[0] && parts[1] && parts[2]) {
    targets.push({ schema: parts[0], table: parts[1] });
    return true;
  }
  return false;
}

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
      const extracted = extractSqlRelations(sqlVal);
      if (extracted.length === 0) hasTargetlessStatement = true;
      // [INVARIANT]: Raw SQL ignores `args.schema`; unqualified relations resolve against `"public"`.
      for (const rel of extracted) {
        targets.push({ schema: rel.schema ?? "public", table: rel.table });
      }
    }
  }
  // [INVARIANT]: SQL fragment predicates are scanned for subqueries without failing closed
  // on plain predicates (unlike full SQL keys).
  for (const fragKey of SQL_FRAGMENT_ARG_KEYS) {
    if (skipFilterKey && fragKey === "filter") continue;
    const fragVal = args[fragKey];
    if (typeof fragVal === "string" && fragVal.trim() !== "") {
      for (const rel of extractSqlRelations(fragVal)) {
        targets.push({ schema: rel.schema ?? "public", table: rel.table });
      }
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
        const extracted = extractSqlRelations(stmtSql);
        if (extracted.length === 0) hasTargetlessStatement = true;
        // [INVARIANT]: Raw SQL ignores `args.schema`; unqualified relations resolve against `"public"`.
        for (const rel of extracted) {
          targets.push({ schema: rel.schema ?? "public", table: rel.table });
        }
      }
    }
  }
  return hasTargetlessStatement;
}

function extractExplicitSchema(args: Record<string, unknown>): string | undefined {
  if (typeof args["schema"] === "string" && args["schema"].trim() !== "") {
    return args["schema"].replace(/"/g, "").trim();
  }
  if (typeof args["schemaName"] === "string" && args["schemaName"].trim() !== "") {
    return args["schemaName"].replace(/"/g, "").trim();
  }
  return undefined;
}

export function extractTargetsFromArgs(
  toolName: string,
  args: unknown,
): ScopedTarget[] {
  if (!isRecord(args)) return [];
  // [INVARIANT]: `pg_table_sizes` fails closed when `pattern` is set or `schema` is omitted
  // because the matched relation set cannot be scoped statically.
  if (toolName === "pg_table_sizes" && (args["pattern"] !== undefined || args["schema"] === undefined)) {
    return [];
  }
  if (toolName === "pg_diagnose_database_performance") return [];

  const explicitSchema = extractExplicitSchema(args);
  const defaultSchema = explicitSchema ?? "public";
  const targets: ScopedTarget[] = [];

  if (MIGRATION_TRACKING_TOOLS.has(toolName)) {
    targets.push({ schema: defaultSchema, table: "_mcp_schema_versions" });
  }
  if (SCHEMA_TOOLS_USING_NAME.has(toolName)) {
    for (const key of SCHEMA_NAME_ALIASES) {
      const val = args[key];
      if (typeof val === "string" && val.trim() !== "") {
        targets.push({ schema: val.replace(/"/g, "").trim() });
      }
    }
  } else if (!NON_RELATION_NAME_TOOLS.has(toolName)) {
    for (const key of RELATION_NAME_ALIASES) {
      const val = args[key];
      if (typeof val === "string" && val.trim() !== "" && !pushQualifiedRelation(val, defaultSchema, explicitSchema, targets)) {
        return [];
      }
    }
  }
  for (const key of TABLE_ARG_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "" && !pushQualifiedRelation(val, defaultSchema, explicitSchema, targets)) {
      return [];
    }
  }
  if (toolName === "pg_create_table" && !extractCreateTableSecondaryTargets(args, defaultSchema, explicitSchema, targets)) {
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
