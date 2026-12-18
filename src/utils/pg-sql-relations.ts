/**
 * postgres-mcp - Lexical SQL Relation Extractor
 *
 * [BOUNDARY]: Extracts `schema.table` / `table` references from PostgreSQL SQL
 * statements for execution-time OAuth `schema:*` / `table:*:*` scope enforcement,
 * tracking `WITH [RECURSIVE]` CTE names strictly within their lexical scope.
 */

import { tokenizePgSql, type PgToken } from "./pg-sql-lexer.js";

export interface ExtractedSqlRelation {
  readonly schema?: string;
  readonly table: string;
}

const RELATION_PREDECESSORS = new Set([
  "FROM",
  "USING",
  "JOIN",
  "INTO",
  "UPDATE",
  "TABLE",
  "TRUNCATE",
  "COPY",
]);

const FROM_CLAUSE_END_KEYWORDS = new Set([
  "WHERE",
  "GROUP",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "HAVING",
  "WINDOW",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "RETURNING",
  "SET",
  "FOR",
  "VALUES",
  "INTO",
  "SELECT",
]);

const SUBQUERY_OPENERS = new Set(["SELECT", "WITH", "VALUES", "TABLE"]);

function cteKey(tok: PgToken): string {
  return tok.kind === "ident" ? tok.raw : tok.lower;
}

const FROM_SKIP_MODIFIERS = new Set(["ONLY", "LATERAL", "ROWS", "FROM"]);

function skipParenGroup(tokens: readonly PgToken[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const kind = tokens[i]?.kind;
    if (kind === "lparen") depth++;
    else if (kind === "rparen") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return tokens.length;
}

function parseWithClause(
  tokens: readonly PgToken[],
  withIdx: number,
  end: number,
  cteNames: Set<string>,
  relations: ExtractedSqlRelation[],
): number {
  let pos = withIdx + 1;
  const isRecursive =
    tokens[pos]?.kind === "word" && tokens[pos]?.upper === "RECURSIVE";
  if (isRecursive) {
    pos++;
  }
  while (pos < end) {
    const nameTok = tokens[pos];
    if (nameTok?.kind !== "word" && nameTok?.kind !== "ident") break;
    pos++;
    if (tokens[pos]?.kind === "lparen") {
      pos = Math.min(skipParenGroup(tokens, pos), end);
    }
    if (tokens[pos]?.kind !== "word" || tokens[pos]?.upper !== "AS") break;
    pos++;
    if (tokens[pos]?.kind === "word" && tokens[pos]?.upper === "NOT") pos++;
    if (tokens[pos]?.kind === "word" && tokens[pos]?.upper === "MATERIALIZED") {
      pos++;
    }
    if (tokens[pos]?.kind !== "lparen") break;
    const bodyEnd = Math.min(skipParenGroup(tokens, pos), end);
    if (isRecursive) {
      cteNames.add(cteKey(nameTok));
      extractRelationsFromRange(tokens, pos + 1, bodyEnd - 1, cteNames, relations);
    } else {
      extractRelationsFromRange(tokens, pos + 1, bodyEnd - 1, cteNames, relations);
      cteNames.add(cteKey(nameTok));
    }
    pos = bodyEnd;
    if (tokens[pos]?.kind === "comma") {
      pos++;
      continue;
    }
    break;
  }
  return pos;
}

function readSingleRelation(
  tokens: readonly PgToken[],
  idx: number,
  end: number,
  cteNames: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
  allowFunctionCall: boolean,
): number {
  const first = tokens[idx];
  if (first === undefined || (first.kind !== "word" && first.kind !== "ident")) {
    return idx + 1;
  }
  if (allowFunctionCall && tokens[idx + 1]?.kind === "lparen") {
    const closeAfter = Math.min(skipParenGroup(tokens, idx + 1), end);
    extractRelationsFromRange(tokens, idx + 2, closeAfter - 1, cteNames, relations);
    return closeAfter;
  }
  if (
    idx + 2 < end &&
    tokens[idx + 1]?.kind === "dot" &&
    (tokens[idx + 2]?.kind === "word" || tokens[idx + 2]?.kind === "ident")
  ) {
    const tbl = tokens[idx + 2];
    if (allowFunctionCall && tokens[idx + 3]?.kind === "lparen") {
      const closeAfter = Math.min(skipParenGroup(tokens, idx + 3), end);
      extractRelationsFromRange(tokens, idx + 4, closeAfter - 1, cteNames, relations);
      return closeAfter;
    }
    if (tbl !== undefined) relations.push({ schema: first.raw, table: tbl.raw });
    return idx + 3;
  }
  if (!cteNames.has(cteKey(first))) relations.push({ table: first.raw });
  return idx + 1;
}

function extractFromList(
  tokens: readonly PgToken[],
  startIdx: number,
  end: number,
  cteNames: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
): number {
  let idx = startIdx;
  let expectRelation = true;
  while (idx < end) {
    const tok = tokens[idx];
    if (tok === undefined || tok.kind === "semi") break;
    if (tok.kind === "word" && FROM_CLAUSE_END_KEYWORDS.has(tok.upper)) break;
    if (tok.kind === "lparen") {
      const closeAfter = Math.min(skipParenGroup(tokens, idx), end);
      const innerFirst = tokens[idx + 1];
      const isSubquery =
        innerFirst?.kind === "word" && SUBQUERY_OPENERS.has(innerFirst.upper);
      if (expectRelation && !isSubquery) {
        extractFromList(tokens, idx + 1, closeAfter - 1, cteNames, relations);
      } else {
        extractRelationsFromRange(tokens, idx + 1, closeAfter - 1, cteNames, relations);
      }
      idx = closeAfter;
      expectRelation = false;
      continue;
    }
    if (tok.kind === "comma" || (tok.kind === "word" && (tok.upper === "JOIN" || tok.upper === "USING"))) {
      expectRelation = true;
      idx++;
      continue;
    }
    if (!expectRelation) {
      idx++;
      continue;
    }
    if (tok.kind === "word" && FROM_SKIP_MODIFIERS.has(tok.upper)) {
      idx++;
      continue;
    }
    idx = readSingleRelation(tokens, idx, end, cteNames, relations, true);
    expectRelation = false;
  }
  return idx - 1;
}

function extractSingleClauseRelation(
  tokens: readonly PgToken[],
  clauseIdx: number,
  end: number,
  cteNames: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
): number {
  let idx = clauseIdx + 1;
  while (
    idx < end &&
    tokens[idx]?.kind === "word" &&
    (tokens[idx]?.upper === "ONLY" ||
      tokens[idx]?.upper === "IF" ||
      tokens[idx]?.upper === "EXISTS" ||
      tokens[idx]?.upper === "NOT" ||
      tokens[idx]?.upper === "LATERAL")
  ) {
    idx++;
  }
  const first = tokens[idx];
  if (first === undefined || (first.kind !== "word" && first.kind !== "ident")) {
    return clauseIdx;
  }
  if (first.kind === "word" && RELATION_PREDECESSORS.has(first.upper)) {
    return clauseIdx;
  }
  return readSingleRelation(tokens, idx, end, cteNames, relations, false) - 1;
}

function extractRelationsFromRange(
  tokens: readonly PgToken[],
  start: number,
  end: number,
  inheritedCtes: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
): void {
  let cteNames = new Set(inheritedCtes);
  for (let i = start; i < end; i++) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.kind === "semi") {
      cteNames = new Set(inheritedCtes);
      continue;
    }
    if (tok.kind === "lparen") {
      const closeAfter = Math.min(skipParenGroup(tokens, i), end);
      extractRelationsFromRange(tokens, i + 1, closeAfter - 1, cteNames, relations);
      i = closeAfter - 1;
      continue;
    }
    if (tok.kind === "word" && tok.upper === "WITH") {
      const afterWith = parseWithClause(tokens, i, end, cteNames, relations);
      if (afterWith > i + 1) i = afterWith - 1;
      continue;
    }
    if (tok.kind !== "word" || !RELATION_PREDECESSORS.has(tok.upper)) continue;
    const advancedTo =
      tok.upper === "FROM" || tok.upper === "USING"
        ? extractFromList(tokens, i + 1, end, cteNames, relations)
        : extractSingleClauseRelation(tokens, i, end, cteNames, relations);
    if (advancedTo > i) i = advancedTo;
  }
}

/**
 * Extract relation (`schema.table` or `table`) references from a SQL query for OAuth scope enforcement,
 * filtering out CTE names declared via `WITH name AS (...)` within their lexical scope.
 */
export function extractSqlRelations(sql: string): ExtractedSqlRelation[] {
  const tokens = tokenizePgSql(sql);
  const relations: ExtractedSqlRelation[] = [];
  extractRelationsFromRange(tokens, 0, tokens.length, new Set(), relations);
  return relations;
}
