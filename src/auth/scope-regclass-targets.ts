/**
 * postgres-mcp - Lexical `regclass` & Sequence Function Scope Target Extraction
 *
 * [INTENT]: Extracts relation/sequence targets from PostgreSQL sequence functions,
 * relation-metadata functions (`pg_get_viewdef`, `pg_table_size`, `to_regclass`,
 * `obj_description`, etc.), and all `regclass` coercion forms (`::regclass`,
 * `CAST(... AS regclass)`, `[pg_catalog.]regclass '...'`, and `[pg_catalog.]regclass(...)`)
 * so granular `schema:{name}` / `table:{schema}:{table}` OAuth tokens cannot leak cross-schema metadata.
 * [INVARIANT]: Fails closed (`ok: false`) on non-literal arguments, expression
 * concatenation, or unparseable/numeric OID `regclass` values.
 */

import type { PgToken } from "../utils/pg-sql-lexer.js";
import type { ScopedTarget } from "./scope-target-extraction.js";

export const SEQUENCE_TARGET_FUNCTIONS = new Set([
  "nextval",
  "currval",
  "setval",
  "pg_sequence_last_value",
  "pg_sequence_parameters",
]);

/** Relation-metadata functions whose first argument accepts a `regclass` or relation name. */
export const REGCLASS_TARGET_FUNCTIONS = new Set([
  "pg_get_viewdef",
  "pg_get_indexdef",
  "pg_table_size",
  "pg_relation_size",
  "pg_total_relation_size",
  "pg_indexes_size",
  "pg_relation_filepath",
  "to_regclass",
  "obj_description",
  "col_description",
]);

/** Functions that accept either 1 arg (`fn('tbl')`) or additional args (`fn('tbl', ...)`). */
const MULTI_ARG_REGCLASS_FUNCTIONS = new Set([
  "setval",
  "pg_get_viewdef",
  "pg_get_indexdef",
  "pg_relation_size",
  "obj_description",
  "col_description",
]);

function readRegclassSegment(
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
    : {
        value: raw.slice(start, i).replace(/[A-Z]/g, (c) => c.toLowerCase()),
        next: i,
      };
}

export function parseRegclassTarget(raw: string): ScopedTarget | null {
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
  return second?.next === s.length
    ? { schema: first.value, table: second.value }
    : null;
}

/**
 * Match a `regclass` or `pg_catalog.regclass` type name starting at `startIdx`.
 * Returns the index immediately after the type name, or `-1` if not matched.
 */
function matchRegclassTypeAt(
  tokens: readonly PgToken[],
  startIdx: number,
): number {
  const castTok = tokens[startIdx];
  if (
    (castTok?.kind === "word" || castTok?.kind === "ident") &&
    castTok.lower === "regclass"
  ) {
    return startIdx + 1;
  }
  if (
    (castTok?.kind === "word" || castTok?.kind === "ident") &&
    castTok.lower === "pg_catalog" &&
    tokens[startIdx + 1]?.kind === "dot" &&
    (tokens[startIdx + 2]?.kind === "word" ||
      tokens[startIdx + 2]?.kind === "ident") &&
    tokens[startIdx + 2]?.lower === "regclass"
  ) {
    return startIdx + 3;
  }
  return -1;
}

/**
 * Consume an optional `::regclass` or `::pg_catalog.regclass` cast starting at `startIdx`.
 * Returns the index immediately after the cast, `startIdx` if no cast is present,
 * or `-1` if a cast operator is present for an unexpected/disallowed type.
 */
function consumeRegclassCast(
  tokens: readonly PgToken[],
  startIdx: number,
): number {
  const first = tokens[startIdx];
  const second = tokens[startIdx + 1];
  if (
    first?.kind !== "op" ||
    first.raw !== ":" ||
    second?.kind !== "op" ||
    second.raw !== ":"
  ) {
    return startIdx;
  }
  return matchRegclassTypeAt(tokens, startIdx + 2);
}

function isRegclassCastAt(tokens: readonly PgToken[], castStart: number): boolean {
  return consumeRegclassCast(tokens, castStart) > castStart;
}

const COMPOUND_EXPR_OPS = new Set(["|", "+", "-", "*", "/", "%", "^", "<", ">"]);

function isStandaloneLiteralBeforeCast(
  tokens: readonly PgToken[],
  castStart: number,
): boolean {
  const prev = tokens[castStart - 1];
  if (prev?.kind !== "string" || prev.raw.trim() === "") return false;
  const before = tokens[castStart - 2];
  if (before?.kind === "op" && COMPOUND_EXPR_OPS.has(before.raw)) return false;
  return true;
}

function buildMatchingRparenMap(tokens: readonly PgToken[]): Int32Array {
  const match = new Int32Array(tokens.length).fill(-1);
  const stack: number[] = [];
  for (let j = 0; j < tokens.length; j++) {
    const t = tokens[j];
    if (t?.kind === "lparen") {
      stack.push(j);
    } else if (t?.kind === "rparen" && stack.length > 0) {
      const openIdx = stack.pop();
      if (openIdx !== undefined) match[openIdx] = j;
    }
  }
  return match;
}

function pushLiteralRegclassTarget(
  raw: string,
  targets: ScopedTarget[],
): boolean {
  if (raw.trim() === "") return false;
  const target = parseRegclassTarget(raw);
  if (target === null) return false;
  targets.push(target);
  return true;
}

function tryConsumeCastRegclass(
  tokens: readonly PgToken[],
  castIdx: number,
  targets: ScopedTarget[],
  rparenMap: Int32Array,
): { matched: boolean; ok: boolean; endIdx: number } {
  if (tokens[castIdx + 1]?.kind !== "lparen") {
    return { matched: false, ok: true, endIdx: castIdx };
  }
  const rparenIdx = rparenMap[castIdx + 1] ?? -1;
  if (rparenIdx === -1) return { matched: false, ok: true, endIdx: castIdx };
  const singleAs =
    tokens[rparenIdx - 2]?.kind === "word" &&
    tokens[rparenIdx - 2]?.lower === "as" &&
    matchRegclassTypeAt(tokens, rparenIdx - 1) === rparenIdx;
  const qualAs =
    tokens[rparenIdx - 4]?.kind === "word" &&
    tokens[rparenIdx - 4]?.lower === "as" &&
    matchRegclassTypeAt(tokens, rparenIdx - 3) === rparenIdx;
  if (!singleAs && !qualAs) return { matched: false, ok: true, endIdx: castIdx };
  const asIdx = singleAs ? rparenIdx - 2 : rparenIdx - 4;
  const innerArg = tokens[castIdx + 2];
  const ok =
    castIdx + 3 === asIdx &&
    innerArg?.kind === "string" &&
    pushLiteralRegclassTarget(innerArg.raw, targets);
  return { matched: true, ok, endIdx: rparenIdx };
}

function tryConsumeTypedRegclass(
  tokens: readonly PgToken[],
  typeStart: number,
  targets: ScopedTarget[],
): { matched: boolean; ok: boolean; endIdx: number } {
  const typeEnd = matchRegclassTypeAt(tokens, typeStart);
  if (typeEnd <= typeStart) return { matched: false, ok: true, endIdx: typeStart };
  const next = tokens[typeEnd];
  if (next?.kind === "string") {
    return {
      matched: true,
      ok: pushLiteralRegclassTarget(next.raw, targets),
      endIdx: typeEnd,
    };
  }
  if (next?.kind === "lparen") {
    const arg = tokens[typeEnd + 1];
    const ok =
      arg?.kind === "string" &&
      tokens[typeEnd + 2]?.kind === "rparen" &&
      pushLiteralRegclassTarget(arg.raw, targets);
    return { matched: true, ok, endIdx: typeEnd + 2 };
  }
  return { matched: false, ok: true, endIdx: typeStart };
}

/**
 * Extract targets from sequence functions, `regclass` relation-metadata functions,
 * and all `regclass` coercion forms (`::regclass`, `CAST(... AS regclass)`,
 * `[pg_catalog.]regclass '...'`, and `[pg_catalog.]regclass(...)`).
 */
export function extractSequenceFunctionTargets(
  tokens: readonly PgToken[],
  targets: ScopedTarget[],
): { ok: boolean; count: number } {
  let count = 0;
  let rparenMap: Int32Array | null = null;
  // [INVARIANT]: Scan sequence/regclass functions and all regclass coercions lexically
  // so E-strings, dollar-quoted literals, numeric OIDs, and parenthesized/CAST expressions
  // cannot bypass scope extraction; fail closed on any non-literal or unparseable argument.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const isWordOrIdent = tok?.kind === "word" || tok?.kind === "ident";
    const isSeqFn = isWordOrIdent && SEQUENCE_TARGET_FUNCTIONS.has(tok.lower);
    const isRegclassFn = isWordOrIdent && REGCLASS_TARGET_FUNCTIONS.has(tok.lower);

    if ((isSeqFn || isRegclassFn) && tokens[i + 1]?.kind === "lparen") {
      const arg = tokens[i + 2];
      if (arg?.kind !== "string" || arg.raw.trim() === "") {
        return { ok: false, count };
      }
      const nextIdx = consumeRegclassCast(tokens, i + 3);
      if (nextIdx === -1) return { ok: false, count };
      const terminator = tokens[nextIdx];
      const validTerminator =
        tok.lower === "setval"
          ? terminator?.kind === "comma"
          : MULTI_ARG_REGCLASS_FUNCTIONS.has(tok.lower)
            ? terminator?.kind === "rparen" || terminator?.kind === "comma"
            : terminator?.kind === "rparen";
      if (!validTerminator || !pushLiteralRegclassTarget(arg.raw, targets)) {
        return { ok: false, count };
      }
      count++;
      i = nextIdx - 1;
      continue;
    }

    if (isWordOrIdent && tok.lower === "cast") {
      rparenMap ??= buildMatchingRparenMap(tokens);
      const res = tryConsumeCastRegclass(tokens, i, targets, rparenMap);
      if (res.matched) {
        if (!res.ok) return { ok: false, count };
        count++;
        i = res.endIdx;
        continue;
      }
    }

    if (isRegclassCastAt(tokens, i)) {
      const castEnd = consumeRegclassCast(tokens, i);
      const prev = tokens[i - 1];
      if (
        !isStandaloneLiteralBeforeCast(tokens, i) ||
        prev?.kind !== "string" ||
        !pushLiteralRegclassTarget(prev.raw, targets)
      ) {
        return { ok: false, count };
      }
      count++;
      i = castEnd - 1;
      continue;
    }

    const typed = tryConsumeTypedRegclass(tokens, i, targets);
    if (typed.matched) {
      if (!typed.ok) return { ok: false, count };
      count++;
      i = typed.endIdx;
    }
  }
  return { ok: true, count };
}
