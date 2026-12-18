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

const FROM_CLAUSE_BOUNDARIES = new Set([
  "WHERE",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "NATURAL",
  "ON",
  "USING",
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
]);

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
  if (tokens[pos]?.kind === "word" && tokens[pos]?.upper === "RECURSIVE") {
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
    cteNames.add(nameTok.lower);
    extractRelationsFromRange(tokens, pos + 1, bodyEnd - 1, cteNames, relations);
    pos = bodyEnd;
    if (tokens[pos]?.kind === "comma") {
      pos++;
      continue;
    }
    break;
  }
  return pos;
}

function skipOptionalAlias(
  tokens: readonly PgToken[],
  idx: number,
  end: number,
): number {
  const aliasTok = tokens[idx];
  if (idx >= end || aliasTok === undefined) return idx;
  if (aliasTok.kind === "word" && aliasTok.upper === "AS") {
    const nameTok = tokens[idx + 1];
    if (
      idx + 1 < end &&
      (nameTok?.kind === "word" || nameTok?.kind === "ident")
    ) {
      return idx + 2;
    }
  } else if (
    aliasTok.kind === "ident" ||
    (aliasTok.kind === "word" && !FROM_CLAUSE_BOUNDARIES.has(aliasTok.upper))
  ) {
    return idx + 1;
  }
  return idx;
}

function extractRelationClause(
  tokens: readonly PgToken[],
  clauseIdx: number,
  end: number,
  cteNames: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
): number {
  const isListClause =
    tokens[clauseIdx]?.upper === "FROM" || tokens[clauseIdx]?.upper === "USING";
  let idx = clauseIdx + 1;
  let advancedTo = clauseIdx;

  while (idx < end) {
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
    if (first?.kind === "lparen") {
      const closeAfter = Math.min(skipParenGroup(tokens, idx), end);
      extractRelationsFromRange(tokens, idx + 1, closeAfter - 1, cteNames, relations);
      idx = closeAfter;
    } else {
      if (first?.kind !== "word" && first?.kind !== "ident") break;
      if (first.kind === "word" && RELATION_PREDECESSORS.has(first.upper)) break;
      if (
        idx + 2 < end &&
        tokens[idx + 1]?.kind === "dot" &&
        (tokens[idx + 2]?.kind === "word" || tokens[idx + 2]?.kind === "ident")
      ) {
        const tbl = tokens[idx + 2];
        if (tbl !== undefined) relations.push({ schema: first.raw, table: tbl.raw });
        idx += 3;
      } else {
        if (!cteNames.has(first.lower)) relations.push({ table: first.raw });
        idx += 1;
      }
    }
    advancedTo = idx - 1;
    if (!isListClause) break;
    idx = skipOptionalAlias(tokens, idx, end);
    advancedTo = idx - 1;
    if (idx >= end || tokens[idx]?.kind !== "comma") break;
    idx++;
  }
  return advancedTo;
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
    const advancedTo = extractRelationClause(tokens, i, end, cteNames, relations);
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
