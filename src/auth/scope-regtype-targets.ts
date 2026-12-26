/**
 * postgres-mcp - Lexical `regtype`, `regnamespace` & Qualified Composite Cast Extraction
 *
 * [INTENT]: Closes cross-schema metadata/column-schema disclosure under granular
 * `schema:{name}` / `table:{schema}:{table}` OAuth tokens by extracting targets from
 * `to_regtype`, `to_regnamespace`, `regtype`/`regnamespace` coercions, `pg_input_*`
 * type probes, and schema-qualified composite type casts (`::schema.type`, `CAST(... AS schema.type)`).
 * [INVARIANT]: Excludes `pg_catalog` built-in types and fails closed on non-literal
 * `regtype`/`regnamespace` arguments or adjacent newline-separated string continuations.
 */

import type { PgToken } from "../utils/pg-sql-lexer.js";
import type { ScopedTarget } from "./scope-target-extraction.js";
import {
  parseExplicitlyQualifiedRegclassTarget,
  parseRegclassTarget,
} from "./scope-regclass-targets.js";

export type MetadataProbeKind = "regclass" | "regtype" | "regnamespace" | "regfail";

export const REGTYPE_TARGET_FUNCTIONS = new Set([
  "to_regtype", "to_regnamespace", "to_regproc", "to_regprocedure", "to_regoper",
  "to_regoperator", "to_regcollation", "to_regconfig", "to_regdictionary", "to_regrole",
]);

const SCHEMA_QUALIFIED_OID_TYPES = new Set([
  "regproc", "regcollation", "regconfig", "regdictionary",
]);

const FAIL_CLOSED_OID_TYPES = new Set([
  "regprocedure", "regoper", "regoperator", "regrole",
  "_regclass", "_regtype", "_regnamespace", "_regproc", "_regprocedure",
  "_regoper", "_regoperator", "_regcollation", "_regconfig", "_regdictionary", "_regrole",
]);

const FAIL_CLOSED_TO_REG_FUNCTIONS = new Set([
  "to_regprocedure", "to_regoper", "to_regoperator", "to_regrole",
]);

const COMPOUND_EXPR_OPS = new Set(["|", "+", "-", "*", "/", "%", "^", "<", ">"]);
const DIGITS_RE = /^\d+$/;

function isArrayBoundToken(tok: PgToken | undefined): boolean {
  return tok?.kind === "word" && DIGITS_RE.test(tok.raw);
}

function stripTypeArraySuffix(raw: string): { base: string; isArray: boolean } {
  let end = raw.length;
  const skipWs = (): void => { while (end > 0 && /\s/.test(raw[end - 1] ?? "")) end--; };
  skipWs();
  let isArray = false;
  while (end > 0) {
    if (raw[end - 1] === "]") {
      const saved = end;
      end--; skipWs();
      while (end > 0 && (raw[end - 1] ?? "") >= "0" && (raw[end - 1] ?? "") <= "9") end--;
      skipWs();
      if (end > 0 && raw[end - 1] === "[") { end--; skipWs(); isArray = true; continue; }
      end = saved;
      break;
    }
    if (end >= 6 && raw.slice(end - 5, end).toLowerCase() === "array" && /\s/.test(raw[end - 6] ?? "")) {
      end -= 6; skipWs(); isArray = true; continue;
    }
    break;
  }
  return { base: raw.slice(0, end).trimStart(), isArray };
}

function stripTrailingArraySuffix(raw: string): string {
  return stripTypeArraySuffix(raw).base;
}

export function consumeTrailingTypeArrayTokens(
  tokens: readonly PgToken[],
  startIdx: number,
  limitIdx: number,
): { endIdx: number; isArray: boolean } {
  let pos = startIdx;
  let isArray = false;
  while (pos < limitIdx) {
    const tok = tokens[pos];
    if (tok?.kind === "word" && tok.lower === "array") {
      pos++;
      isArray = true;
    } else if (tok?.kind === "op" && tok.raw === "[" && tokens[pos + 1]?.kind === "op" && tokens[pos + 1]?.raw === "]") {
      pos += 2;
      isArray = true;
    } else if (tok?.kind === "op" && tok.raw === "[" && isArrayBoundToken(tokens[pos + 1]) && tokens[pos + 2]?.kind === "op" && tokens[pos + 2]?.raw === "]") {
      pos += 3;
      isArray = true;
    } else {
      break;
    }
  }
  return { endIdx: pos, isArray };
}

export function stripTrailingTypeArrayBefore(
  tokens: readonly PgToken[],
  rparenIdx: number,
  minIdx: number,
): { typeEnd: number; isArray: boolean } {
  let pos = rparenIdx;
  let isArray = false;
  while (pos > minIdx) {
    const prev = tokens[pos - 1];
    if (prev?.kind === "word" && prev.lower === "array") {
      pos--;
      isArray = true;
    } else if (pos - 2 >= minIdx && prev?.kind === "op" && prev.raw === "]" && tokens[pos - 2]?.kind === "op" && tokens[pos - 2]?.raw === "[") {
      pos -= 2;
      isArray = true;
    } else if (pos - 3 >= minIdx && prev?.kind === "op" && prev.raw === "]" && isArrayBoundToken(tokens[pos - 2]) && tokens[pos - 3]?.kind === "op" && tokens[pos - 3]?.raw === "[") {
      pos -= 3;
      isArray = true;
    } else {
      break;
    }
  }
  return { typeEnd: pos, isArray };
}

function isWordOrIdent(tok: PgToken | undefined): tok is PgToken {
  return tok?.kind === "word" || tok?.kind === "ident";
}

function tokenIdentValue(tok: PgToken): string {
  return tok.kind === "ident" ? tok.raw : tok.lower;
}

function isDoubleColonAt(tokens: readonly PgToken[], idx: number): boolean {
  return (
    tokens[idx]?.kind === "op" && tokens[idx]?.raw === ":" &&
    tokens[idx + 1]?.kind === "op" && tokens[idx + 1]?.raw === ":"
  );
}

export function isStandaloneLiteralBeforeCast(
  tokens: readonly PgToken[],
  castStart: number,
): boolean {
  const prev = tokens[castStart - 1];
  if (prev?.kind !== "string" || prev.raw.trim() === "") return false;
  const before = tokens[castStart - 2];
  // Fail closed on PostgreSQL newline-separated adjacent string continuations.
  if (before?.kind === "string") return false;
  if (before?.kind === "op" && COMPOUND_EXPR_OPS.has(before.raw)) return false;
  return true;
}

export function buildMatchingRparenMap(tokens: readonly PgToken[]): Int32Array {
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

export function splitTopLevelArgs(
  tokens: readonly PgToken[],
  lparenIdx: number,
  rparenIdx: number,
): readonly (readonly PgToken[])[] {
  const args: PgToken[][] = [];
  let current: PgToken[] = [];
  let depth = 0;
  for (let i = lparenIdx + 1; i < rparenIdx; i++) {
    const t = tokens[i];
    if (t === undefined) continue;
    if (t.kind === "lparen") {
      depth++;
      current.push(t);
    } else if (t.kind === "rparen") {
      depth--;
      current.push(t);
    } else if (t.kind === "comma" && depth === 0) {
      args.push(current);
      current = [];
    } else {
      current.push(t);
    }
  }
  if (current.length > 0 || args.length > 0) args.push(current);
  return args;
}

function parseSingleSchemaIdentifier(raw: string): string | null {
  const s = raw.trim();
  if (s === "") return null;
  if (s.startsWith('"')) {
    let out = "";
    for (let i = 1; i < s.length; i++) {
      if (s[i] !== '"') {
        out += s[i] ?? "";
        continue;
      }
      if (s[i + 1] === '"') {
        out += '"';
        i++;
        continue;
      }
      return i === s.length - 1 && out !== "" ? out : null;
    }
    return null;
  }
  if (!/^[a-zA-Z_\u0080-\uFFFF][^\s."]*$/.test(s)) return null;
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * Classify a metadata probe type literal (optionally qualified with `public` or `pg_catalog`):
 * returns `"regclass"` (including `regproc`/`regcollation`/`regconfig`/`regdictionary`),
 * `"regtype"`, `"regnamespace"`, `"regfail"` (array-typed `reg*`, internal `_reg*`, or
 * `FAIL_CLOSED_OID_TYPES`), or `null` for non-metadata types.
 */
export function isMetadataProbeTypeLiteral(raw: string): MetadataProbeKind | null {
  const { base, isArray } = stripTypeArraySuffix(raw);
  const parsed = parseRegclassTarget(base);
  if (parsed?.table === undefined || (parsed.schema !== "public" && parsed.schema !== "pg_catalog")) {
    return null;
  }
  if (parsed.table === "regclass" || parsed.table === "regtype" || parsed.table === "regnamespace") {
    return isArray ? "regfail" : parsed.table;
  }
  if (SCHEMA_QUALIFIED_OID_TYPES.has(parsed.table)) return isArray ? "regfail" : "regclass";
  return FAIL_CLOSED_OID_TYPES.has(parsed.table) ? "regfail" : null;
}

/**
 * Extract an explicitly schema-qualified type target from `pg_input_*` type literals,
 * excluding `pg_catalog.*` and failing closed on malformed/multi-dot qualified names.
 */
export function extractQualifiedInputProbeTypeTarget(
  raw: string,
  targets: ScopedTarget[],
): { ok: boolean; added: number } {
  const { base } = stripTypeArraySuffix(raw);
  const parsed = parseExplicitlyQualifiedRegclassTarget(base);
  if (parsed !== null) {
    if (parsed.schema === "pg_catalog") return { ok: true, added: 0 };
    targets.push(parsed);
    return { ok: true, added: 1 };
  }
  if (base.includes(".")) return { ok: false, added: 0 };
  return { ok: true, added: 0 };
}

/**
 * Parse and push a literal target for `regtype` / `to_regtype` (stripping trailing array suffixes such as `[]`, `[N]`, or `ARRAY`).
 */
export function pushLiteralRegtypeTarget(
  raw: string,
  targets: ScopedTarget[],
): boolean {
  const trimmed = raw.trim();
  if (trimmed === "") return false;
  const base = stripTrailingArraySuffix(trimmed);
  const parsed = parseRegclassTarget(base);
  if (parsed === null) return false;
  targets.push(parsed);
  return true;
}

/**
 * Parse and push a literal schema target for `regnamespace` / `to_regnamespace`.
 */
export function pushLiteralRegnamespaceTarget(
  raw: string,
  targets: ScopedTarget[],
): boolean {
  const schema = parseSingleSchemaIdentifier(raw);
  if (schema === null) return false;
  targets.push({ schema });
  return true;
}

export function pushMetadataProbeTarget(
  raw: string,
  kind: MetadataProbeKind,
  targets: ScopedTarget[],
): boolean {
  if (kind === "regfail") return false;
  if (kind === "regnamespace") return pushLiteralRegnamespaceTarget(raw, targets);
  if (kind === "regtype") return pushLiteralRegtypeTarget(raw, targets);
  if (raw.trim() === "") return false;
  const parsed = parseRegclassTarget(raw);
  if (parsed === null) return false;
  targets.push(parsed);
  return true;
}

function classifyExtendedOidType(lower: string): MetadataProbeKind | null {
  if (lower === "regtype" || lower === "regnamespace") return lower;
  if (SCHEMA_QUALIFIED_OID_TYPES.has(lower)) return "regclass";
  if (FAIL_CLOSED_OID_TYPES.has(lower)) return "regfail";
  return null;
}

function matchRegtypeOrNamespaceAt(
  tokens: readonly PgToken[],
  startIdx: number,
): { endIdx: number; kind: MetadataProbeKind } | null {
  const tok = tokens[startIdx];
  if (isWordOrIdent(tok)) {
    const k = classifyExtendedOidType(tok.lower);
    if (k !== null) return { endIdx: startIdx + 1, kind: k };
  }
  const second = tokens[startIdx + 2];
  if (
    isWordOrIdent(tok) &&
    tok.lower === "pg_catalog" &&
    tokens[startIdx + 1]?.kind === "dot" &&
    isWordOrIdent(second)
  ) {
    const k = classifyExtendedOidType(second.lower);
    if (k !== null) return { endIdx: startIdx + 3, kind: k };
  }
  return null;
}

function consumeOptionalCast(
  tokens: readonly PgToken[],
  startIdx: number,
): number {
  if (!isDoubleColonAt(tokens, startIdx)) return startIdx;
  const matched = matchRegtypeOrNamespaceAt(tokens, startIdx + 2);
  return matched !== null ? matched.endIdx : -1;
}

export function tryConsumeRegtypeFunction(
  tokens: readonly PgToken[],
  fnIdx: number,
  fnLower: string,
  targets: ScopedTarget[],
): { ok: boolean; endIdx: number } {
  if (FAIL_CLOSED_TO_REG_FUNCTIONS.has(fnLower)) {
    return { ok: false, endIdx: fnIdx };
  }
  const arg = tokens[fnIdx + 2];
  if (arg?.kind !== "string" || arg.raw.trim() === "") {
    return { ok: false, endIdx: fnIdx };
  }
  const nextIdx = consumeOptionalCast(tokens, fnIdx + 3);
  if (nextIdx === -1 || tokens[nextIdx]?.kind !== "rparen") {
    return { ok: false, endIdx: fnIdx };
  }
  const pushed =
    fnLower === "to_regnamespace"
      ? pushLiteralRegnamespaceTarget(arg.raw, targets)
      : fnLower === "to_regtype"
        ? pushLiteralRegtypeTarget(arg.raw, targets)
        : pushMetadataProbeTarget(arg.raw, "regclass", targets);
  return pushed ? { ok: true, endIdx: nextIdx - 1 } : { ok: false, endIdx: fnIdx };
}

/**
 * Consume `::regtype`, `::regnamespace`, extended OID alias coercions,
 * `CAST('...' AS ...)`, and typed literal/call forms (failing closed on arrays/internal `_reg*`).
 */
export function tryConsumeRegtypeCoercion(
  tokens: readonly PgToken[],
  i: number,
  targets: ScopedTarget[],
  rparenMap: Int32Array | null,
): { matched: boolean; ok: boolean; endIdx: number } {
  const tok = tokens[i];
  if (isDoubleColonAt(tokens, i)) {
    const m = matchRegtypeOrNamespaceAt(tokens, i + 2);
    if (m === null) return { matched: false, ok: true, endIdx: i };
    const arr = consumeTrailingTypeArrayTokens(tokens, m.endIdx, tokens.length);
    if (m.kind === "regfail" || arr.isArray) {
      return { matched: true, ok: false, endIdx: arr.endIdx - 1 };
    }
    const prev = tokens[i - 1];
    const ok =
      isStandaloneLiteralBeforeCast(tokens, i) &&
      prev?.kind === "string" &&
      pushMetadataProbeTarget(prev.raw, m.kind, targets);
    return { matched: true, ok, endIdx: arr.endIdx - 1 };
  }

  if (isWordOrIdent(tok) && tok.lower === "cast" && tokens[i + 1]?.kind === "lparen") {
    const rparenIdx = rparenMap?.[i + 1] ?? -1;
    if (rparenIdx === -1) return { matched: false, ok: true, endIdx: i };
    const { typeEnd, isArray } = stripTrailingTypeArrayBefore(tokens, rparenIdx, i + 4);
    const single = matchRegtypeOrNamespaceAt(tokens, typeEnd - 1);
    const qual = matchRegtypeOrNamespaceAt(tokens, typeEnd - 3);
    const asSingle =
      single !== null && single.endIdx === typeEnd && tokens[typeEnd - 2]?.kind === "word" && tokens[typeEnd - 2]?.lower === "as";
    const asQual =
      qual !== null && qual.endIdx === typeEnd && tokens[typeEnd - 4]?.kind === "word" && tokens[typeEnd - 4]?.lower === "as";
    if (!asSingle && !asQual) return { matched: false, ok: true, endIdx: i };
    const kind = asSingle ? single.kind : qual?.kind;
    if (kind === undefined || kind === "regfail" || isArray) {
      return { matched: true, ok: false, endIdx: rparenIdx };
    }
    const asIdx = asSingle ? typeEnd - 2 : typeEnd - 4;
    const innerArg = tokens[i + 2];
    const ok = i + 3 === asIdx && innerArg?.kind === "string" && pushMetadataProbeTarget(innerArg.raw, kind, targets);
    return { matched: true, ok, endIdx: rparenIdx };
  }

  const typed = matchRegtypeOrNamespaceAt(tokens, i);
  if (typed === null) return { matched: false, ok: true, endIdx: i };
  const arr = consumeTrailingTypeArrayTokens(tokens, typed.endIdx, tokens.length);
  const next = tokens[arr.endIdx];
  if (next?.kind === "string") {
    if (typed.kind === "regfail" || arr.isArray) return { matched: true, ok: false, endIdx: arr.endIdx };
    return {
      matched: true,
      ok: tokens[arr.endIdx + 1]?.kind !== "string" && pushMetadataProbeTarget(next.raw, typed.kind, targets),
      endIdx: arr.endIdx,
    };
  }
  if (next?.kind === "lparen") {
    if (typed.kind === "regfail" || arr.isArray) return { matched: true, ok: false, endIdx: arr.endIdx };
    const arg = tokens[arr.endIdx + 1];
    const ok = arg?.kind === "string" && tokens[arr.endIdx + 2]?.kind === "rparen" && pushMetadataProbeTarget(arg.raw, typed.kind, targets);
    return { matched: true, ok, endIdx: arr.endIdx + 2 };
  }
  return { matched: false, ok: true, endIdx: i };
}

/**
 * Consume schema-qualified composite/row type casts (`::schema.type`, `CAST(expr AS schema.type)`,
 * and typed literals `schema.type [[]] '...'`), excluding `pg_catalog.*`.
 */
export function tryConsumeQualifiedCompositeCast(
  tokens: readonly PgToken[],
  i: number,
  targets: ScopedTarget[],
  rparenMap: Int32Array | null,
  scanNested: (
    allTokens: readonly PgToken[],
    nestedTargets: ScopedTarget[],
    startIdx: number,
    endIdx: number,
    existingRparenMap?: Int32Array | null,
  ) => { ok: boolean; count: number },
): { matched: boolean; ok: boolean; endIdx: number } {
  if (isDoubleColonAt(tokens, i)) {
    const schemaTok = tokens[i + 2];
    const dotTok = tokens[i + 3];
    const typeTok = tokens[i + 4];
    if (
      isWordOrIdent(schemaTok) &&
      dotTok?.kind === "dot" &&
      isWordOrIdent(typeTok) &&
      tokenIdentValue(schemaTok) !== "pg_catalog"
    ) {
      targets.push({ schema: tokenIdentValue(schemaTok), table: tokenIdentValue(typeTok) });
      return { matched: true, ok: true, endIdx: i + 4 };
    }
    return { matched: false, ok: true, endIdx: i };
  }

  const tok = tokens[i];
  if (isWordOrIdent(tok) && tok.lower === "cast" && tokens[i + 1]?.kind === "lparen") {
    const rparenIdx = rparenMap?.[i + 1] ?? -1;
    if (rparenIdx === -1) return { matched: false, ok: true, endIdx: i };
    const { typeEnd } = stripTrailingTypeArrayBefore(tokens, rparenIdx, i + 6);
    const asTok = tokens[typeEnd - 4];
    const schemaTok = tokens[typeEnd - 3];
    const dotTok = tokens[typeEnd - 2];
    const typeTok = tokens[typeEnd - 1];
    if (
      asTok?.kind === "word" &&
      asTok.lower === "as" &&
      isWordOrIdent(schemaTok) &&
      dotTok?.kind === "dot" &&
      isWordOrIdent(typeTok) &&
      tokenIdentValue(schemaTok) !== "pg_catalog"
    ) {
      const inner = scanNested(tokens, targets, i + 2, typeEnd - 4, rparenMap);
      if (!inner.ok) return { matched: true, ok: false, endIdx: rparenIdx };
      targets.push({ schema: tokenIdentValue(schemaTok), table: tokenIdentValue(typeTok) });
      return { matched: true, ok: true, endIdx: rparenIdx };
    }
  }

  const typeTok = tokens[i + 2];
  if (isWordOrIdent(tok) && tokens[i + 1]?.kind === "dot" && isWordOrIdent(typeTok) && tokenIdentValue(tok) !== "pg_catalog") {
    const arr = consumeTrailingTypeArrayTokens(tokens, i + 3, tokens.length);
    if (tokens[arr.endIdx]?.kind === "string") {
      targets.push({ schema: tokenIdentValue(tok), table: tokenIdentValue(typeTok) });
      return { matched: true, ok: true, endIdx: arr.endIdx };
    }
  }
  return { matched: false, ok: true, endIdx: i };
}
