/**
 * postgres-mcp — Lexical DDL & `search_path` Statement Analyzer
 *
 * Single-pass lexical analyzer for DDL mutations and session search_path changes.
 */

import { tokenizePgSql, type PgToken } from "../../utils/pg-sql-lexer.js";
import type { DdlTableTarget, SchemaChangeEvent } from "../../types/index.js";

const DDL_VERBS = new Set([
  "ALTER",
  "CREATE",
  "DO",
  "DROP",
  "IMPORT",
  "REINDEX",
  "REFRESH",
  "SECURITY",
  "TRUNCATE",
  "COMMENT",
]);

function identCacheKey(tok: PgToken): string {
  return tok.kind === "ident" ? tok.raw : tok.lower;
}

export function describeCacheKey(
  schemaName: string,
  tableName: string,
): string {
  // [INVARIANT]: JSON array encoding prevents cross-schema collisions on quoted identifiers containing '.'
  return `describe:${JSON.stringify([schemaName, tableName])}`;
}

function readTargetRelation(
  tokens: readonly PgToken[],
  startIdx: number,
  endIdx: number,
): { target: DdlTableTarget; nextIdx: number; qualified: boolean } | null {
  let idx = startIdx;
  while (
    idx < endIdx &&
    tokens[idx]?.kind === "word" &&
    (tokens[idx]?.upper === "IF" ||
      tokens[idx]?.upper === "NOT" ||
      tokens[idx]?.upper === "EXISTS" ||
      tokens[idx]?.upper === "ONLY")
  ) {
    idx++;
  }
  if (idx >= endIdx) return null;
  const first = tokens[idx];
  if (first?.kind !== "word" && first?.kind !== "ident") return null;
  if (
    idx + 4 < endIdx &&
    tokens[idx + 1]?.kind === "dot" &&
    (tokens[idx + 2]?.kind === "word" || tokens[idx + 2]?.kind === "ident") &&
    tokens[idx + 3]?.kind === "dot" &&
    (tokens[idx + 4]?.kind === "word" || tokens[idx + 4]?.kind === "ident")
  ) {
    const second = tokens[idx + 2];
    const third = tokens[idx + 4];
    if (second !== undefined && third !== undefined) {
      return {
        target: {
          schema: identCacheKey(second),
          table: identCacheKey(third),
        },
        nextIdx: idx + 5,
        qualified: true,
      };
    }
  }
  if (
    idx + 2 < endIdx &&
    tokens[idx + 1]?.kind === "dot" &&
    (tokens[idx + 2]?.kind === "word" || tokens[idx + 2]?.kind === "ident")
  ) {
    const second = tokens[idx + 2];
    if (second !== undefined) {
      return {
        target: {
          schema: identCacheKey(first),
          table: identCacheKey(second),
        },
        nextIdx: idx + 3,
        qualified: true,
      };
    }
  }
  return {
    target: { schema: "public", table: identCacheKey(first) },
    nextIdx: idx + 1,
    qualified: false,
  };
}

function hasMultiTargetOrSetSchema(
  tokens: readonly PgToken[],
  startIdx: number,
  endIdx: number,
  checkSetSchema: boolean,
  checkCascade = false,
): boolean {
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i];
    if (tok?.kind === "comma") return true;
    if (checkCascade && tok?.kind === "word" && tok.upper === "CASCADE") {
      return true;
    }
    if (
      checkSetSchema &&
      tok?.kind === "word" &&
      ((tok.upper === "SET" &&
        tokens[i + 1]?.kind === "word" &&
        tokens[i + 1]?.upper === "SCHEMA") ||
        (tok.upper === "RENAME" &&
          tokens[i + 1]?.kind === "word" &&
          tokens[i + 1]?.upper === "TO") ||
        tok.upper === "ATTACH" ||
        tok.upper === "DETACH" ||
        tok.upper === "INHERIT")
    ) {
      return true;
    }
  }
  return false;
}

function modifiesSearchPath(
  tokens: readonly PgToken[],
  startIdx: number,
  endIdx: number,
): boolean {
  const first = tokens[startIdx];
  if (first?.kind === "word" && first.upper === "SET") {
    let idx = startIdx + 1;
    if (
      idx < endIdx &&
      tokens[idx]?.kind === "word" &&
      (tokens[idx]?.upper === "LOCAL" || tokens[idx]?.upper === "SESSION")
    ) {
      idx++;
    }
    const target = tokens[idx];
    if (
      (target?.kind === "word" || target?.kind === "ident") &&
      (target.lower === "search_path" ||
        (target.kind === "word" && target.upper === "SCHEMA"))
    ) {
      return true;
    }
  }
  if (first?.kind === "word" && first.upper === "RESET") {
    const target = tokens[startIdx + 1];
    if (
      (target?.kind === "word" || target?.kind === "ident") &&
      (target.lower === "search_path" ||
        (target.kind === "word" && target.upper === "ALL"))
    ) {
      return true;
    }
  }
  if (first?.kind === "word" && first.upper === "DISCARD") {
    const target = tokens[startIdx + 1];
    if (target?.kind === "word" && target.upper === "ALL") {
      return true;
    }
  }
  for (let i = startIdx; i + 2 < endIdx; i++) {
    const fn = tokens[i];
    if (
      ((fn?.kind === "word" && fn.lower === "set_config") ||
        (fn?.kind === "ident" && fn.raw === "set_config")) &&
      tokens[i + 1]?.kind === "lparen"
    ) {
      const arg = tokens[i + 2];
      if (
        arg?.kind !== "string" ||
        arg.lower === "search_path" ||
        tokens[i + 3]?.kind !== "comma"
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns `true` when any statement in `sql` may mutate `search_path`
 * (`SET [LOCAL|SESSION] search_path|SCHEMA`, `RESET search_path|ALL`,
 * `DISCARD ALL`, or `set_config` targeting `search_path`/dynamic arg).
 * Tokenization errors fail closed to `true`.
 */
export function containsSearchPathChange(sql: string): boolean {
  let tokens: readonly PgToken[];
  try {
    tokens = tokenizePgSql(sql);
  } catch {
    return true;
  }
  let stmtStart = 0;
  for (let i = 0; i <= tokens.length; i++) {
    if (i < tokens.length && tokens[i]?.kind !== "semi") continue;
    if (stmtStart < i && modifiesSearchPath(tokens, stmtStart, i)) {
      return true;
    }
    stmtStart = i + 1;
  }
  return false;
}

function analyzeSingleStatement(
  tokens: readonly PgToken[],
  startIdx: number,
  endIdx: number,
): {
  isDdl: boolean;
  target?: DdlTableTarget;
  schemaWide?: boolean;
  unqualified?: boolean;
} {
  const first = tokens[startIdx];
  if (first?.kind !== "word" || !DDL_VERBS.has(first.upper)) {
    return { isDdl: false };
  }

  let idx = startIdx + 1;
  while (
    idx < endIdx &&
    tokens[idx]?.kind === "word" &&
    (tokens[idx]?.upper === "TEMP" ||
      tokens[idx]?.upper === "TEMPORARY" ||
      tokens[idx]?.upper === "UNLOGGED")
  ) {
    idx++;
  }

  const next = idx < endIdx ? tokens[idx] : undefined;
  if (
    (first.upper === "ALTER" ||
      first.upper === "CREATE" ||
      first.upper === "DROP") &&
    next?.kind === "word" &&
    next.upper === "TABLE"
  ) {
    const parsed = readTargetRelation(tokens, idx + 1, endIdx);
    if (parsed !== null) {
      const checkSetSchema = first.upper === "ALTER";
      const checkComma = first.upper === "DROP";
      if (
        (checkComma || checkSetSchema) &&
        hasMultiTargetOrSetSchema(
          tokens,
          parsed.nextIdx,
          endIdx,
          checkSetSchema,
          true,
        )
      ) {
        return { isDdl: true, schemaWide: true };
      }
      return {
        isDdl: true,
        target: parsed.target,
        unqualified: !parsed.qualified,
      };
    }
    return { isDdl: true, schemaWide: true };
  }

  if (first.upper === "TRUNCATE") {
    const targetStart =
      next?.kind === "word" && next.upper === "TABLE" ? idx + 1 : startIdx + 1;
    const parsed = readTargetRelation(tokens, targetStart, endIdx);
    if (parsed !== null) {
      if (hasMultiTargetOrSetSchema(tokens, parsed.nextIdx, endIdx, false, true)) {
        return { isDdl: true, schemaWide: true };
      }
      return {
        isDdl: true,
        target: parsed.target,
        unqualified: !parsed.qualified,
      };
    }
    return { isDdl: true, schemaWide: true };
  }

  return { isDdl: true, schemaWide: true };
}

const PG_TEMP_SCHEMA_RE = /^pg_temp_\d+$/;

function isPgTempSchemaPrefix(
  tokens: readonly PgToken[],
  idx: number,
  endIdx: number,
): boolean {
  if (idx + 1 >= endIdx || tokens[idx + 1]?.kind !== "dot") return false;
  const tok = tokens[idx];
  return (
    (tok?.kind === "word" || tok?.kind === "ident") &&
    (tok.lower === "pg_temp" || PG_TEMP_SCHEMA_RE.test(tok.lower))
  );
}

function createsTempObject(
  tokens: readonly PgToken[],
  startIdx: number,
  endIdx: number,
): boolean {
  const first = tokens[startIdx];
  const isCreate = first?.kind === "word" && first.upper === "CREATE";
  if (isCreate) {
    let idx = startIdx + 1;
    while (
      idx < endIdx &&
      tokens[idx]?.kind === "word" &&
      (tokens[idx]?.upper === "OR" ||
        tokens[idx]?.upper === "REPLACE" ||
        tokens[idx]?.upper === "GLOBAL" ||
        tokens[idx]?.upper === "LOCAL")
    ) {
      idx++;
    }
    const mod = tokens[idx];
    if (
      mod?.kind === "word" &&
      (mod.upper === "TEMP" || mod.upper === "TEMPORARY")
    ) {
      return true;
    }
  }
  for (let i = startIdx; i + 1 < endIdx; i++) {
    if (isCreate && isPgTempSchemaPrefix(tokens, i, endIdx)) {
      return true;
    }
    const tok = tokens[i];
    if (tok?.kind === "word" && tok.upper === "INTO") {
      let intoTargetIdx = i + 1;
      if (
        tokens[intoTargetIdx]?.kind === "word" &&
        (tokens[intoTargetIdx]?.upper === "GLOBAL" ||
          tokens[intoTargetIdx]?.upper === "LOCAL")
      ) {
        intoTargetIdx++;
      }
      const intoMod = tokens[intoTargetIdx];
      if (
        intoMod?.kind === "word" &&
        (intoMod.upper === "TEMP" || intoMod.upper === "TEMPORARY")
      ) {
        return true;
      }
      if (tokens[intoTargetIdx]?.kind === "word" && tokens[intoTargetIdx]?.upper === "UNLOGGED") {
        intoTargetIdx++;
      }
      if (tokens[intoTargetIdx]?.kind === "word" && tokens[intoTargetIdx]?.upper === "TABLE") {
        intoTargetIdx++;
      }
      if (isPgTempSchemaPrefix(tokens, intoTargetIdx, endIdx)) {
        return true;
      }
    }
  }
  return false;
}

function analyzeTokens(tokens: readonly PgToken[]): {
  ddlChange: SchemaChangeEvent | null;
  searchPathChanged: boolean;
  tempObjectCreated: boolean;
} {
  if (tokens.length === 0) {
    return { ddlChange: null, searchPathChanged: false, tempObjectCreated: false };
  }

  let hasDdl = false;
  let schemaWide = false;
  let searchPathChanged = false;
  let tempObjectCreated = false;
  let hasUnqualifiedTarget = false;
  const targetsByKey = new Map<string, DdlTableTarget>();

  let stmtStart = 0;
  for (let i = 0; i <= tokens.length; i++) {
    if (i < tokens.length && tokens[i]?.kind !== "semi") {
      continue;
    }
    if (stmtStart >= i) {
      stmtStart = i + 1;
      continue;
    }
    if (modifiesSearchPath(tokens, stmtStart, i)) {
      searchPathChanged = true;
    }
    if (createsTempObject(tokens, stmtStart, i)) {
      tempObjectCreated = true;
    }
    const result = analyzeSingleStatement(tokens, stmtStart, i);
    stmtStart = i + 1;
    if (!result.isDdl) {
      continue;
    }
    hasDdl = true;
    if (result.schemaWide) {
      schemaWide = true;
    } else if (result.target !== undefined) {
      if (result.unqualified === true) {
        hasUnqualifiedTarget = true;
      }
      targetsByKey.set(
        describeCacheKey(result.target.schema, result.target.table),
        result.target,
      );
    }
  }

  if (!hasDdl) {
    return { ddlChange: null, searchPathChanged, tempObjectCreated };
  }
  // [INVARIANT]: Unqualified DDL targets resolve via search_path, so escalate to "all" if search_path changed in the same batch.
  if (
    schemaWide ||
    (searchPathChanged && hasUnqualifiedTarget) ||
    targetsByKey.size === 0
  ) {
    return { ddlChange: { targets: "all" }, searchPathChanged, tempObjectCreated };
  }
  return {
    ddlChange: { targets: Array.from(targetsByKey.values()) },
    searchPathChanged,
    tempObjectCreated,
  };
}

export function analyzeDdlTokens(
  tokens: readonly PgToken[],
): SchemaChangeEvent | null {
  return analyzeTokens(tokens).ddlChange;
}

/**
 * Single-pass lexical DDL analysis across all semicolon-separated statements.
 * Returns `null` when no DDL statement is present, `{ targets: "all" }` when
 * schema-wide DDL (indexes, views, schemas, unparseable targets) is present,
 * or `{ targets }` with deduplicated table targets.
 * Any lexer/tokenization error thrown by `tokenizePgSql(sql)` also fails closed
 * to `{ targets: "all" }` (even if the SQL is not DDL).
 */
export function analyzeDdlStatement(sql: string): SchemaChangeEvent | null {
  try {
    return analyzeTokens(tokenizePgSql(sql)).ddlChange;
  } catch {
    return { targets: "all" };
  }
}

/**
 * Single-pass lexical analysis for transactional statements returning
 * `searchPathChanged`, `tempObjectCreated`, `ddlChange`, and optional `tokens`
 * from one `tokenizePgSql` scan and one statement loop.
 * Lexer errors fail closed to
 * `{ ddlChange: { targets: "all" }, searchPathChanged: true, tempObjectCreated: true }`.
 */
export function analyzeTransactionSql(sql: string): {
  ddlChange: SchemaChangeEvent | null;
  searchPathChanged: boolean;
  tempObjectCreated: boolean;
  tokens?: readonly PgToken[];
} {
  try {
    const tokens = tokenizePgSql(sql);
    return { ...analyzeTokens(tokens), tokens };
  } catch {
    return {
      ddlChange: { targets: "all" },
      searchPathChanged: true,
      tempObjectCreated: true,
    };
  }
}

export function isDdlStatement(sql: string): boolean {
  return analyzeDdlStatement(sql) !== null;
}
