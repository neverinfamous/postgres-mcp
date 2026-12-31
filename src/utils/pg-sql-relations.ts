/**
 * postgres-mcp - Lexical SQL Relation Extractor
 *
 * [BOUNDARY]: Extracts `schema.table` / `table` references from PostgreSQL SQL
 * statements for execution-time OAuth `schema:*` / `table:*:*` scope enforcement,
 * tracking `WITH [RECURSIVE]` CTE names strictly within their lexical scope.
 */

import { ValidationError } from "../types/index.js";
import { tokenizePgSql, type PgToken } from "./pg-sql-lexer.js";
import {
  CLAUSE_SKIP_MODIFIERS,
  FROM_CLAUSE_END_KEYWORDS,
  FROM_SKIP_MODIFIERS,
  MAINTENANCE_OPTION_KEYWORDS,
  MULTI_RELATION_CLAUSE_KEYWORDS,
  MULTI_RELATION_TERMINATORS,
  NON_RELATION_ON_TARGETS,
  RELATION_PREDECESSORS,
  SUBQUERY_OPENERS,
} from "./pg-sql-relations-keywords.js";

export interface ExtractedSqlRelation {
  readonly schema?: string;
  readonly table: string;
}

function cteKey(tok: PgToken): string {
  return tok.kind === "ident" ? tok.raw : tok.lower;
}

type RangeMode = "dfs" | "fromList";

interface RelationRange {
  start: number;
  end: number;
  inheritedCtes: ReadonlySet<string>;
  depth: number;
  mode: RangeMode;
}

const MAX_RECURSION_DEPTH = 64;

function buildParenMatchMap(tokens: readonly PgToken[]): Int32Array {
  const match = new Int32Array(tokens.length);
  match.fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const kind = tokens[i]?.kind;
    if (kind === "lparen") {
      stack.push(i);
    } else if (kind === "rparen") {
      const openIdx = stack.pop();
      if (openIdx !== undefined) {
        match[openIdx] = i + 1;
      }
    }
  }
  return match;
}

function skipParenGroup(
  parenEnd: Int32Array,
  openIdx: number,
  fallbackEnd: number,
): number {
  const matched = parenEnd[openIdx];
  return matched !== undefined && matched >= 0 ? matched : fallbackEnd;
}

type PendingQueue = (RelationRange | undefined)[];
const MAX_PENDING_FRAMES = 4096;
const MAX_CTE_COPY_ENTRIES = 250_000;
let cteCopyCount = 0; // [INVARIANT]: sync per-call budget, reset on entry

function cloneCtesWithBudget(src: ReadonlySet<string>): Set<string> {
  cteCopyCount += src.size;
  if (cteCopyCount > MAX_CTE_COPY_ENTRIES) throw new ValidationError("SQL query exceeds maximum CTE snapshot budget");
  return new Set(src);
}

function dispatchSubRange(
  tokens: readonly PgToken[],
  parenEnd: Int32Array,
  start: number,
  end: number,
  inheritedCtes: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
  pendingQueue: PendingQueue,
  depth: number,
  mode: RangeMode = "dfs",
): void {
  if (depth < MAX_RECURSION_DEPTH) {
    if (mode === "fromList") {
      extractFromList(tokens, parenEnd, start, end, inheritedCtes, relations, pendingQueue, depth + 1);
    } else {
      processRangeDfs(tokens, parenEnd, start, end, inheritedCtes, relations, pendingQueue, depth + 1);
    }
  // [BOUNDARY]: Fail closed on deeply nested/fan-out SQL instead of truncating relation extraction.
  } else if (pendingQueue.length >= MAX_PENDING_FRAMES) {
    throw new ValidationError("SQL query exceeds maximum nested relation analysis frame limit");
  } else {
    pendingQueue.push({ start, end, inheritedCtes: cloneCtesWithBudget(inheritedCtes), depth: 0, mode });
  }
}

function parenGroupBounds(
  parenEnd: Int32Array,
  openIdx: number,
  tokensLen: number,
  end: number,
): { innerEnd: number; nextIdx: number } {
  const closeAfter = parenEnd[openIdx] ?? -1;
  if (closeAfter >= 0) {
    const nextIdx = Math.min(closeAfter, end);
    return { innerEnd: Math.max(openIdx + 1, nextIdx - 1), nextIdx };
  }
  const nextIdx = Math.min(tokensLen, end);
  return { innerEnd: nextIdx, nextIdx };
}

function parseWithClause(
  tokens: readonly PgToken[],
  parenEnd: Int32Array,
  withIdx: number,
  end: number,
  cteNames: Set<string>,
  relations: ExtractedSqlRelation[],
  pendingRanges: PendingQueue,
  depth: number,
): number {
  let pos = withIdx + 1;
  let lastCompletedCteEnd = pos;
  const isRecursive = tokens[pos]?.kind === "word" && tokens[pos]?.upper === "RECURSIVE";
  if (isRecursive) pos++;
  while (pos < end) {
    const nameTok = tokens[pos];
    if (nameTok?.kind !== "word" && nameTok?.kind !== "ident") break;
    pos++;
    if (tokens[pos]?.kind === "lparen") pos = Math.min(skipParenGroup(parenEnd, pos, tokens.length), end);
    if (tokens[pos]?.kind !== "word" || tokens[pos]?.upper !== "AS") break;
    pos++;
    if (tokens[pos]?.kind === "word" && tokens[pos]?.upper === "NOT") pos++;
    if (tokens[pos]?.kind === "word" && tokens[pos]?.upper === "MATERIALIZED") pos++;
    if (tokens[pos]?.kind !== "lparen") break;
    const bodyBounds = parenGroupBounds(parenEnd, pos, tokens.length, end);
    // [INVARIANT]: WITH RECURSIVE scopes the CTE name before scanning its own body, while non-recursive WITH adds it after so self-named real tables stay extracted for OAuth scope checks.
    if (isRecursive) {
      cteNames.add(cteKey(nameTok));
      dispatchSubRange(tokens, parenEnd, pos + 1, bodyBounds.innerEnd, cteNames, relations, pendingRanges, depth);
    } else {
      dispatchSubRange(tokens, parenEnd, pos + 1, bodyBounds.innerEnd, cteNames, relations, pendingRanges, depth);
      cteNames.add(cteKey(nameTok));
    }
    pos = bodyBounds.nextIdx;
    lastCompletedCteEnd = pos;
    if (tokens[pos]?.kind === "comma") { pos++; continue; }
    break;
  }
  return lastCompletedCteEnd;
}

function readSingleRelation(
  tokens: readonly PgToken[],
  parenEnd: Int32Array,
  idx: number,
  end: number,
  cteNames: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
  allowFunctionCall: boolean,
  pendingRanges: PendingQueue,
  depth: number,
  suppressCtes = true,
): number {
  const first = tokens[idx];
  if (first === undefined || (first.kind !== "word" && first.kind !== "ident")) {
    return idx + 1;
  }
  if (allowFunctionCall && tokens[idx + 1]?.kind === "lparen") {
    const fnBounds = parenGroupBounds(parenEnd, idx + 1, tokens.length, end);
    dispatchSubRange(tokens, parenEnd, idx + 2, fnBounds.innerEnd, cteNames, relations, pendingRanges, depth);
    return fnBounds.nextIdx;
  }
  if (
    idx + 2 < end &&
    tokens[idx + 1]?.kind === "dot" &&
    (tokens[idx + 2]?.kind === "word" || tokens[idx + 2]?.kind === "ident")
  ) {
    const second = tokens[idx + 2];
    if (
      idx + 4 < end &&
      tokens[idx + 3]?.kind === "dot" &&
      (tokens[idx + 4]?.kind === "word" || tokens[idx + 4]?.kind === "ident")
    ) {
      const third = tokens[idx + 4];
      if (allowFunctionCall && tokens[idx + 5]?.kind === "lparen") {
        const fnBounds = parenGroupBounds(parenEnd, idx + 5, tokens.length, end);
        dispatchSubRange(tokens, parenEnd, idx + 6, fnBounds.innerEnd, cteNames, relations, pendingRanges, depth);
        return fnBounds.nextIdx;
      }
      if (second !== undefined && third !== undefined) {
        relations.push({ schema: cteKey(second), table: cteKey(third) });
      }
      return idx + 5;
    }
    if (allowFunctionCall && tokens[idx + 3]?.kind === "lparen") {
      const fnBounds = parenGroupBounds(parenEnd, idx + 3, tokens.length, end);
      dispatchSubRange(tokens, parenEnd, idx + 4, fnBounds.innerEnd, cteNames, relations, pendingRanges, depth);
      return fnBounds.nextIdx;
    }
    if (second !== undefined) relations.push({ schema: cteKey(first), table: cteKey(second) });
    return idx + 3;
  }
  if (!suppressCtes || !cteNames.has(cteKey(first))) relations.push({ table: cteKey(first) });
  return idx + 1;
}

function shouldDispatchUsingParen(
  tokens: readonly PgToken[],
  innerStart: number,
  innerEnd: number,
  seenJoin: boolean,
): boolean {
  if (!seenJoin) return true;
  for (let j = innerStart; j < innerEnd; j++) {
    const inner = tokens[j];
    if (inner === undefined) continue;
    if (inner.kind === "lparen" || inner.kind === "dot") return true;
    if (inner.kind === "word" && (SUBQUERY_OPENERS.has(inner.upper) || inner.upper === "JOIN")) {
      return true;
    }
  }
  return false;
}

function handleFromUsing(
  tokens: readonly PgToken[],
  parenEnd: Int32Array,
  idx: number,
  end: number,
  seenJoin: boolean,
  cteNames: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
  pendingRanges: PendingQueue,
  depth: number,
): { nextIdx: number; expectRelation: boolean; seenJoin: boolean } {
  if (tokens[idx + 1]?.kind === "lparen") {
    const grp = parenGroupBounds(parenEnd, idx + 1, tokens.length, end);
    const innerFirst = tokens[idx + 2];
    const isSubquery = innerFirst?.kind === "word" && SUBQUERY_OPENERS.has(innerFirst.upper);
    if (shouldDispatchUsingParen(tokens, idx + 2, grp.innerEnd, seenJoin)) {
      dispatchSubRange(tokens, parenEnd, idx + 2, grp.innerEnd, cteNames, relations, pendingRanges, depth, isSubquery ? "dfs" : "fromList");
    }
    return { nextIdx: grp.nextIdx, expectRelation: false, seenJoin };
  }
  return { nextIdx: idx + 1, expectRelation: true, seenJoin: false };
}

function extractFromList(
  tokens: readonly PgToken[],
  parenEnd: Int32Array,
  startIdx: number,
  end: number,
  cteNames: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
  pendingRanges: PendingQueue,
  depth: number,
  isDeleteTarget = false,
): number {
  let idx = startIdx, expectRelation = true, seenJoin = false, deleteTarget = isDeleteTarget;
  let afterAs = false;
  let prevWasDot = false;
  while (idx < end) {
    const tok = tokens[idx];
    if (tok === undefined || tok.kind === "semi") break;
    if (afterAs) {
      afterAs = false;
      prevWasDot = false;
      expectRelation = false;
      idx++;
      continue;
    }
    if (!prevWasDot && tok.kind === "word" && FROM_CLAUSE_END_KEYWORDS.has(tok.upper)) break;
    if (!expectRelation && tok.kind === "word" && tok.upper === "AS") {
      afterAs = true;
      prevWasDot = false;
      idx++;
      continue;
    }
    if (tok.kind === "lparen") {
      const grp = parenGroupBounds(parenEnd, idx, tokens.length, end);
      const innerFirst = tokens[idx + 1];
      const isSubquery =
        innerFirst?.kind === "word" && SUBQUERY_OPENERS.has(innerFirst.upper);
      if (expectRelation && !isSubquery) {
        dispatchSubRange(tokens, parenEnd, idx + 1, grp.innerEnd, cteNames, relations, pendingRanges, depth, "fromList");
      } else {
        dispatchSubRange(tokens, parenEnd, idx + 1, grp.innerEnd, cteNames, relations, pendingRanges, depth);
      }
      idx = grp.nextIdx;
      expectRelation = false;
      prevWasDot = false;
      continue;
    }
    if (tok.kind === "word" && tok.upper === "USING") {
      const nextState = handleFromUsing(tokens, parenEnd, idx, end, seenJoin, cteNames, relations, pendingRanges, depth);
      idx = nextState.nextIdx;
      expectRelation = nextState.expectRelation;
      seenJoin = nextState.seenJoin;
      prevWasDot = false;
      continue;
    }
    if (tok.kind === "comma" || (tok.kind === "word" && tok.upper === "JOIN")) {
      expectRelation = true;
      seenJoin = tok.kind === "word" && tok.upper === "JOIN";
      prevWasDot = false;
      idx++;
      continue;
    }
    if (!expectRelation) {
      prevWasDot = tok.kind === "dot";
      idx++;
      continue;
    }
    if (tok.kind === "word" && FROM_SKIP_MODIFIERS.has(tok.upper)) {
      prevWasDot = false;
      idx++;
      continue;
    }
    // [INVARIANT]: The first DELETE FROM target cannot be shadowed by a CTE or treated as a function call.
    idx = readSingleRelation(tokens, parenEnd, idx, end, cteNames, relations, !deleteTarget, pendingRanges, depth, !deleteTarget);
    deleteTarget = false;
    expectRelation = false;
    prevWasDot = false;
  }
  return idx - 1;
}

function extractClauseRelations(
  tokens: readonly PgToken[],
  parenEnd: Int32Array,
  clauseIdx: number,
  end: number,
  cteNames: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
  pendingRanges: PendingQueue,
  depth: number,
  allowCommaList: boolean,
  allowOptionsParen = false,
): number {
  let idx = clauseIdx + 1;
  let lastValidEnd = clauseIdx;
  if (allowOptionsParen) {
    while (
      idx < end &&
      tokens[idx]?.kind === "word" &&
      CLAUSE_SKIP_MODIFIERS.has(tokens[idx]?.upper ?? "")
    ) {
      idx++;
    }
    if (tokens[idx]?.kind === "lparen") {
      idx = Math.min(skipParenGroup(parenEnd, idx, tokens.length), end);
    }
  }
  while (idx < end) {
    while (
      idx < end &&
      tokens[idx]?.kind === "word" &&
      CLAUSE_SKIP_MODIFIERS.has(tokens[idx]?.upper ?? "")
    ) {
      idx++;
    }
    const first = tokens[idx];
    if (
      first === undefined ||
      (first.kind !== "word" && first.kind !== "ident") ||
      (first.kind === "word" &&
        (RELATION_PREDECESSORS.has(first.upper) ||
          MULTI_RELATION_TERMINATORS.has(first.upper)))
    ) {
      if (idx > clauseIdx + 1) lastValidEnd = Math.max(lastValidEnd, idx - 1);
      break;
    }
    // [INVARIANT]: CTEs are read-only in PostgreSQL and cannot shadow write/DDL/maintenance targets.
    const nextIdx = readSingleRelation(tokens, parenEnd, idx, end, cteNames, relations, false, pendingRanges, depth, false);
    lastValidEnd = nextIdx - 1;
    if (!allowCommaList) break;
    idx = nextIdx;
    if (tokens[idx]?.kind === "op" && tokens[idx]?.raw === "*") { idx++; lastValidEnd = idx - 1; }
    if (allowOptionsParen && tokens[idx]?.kind === "lparen") { idx = Math.min(skipParenGroup(parenEnd, idx, tokens.length), end); lastValidEnd = idx - 1; }
    if (tokens[idx]?.kind !== "comma") break;
    idx++;
  }
  return lastValidEnd;
}

function processRangeDfs(
  tokens: readonly PgToken[],
  parenEnd: Int32Array,
  start: number,
  end: number,
  inheritedCtes: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
  pendingRanges: PendingQueue,
  depth: number,
): void {
  let mutableCtes: Set<string> | null = null;
  let explainState: "none" | "after_explain" | "after_options" = "none";
  for (let i = start; i < end; i++) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.kind === "semi") { mutableCtes = null; explainState = "none"; continue; }
    const activeCtes: ReadonlySet<string> = mutableCtes ?? inheritedCtes;
    if (tok.kind === "lparen") {
      const grp = parenGroupBounds(parenEnd, i, tokens.length, end);
      if (explainState === "after_explain") { explainState = "after_options"; }
      else { explainState = "none"; dispatchSubRange(tokens, parenEnd, i + 1, grp.innerEnd, activeCtes, relations, pendingRanges, depth); }
      i = grp.nextIdx - 1;
      continue;
    }
    if (tok.kind === "word" && tok.upper === "WITH") {
      explainState = "none";
      mutableCtes ??= cloneCtesWithBudget(inheritedCtes);
      const afterWith = parseWithClause(tokens, parenEnd, i, end, mutableCtes, relations, pendingRanges, depth);
      if (afterWith > i + 1) i = afterWith - 1;
      continue;
    }
    if (tok.kind === "word" && tok.upper === "ON") {
      explainState = "none";
      const next = tokens[i + 1];
      if (next !== undefined && !(next.kind === "word" && NON_RELATION_ON_TARGETS.has(next.upper))) {
        const advancedTo = extractClauseRelations(tokens, parenEnd, i, end, activeCtes, relations, pendingRanges, depth, true, false);
        if (advancedTo > i) i = advancedTo;
      }
      continue;
    }
    if (tok.kind === "word" && (tok.upper === "PARTITION" || tok.upper === "ATTACH" || tok.upper === "DETACH")) {
      explainState = "none";
      const next = tokens[i + 1];
      if (next?.kind === "word" && ((tok.upper === "PARTITION" && next.upper === "OF") || (tok.upper !== "PARTITION" && next.upper === "PARTITION"))) {
        const advancedTo = extractClauseRelations(tokens, parenEnd, i + 1, end, activeCtes, relations, pendingRanges, depth, false, false);
        if (advancedTo > i) i = advancedTo;
      }
      continue;
    }
    if (tok.kind !== "word" || !RELATION_PREDECESSORS.has(tok.upper)) {
      if (tok.kind === "word") explainState = tok.upper === "EXPLAIN" ? "after_explain" : "none";
      continue;
    }
    if (explainState !== "none" && (tok.upper === "ANALYZE" || tok.upper === "ANALYSE")) { explainState = "none"; continue; }
    if (tok.upper === "LIKE" && tokens[i - 1]?.kind !== "lparen" && tokens[i - 1]?.kind !== "comma") { explainState = "none"; continue; }
    explainState = "none";
    const advancedTo =
      tok.upper === "FROM" || tok.upper === "USING"
        ? extractFromList(tokens, parenEnd, i + 1, end, activeCtes, relations, pendingRanges, depth, tok.upper === "FROM" && tokens[i - 1]?.kind === "word" && tokens[i - 1]?.upper === "DELETE")
        : extractClauseRelations(tokens, parenEnd, i, end, activeCtes, relations, pendingRanges, depth, MULTI_RELATION_CLAUSE_KEYWORDS.has(tok.upper), MAINTENANCE_OPTION_KEYWORDS.has(tok.upper));
    if (advancedTo > i) i = advancedTo;
  }
}

function extractRelationsFromRange(
  tokens: readonly PgToken[],
  parenEnd: Int32Array,
  initialStart: number,
  initialEnd: number,
  initialCtes: ReadonlySet<string>,
  relations: ExtractedSqlRelation[],
): void {
  const workQueue: PendingQueue = [
    { start: initialStart, end: initialEnd, inheritedCtes: initialCtes, depth: 0, mode: "dfs" },
  ];
  let qIdx = 0;
  while (qIdx < workQueue.length) {
    const frame = workQueue[qIdx];
    workQueue[qIdx++] = undefined;
    if (frame === undefined) break;
    if (frame.mode === "fromList") {
      extractFromList(tokens, parenEnd, frame.start, frame.end, frame.inheritedCtes, relations, workQueue, frame.depth);
    } else {
      processRangeDfs(tokens, parenEnd, frame.start, frame.end, frame.inheritedCtes, relations, workQueue, frame.depth);
    }
  }
}

/**
 * Extract relation (`schema.table` or `table`) references from a SQL query for OAuth scope enforcement,
 * filtering out CTE names declared via `WITH name AS (...)` within their lexical scope.
 */
export function extractSqlRelations(sql: string, preTokens?: readonly PgToken[]): ExtractedSqlRelation[] {
  cteCopyCount = 0;
  const tokens = preTokens ?? tokenizePgSql(sql);
  const parenEnd = buildParenMatchMap(tokens);
  const relations: ExtractedSqlRelation[] = [];
  extractRelationsFromRange(tokens, parenEnd, 0, tokens.length, new Set(), relations);
  return relations;
}
