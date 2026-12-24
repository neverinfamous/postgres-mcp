/**
 * postgres-mcp - Lexical `regclass` & Sequence Function Scope Target Extraction
 *
 * [INTENT]: Extracts relation/sequence targets from PostgreSQL sequence functions,
 * relation-metadata functions (`pg_get_viewdef`, `pg_table_size`, `to_regclass`,
 * `obj_description`, etc.), and standalone `'...'::regclass` casts so granular
 * `schema:{name}` / `table:{schema}:{table}` OAuth tokens cannot leak cross-schema metadata.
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
  const castTok = tokens[startIdx + 2];
  if (
    (castTok?.kind === "word" || castTok?.kind === "ident") &&
    castTok.lower === "regclass"
  ) {
    return startIdx + 3;
  }
  if (
    (castTok?.kind === "word" || castTok?.kind === "ident") &&
    castTok.lower === "pg_catalog" &&
    tokens[startIdx + 3]?.kind === "dot" &&
    (tokens[startIdx + 4]?.kind === "word" ||
      tokens[startIdx + 4]?.kind === "ident") &&
    tokens[startIdx + 4]?.lower === "regclass"
  ) {
    return startIdx + 5;
  }
  return -1;
}

function isRegclassCastAt(tokens: readonly PgToken[], castStart: number): boolean {
  return consumeRegclassCast(tokens, castStart) > castStart;
}

/**
 * Extract targets from sequence functions, `regclass` relation-metadata functions,
 * and standalone `'...'::regclass` / `'...'::pg_catalog.regclass` casts.
 */
export function extractSequenceFunctionTargets(
  tokens: readonly PgToken[],
  targets: ScopedTarget[],
): { ok: boolean; count: number } {
  let count = 0;
  // [INVARIANT]: Scan sequence/regclass functions and `::regclass` casts lexically
  // so E-strings, dollar-quoted literals, and quoted identifiers cannot bypass scope
  // extraction; fail closed on any non-literal or unparseable argument.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const isSeqFn =
      (tok?.kind === "word" || tok?.kind === "ident") &&
      SEQUENCE_TARGET_FUNCTIONS.has(tok.lower);
    const isRegclassFn =
      (tok?.kind === "word" || tok?.kind === "ident") &&
      REGCLASS_TARGET_FUNCTIONS.has(tok.lower);

    if ((isSeqFn || isRegclassFn) && tokens[i + 1]?.kind === "lparen") {
      const arg = tokens[i + 2];
      if (arg?.kind !== "string" || arg.raw.trim() === "") {
        return { ok: false, count };
      }
      const nextIdx = consumeRegclassCast(tokens, i + 3);
      if (nextIdx === -1) {
        return { ok: false, count };
      }
      const terminator = tokens[nextIdx];
      const validTerminator =
        tok.lower === "setval"
          ? terminator?.kind === "comma"
          : MULTI_ARG_REGCLASS_FUNCTIONS.has(tok.lower)
            ? terminator?.kind === "rparen" || terminator?.kind === "comma"
            : terminator?.kind === "rparen";
      if (!validTerminator) {
        return { ok: false, count };
      }
      const target = parseRegclassTarget(arg.raw);
      if (target === null) {
        return { ok: false, count };
      }
      targets.push(target);
      count++;
      // Advance past the cast tokens so the standalone cast check below does not double-count.
      i = nextIdx - 1;
      continue;
    }

    if (tok?.kind === "string" && isRegclassCastAt(tokens, i + 1)) {
      if (tok.raw.trim() === "") {
        return { ok: false, count };
      }
      const target = parseRegclassTarget(tok.raw);
      if (target === null) {
        return { ok: false, count };
      }
      targets.push(target);
      count++;
      i = consumeRegclassCast(tokens, i + 1) - 1;
    }
  }
  return { ok: true, count };
}
