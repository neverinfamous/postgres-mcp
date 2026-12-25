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
import {
  REGTYPE_TARGET_FUNCTIONS,
  buildMatchingRparenMap,
  consumeTrailingTypeArrayTokens,
  extractQualifiedInputProbeTypeTarget,
  isMetadataProbeTypeLiteral,
  isStandaloneLiteralBeforeCast,
  pushMetadataProbeTarget,
  splitTopLevelArgs,
  stripTrailingTypeArrayBefore,
  tryConsumeQualifiedCompositeCast,
  tryConsumeRegtypeCoercion,
  tryConsumeRegtypeFunction,
} from "./scope-regtype-targets.js";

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
  "pg_relation_filenode",
  "pg_partition_tree",
  "pg_partition_ancestors",
  "pg_partition_root",
  "pg_get_serial_sequence",
  "pg_relation_is_updatable",
  "pg_column_is_updatable",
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
  "pg_get_serial_sequence",
  "pg_relation_is_updatable",
  "pg_column_is_updatable",
  "obj_description",
  "col_description",
]);

const PRIVILEGE_TARGET_FUNCTIONS = new Set([
  "has_table_privilege",
  "has_column_privilege",
  "has_sequence_privilege",
]);

const INPUT_TYPE_PROBE_FUNCTIONS = new Set([
  "pg_input_is_valid",
  "pg_input_error_info",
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

function parseRegclassParts(raw: string, requireDot: boolean): ScopedTarget | null {
  const s = raw.trim();
  const first = readRegclassSegment(s, 0);
  if (first === null) return null;
  let pos = first.next;
  while (pos < s.length && /\s/.test(s[pos] ?? "")) pos++;
  if (pos === s.length) return requireDot ? null : { schema: "public", table: first.value };
  if (s[pos] !== ".") return null;
  pos++;
  while (pos < s.length && /\s/.test(s[pos] ?? "")) pos++;
  const second = readRegclassSegment(s, pos);
  return second?.next === s.length
    ? { schema: first.value, table: second.value }
    : null;
}

export function parseRegclassTarget(raw: string): ScopedTarget | null {
  return parseRegclassParts(raw, false);
}

export function parseExplicitlyQualifiedRegclassTarget(raw: string): ScopedTarget | null {
  return parseRegclassParts(raw, true);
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
  const { typeEnd, isArray } = stripTrailingTypeArrayBefore(tokens, rparenIdx, castIdx + 4);
  const singleAs =
    tokens[typeEnd - 2]?.kind === "word" &&
    tokens[typeEnd - 2]?.lower === "as" &&
    matchRegclassTypeAt(tokens, typeEnd - 1) === typeEnd;
  const qualAs =
    tokens[typeEnd - 4]?.kind === "word" &&
    tokens[typeEnd - 4]?.lower === "as" &&
    matchRegclassTypeAt(tokens, typeEnd - 3) === typeEnd;
  if (!singleAs && !qualAs) return { matched: false, ok: true, endIdx: castIdx };
  if (isArray) return { matched: true, ok: false, endIdx: rparenIdx };
  const asIdx = singleAs ? typeEnd - 2 : typeEnd - 4;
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
  const arr = consumeTrailingTypeArrayTokens(tokens, typeEnd, tokens.length);
  const next = tokens[arr.endIdx];
  if (next?.kind === "string") {
    if (arr.isArray) return { matched: true, ok: false, endIdx: arr.endIdx };
    return {
      matched: true,
      ok:
        tokens[arr.endIdx + 1]?.kind !== "string" &&
        pushLiteralRegclassTarget(next.raw, targets),
      endIdx: arr.endIdx,
    };
  }
  if (next?.kind === "lparen") {
    if (arr.isArray) return { matched: true, ok: false, endIdx: arr.endIdx };
    const arg = tokens[arr.endIdx + 1];
    const ok =
      arg?.kind === "string" &&
      tokens[arr.endIdx + 2]?.kind === "rparen" &&
      pushLiteralRegclassTarget(arg.raw, targets);
    return { matched: true, ok, endIdx: arr.endIdx + 2 };
  }
  return { matched: false, ok: true, endIdx: typeStart };
}

function pushSingleStringArgTarget(
  argTokens: readonly PgToken[],
  targets: ScopedTarget[],
): boolean {
  const first = argTokens[0];
  if (first?.kind !== "string" || first.raw.trim() === "") return false;
  const after = consumeRegclassCast(argTokens, 1);
  if (after !== argTokens.length) return false;
  return pushLiteralRegclassTarget(first.raw, targets);
}

function scanSiblingArgs(
  args: readonly (readonly PgToken[])[],
  skipIndex: number,
  targets: ScopedTarget[],
): { ok: boolean; counted: number } {
  let counted = 0;
  for (let idx = 0; idx < args.length; idx++) {
    if (idx === skipIndex) continue;
    const slice = args[idx];
    if (slice === undefined || slice.length === 0) continue;
    const nested = extractSequenceFunctionTargets(slice, targets);
    if (!nested.ok) return { ok: false, counted };
    counted += nested.count;
  }
  return { ok: true, counted };
}

function tryConsumeSpecialTargetFunction(
  tokens: readonly PgToken[],
  fnIdx: number,
  fnLower: string,
  targets: ScopedTarget[],
  rparenMap: Int32Array,
): { matched: boolean; ok: boolean; endIdx: number; counted: number } {
  const isPriv = PRIVILEGE_TARGET_FUNCTIONS.has(fnLower);
  const isProbe = INPUT_TYPE_PROBE_FUNCTIONS.has(fnLower);
  if (!isPriv && !isProbe) {
    return { matched: false, ok: true, endIdx: fnIdx, counted: 0 };
  }
  const lparenIdx = fnIdx + 1;
  const rparenIdx = rparenMap[lparenIdx] ?? -1;
  if (rparenIdx === -1) {
    return { matched: true, ok: false, endIdx: lparenIdx, counted: 0 };
  }
  const args = splitTopLevelArgs(tokens, lparenIdx, rparenIdx);
  if (isPriv) {
    const relIdx =
      fnLower === "has_column_privilege"
        ? args.length === 3
          ? 0
          : args.length === 4
            ? 1
            : -1
        : args.length === 2
          ? 0
          : args.length === 3
            ? 1
            : -1;
    const relArg = relIdx >= 0 ? args[relIdx] : undefined;
    if (relArg === undefined || !pushSingleStringArgTarget(relArg, targets)) {
      return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
    }
    const siblings = scanSiblingArgs(args, relIdx, targets);
    return {
      matched: true,
      ok: siblings.ok,
      endIdx: rparenIdx,
      counted: 1 + siblings.counted,
    };
  }
  if (args.length !== 2) {
    return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
  }
  const typeArg = args[1];
  const valArg = args[0];
  if (typeArg?.length !== 1 || typeArg[0]?.kind !== "string") {
    return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
  }
  const probeKind = isMetadataProbeTypeLiteral(typeArg[0].raw);
  if (probeKind === "regfail") {
    return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
  }
  if (probeKind === null) {
    const qualType = extractQualifiedInputProbeTypeTarget(typeArg[0].raw, targets);
    if (!qualType.ok) {
      return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
    }
    const siblings = scanSiblingArgs(args, 1, targets);
    return {
      matched: true,
      ok: siblings.ok,
      endIdx: rparenIdx,
      counted: qualType.added + siblings.counted,
    };
  }
  const first = valArg?.[0];
  const after = valArg !== undefined ? consumeRegclassCast(valArg, 1) : -1;
  const ok =
    first?.kind === "string" &&
    after === valArg?.length &&
    pushMetadataProbeTarget(first.raw, probeKind, targets);
  return { matched: true, ok, endIdx: rparenIdx, counted: ok ? 1 : 0 };
}

function tryConsumeRegclassFunction(
  tokens: readonly PgToken[],
  fnIdx: number,
  fnLower: string,
  targets: ScopedTarget[],
): { ok: boolean; endIdx: number } {
  const arg = tokens[fnIdx + 2];
  if (arg?.kind !== "string" || arg.raw.trim() === "") {
    return { ok: false, endIdx: fnIdx };
  }
  const nextIdx = consumeRegclassCast(tokens, fnIdx + 3);
  if (nextIdx === -1) return { ok: false, endIdx: fnIdx };
  const terminator = tokens[nextIdx];
  const validTerminator =
    fnLower === "setval"
      ? terminator?.kind === "comma"
      : MULTI_ARG_REGCLASS_FUNCTIONS.has(fnLower)
        ? terminator?.kind === "rparen" || terminator?.kind === "comma"
        : terminator?.kind === "rparen";
  if (!validTerminator || !pushLiteralRegclassTarget(arg.raw, targets)) {
    return { ok: false, endIdx: fnIdx };
  }
  return { ok: true, endIdx: nextIdx - 1 };
}

/**
 * Extract targets from sequence functions, `regclass` relation-metadata functions,
 * privilege/input-type probe functions, and all `regclass` coercion forms (`::regclass`,
 * `CAST(... AS regclass)`, `[pg_catalog.]regclass '...'`, and `[pg_catalog.]regclass(...)`).
 */
export function extractSequenceFunctionTargets(
  tokens: readonly PgToken[],
  targets: ScopedTarget[],
  startIdx = 0,
  endIdx = tokens.length,
  existingRparenMap: Int32Array | null = null,
): { ok: boolean; count: number } {
  let count = 0;
  let rparenMap: Int32Array | null = existingRparenMap;
  const getRparenMap = (): Int32Array => (rparenMap ??= buildMatchingRparenMap(tokens));
  // [INVARIANT]: Scan sequence/regclass/privilege/input-probe functions and all regclass
  // coercions lexically so E-strings, dollar-quoted literals, adjacent string continuations,
  // numeric OIDs, and parenthesized/CAST expressions cannot bypass scope extraction.
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i];
    const isWordOrIdent = tok?.kind === "word" || tok?.kind === "ident";
    if (isWordOrIdent && tokens[i + 1]?.kind === "lparen") {
      if (PRIVILEGE_TARGET_FUNCTIONS.has(tok.lower) || INPUT_TYPE_PROBE_FUNCTIONS.has(tok.lower)) {
        const special = tryConsumeSpecialTargetFunction(tokens, i, tok.lower, targets, getRparenMap());
        if (!special.ok) return { ok: false, count };
        count += special.counted;
        i = special.endIdx;
        continue;
      }
      if (REGTYPE_TARGET_FUNCTIONS.has(tok.lower)) {
        const res = tryConsumeRegtypeFunction(tokens, i, tok.lower, targets);
        if (!res.ok) return { ok: false, count };
        count++;
        i = res.endIdx;
        continue;
      }
      if (SEQUENCE_TARGET_FUNCTIONS.has(tok.lower) || REGCLASS_TARGET_FUNCTIONS.has(tok.lower)) {
        const res = tryConsumeRegclassFunction(tokens, i, tok.lower, targets);
        if (!res.ok) return { ok: false, count };
        count++;
        i = res.endIdx;
        continue;
      }
    }

    if (isWordOrIdent && tok.lower === "cast") {
      const res = tryConsumeCastRegclass(tokens, i, targets, getRparenMap());
      if (res.matched) {
        if (!res.ok) return { ok: false, count };
        count++;
        i = res.endIdx;
        continue;
      }
    }

    if (isRegclassCastAt(tokens, i)) {
      const arr = consumeTrailingTypeArrayTokens(tokens, consumeRegclassCast(tokens, i), endIdx);
      const prev = tokens[i - 1];
      if (arr.isArray || !isStandaloneLiteralBeforeCast(tokens, i) || prev?.kind !== "string" || !pushLiteralRegclassTarget(prev.raw, targets)) {
        return { ok: false, count };
      }
      count++;
      i = arr.endIdx - 1;
      continue;
    }

    const lazyMap = isWordOrIdent && tok.lower === "cast" && tokens[i + 1]?.kind === "lparen" ? getRparenMap() : rparenMap;
    const regtype = tryConsumeRegtypeCoercion(tokens, i, targets, lazyMap);
    if (regtype.matched) {
      if (!regtype.ok) return { ok: false, count };
      count++;
      i = regtype.endIdx;
      continue;
    }

    const composite = tryConsumeQualifiedCompositeCast(tokens, i, targets, lazyMap, extractSequenceFunctionTargets);
    if (composite.matched) {
      if (!composite.ok) return { ok: false, count };
      count++;
      i = composite.endIdx;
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
