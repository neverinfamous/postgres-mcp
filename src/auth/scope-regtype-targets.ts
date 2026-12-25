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
import { parseRegclassTarget } from "./scope-regclass-targets.js";

export type MetadataProbeKind = "regclass" | "regtype" | "regnamespace";

export const REGTYPE_TARGET_FUNCTIONS = new Set([
  "to_regtype",
  "to_regnamespace",
]);

const COMPOUND_EXPR_OPS = new Set(["|", "+", "-", "*", "/", "%", "^", "<", ">"]);

function stripTrailingArraySuffix(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    let p = end;
    while (p > 0 && /\s/.test(raw[p - 1] ?? "")) p--;
    if (p === 0 || raw[p - 1] !== "]") break;
    p--;
    while (p > 0 && /\s/.test(raw[p - 1] ?? "")) p--;
    if (p === 0 || raw[p - 1] !== "[") break;
    end = p - 1;
  }
  return raw.slice(0, end).trim();
}

function isWordOrIdent(tok: PgToken | undefined): tok is PgToken {
  return tok?.kind === "word" || tok?.kind === "ident";
}

function tokenIdentValue(tok: PgToken): string {
  return tok.kind === "ident" ? tok.raw : tok.lower;
}

function isDoubleColonAt(tokens: readonly PgToken[], idx: number): boolean {
  const first = tokens[idx];
  const second = tokens[idx + 1];
  return (
    first?.kind === "op" &&
    first.raw === ":" &&
    second?.kind === "op" &&
    second.raw === ":"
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
 * Return the metadata probe type (`regclass`, `regtype`, or `regnamespace`) if `raw`
 * names that built-in type (optionally qualified with `public` or `pg_catalog`).
 */
export function isMetadataProbeTypeLiteral(
  raw: string,
): MetadataProbeKind | null {
  const parsed = parseRegclassTarget(raw);
  if (
    parsed === null ||
    (parsed.schema !== "public" && parsed.schema !== "pg_catalog")
  ) {
    return null;
  }
  if (
    parsed.table === "regclass" ||
    parsed.table === "regtype" ||
    parsed.table === "regnamespace"
  ) {
    return parsed.table;
  }
  return null;
}

/**
 * Parse and push a literal target for `regtype` / `to_regtype` (stripping trailing `[]`).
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
  if (kind === "regnamespace") {
    return pushLiteralRegnamespaceTarget(raw, targets);
  }
  if (kind === "regtype") {
    return pushLiteralRegtypeTarget(raw, targets);
  }
  if (raw.trim() === "") return false;
  const parsed = parseRegclassTarget(raw);
  if (parsed === null) return false;
  targets.push(parsed);
  return true;
}

function matchRegtypeOrNamespaceAt(
  tokens: readonly PgToken[],
  startIdx: number,
): { endIdx: number; kind: "regtype" | "regnamespace" } | null {
  const tok = tokens[startIdx];
  if (isWordOrIdent(tok) && (tok.lower === "regtype" || tok.lower === "regnamespace")) {
    return { endIdx: startIdx + 1, kind: tok.lower };
  }
  const second = tokens[startIdx + 2];
  if (
    isWordOrIdent(tok) &&
    tok.lower === "pg_catalog" &&
    tokens[startIdx + 1]?.kind === "dot" &&
    isWordOrIdent(second) &&
    (second.lower === "regtype" || second.lower === "regnamespace")
  ) {
    return { endIdx: startIdx + 3, kind: second.lower };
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
      : pushLiteralRegtypeTarget(arg.raw, targets);
  return pushed ? { ok: true, endIdx: nextIdx - 1 } : { ok: false, endIdx: fnIdx };
}

function consumeTrailingArrayBrackets(
  tokens: readonly PgToken[],
  startIdx: number,
  limitIdx: number,
): number {
  let pos = startIdx;
  while (
    pos + 1 < limitIdx &&
    tokens[pos]?.kind === "op" &&
    tokens[pos]?.raw === "[" &&
    tokens[pos + 1]?.kind === "op" &&
    tokens[pos + 1]?.raw === "]"
  ) {
    pos += 2;
  }
  return pos;
}

/**
 * Consume `::regtype`, `::regnamespace`, `CAST('...' AS [pg_catalog.]regtype|regnamespace)`,
 * and typed `[pg_catalog.]regtype|regnamespace '...' | ('...')` forms.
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
    const prev = tokens[i - 1];
    const ok =
      isStandaloneLiteralBeforeCast(tokens, i) &&
      prev?.kind === "string" &&
      pushMetadataProbeTarget(prev.raw, m.kind, targets);
    return { matched: true, ok, endIdx: m.endIdx - 1 };
  }

  if (isWordOrIdent(tok) && tok.lower === "cast" && tokens[i + 1]?.kind === "lparen") {
    const rparenIdx = rparenMap?.[i + 1] ?? -1;
    if (rparenIdx === -1) return { matched: false, ok: true, endIdx: i };
    const single = matchRegtypeOrNamespaceAt(tokens, rparenIdx - 1);
    const qual = matchRegtypeOrNamespaceAt(tokens, rparenIdx - 3);
    const asSingle =
      single !== null &&
      single.endIdx === rparenIdx &&
      tokens[rparenIdx - 2]?.kind === "word" &&
      tokens[rparenIdx - 2]?.lower === "as";
    const asQual =
      qual !== null &&
      qual.endIdx === rparenIdx &&
      tokens[rparenIdx - 4]?.kind === "word" &&
      tokens[rparenIdx - 4]?.lower === "as";
    if (!asSingle && !asQual) return { matched: false, ok: true, endIdx: i };
    const kind = asSingle ? single.kind : qual?.kind;
    if (kind === undefined) return { matched: false, ok: true, endIdx: i };
    const asIdx = asSingle ? rparenIdx - 2 : rparenIdx - 4;
    const innerArg = tokens[i + 2];
    const ok =
      i + 3 === asIdx &&
      innerArg?.kind === "string" &&
      pushMetadataProbeTarget(innerArg.raw, kind, targets);
    return { matched: true, ok, endIdx: rparenIdx };
  }

  const typed = matchRegtypeOrNamespaceAt(tokens, i);
  if (typed === null) return { matched: false, ok: true, endIdx: i };
  const next = tokens[typed.endIdx];
  if (next?.kind === "string") {
    return {
      matched: true,
      ok:
        tokens[typed.endIdx + 1]?.kind !== "string" &&
        pushMetadataProbeTarget(next.raw, typed.kind, targets),
      endIdx: typed.endIdx,
    };
  }
  if (next?.kind === "lparen") {
    const arg = tokens[typed.endIdx + 1];
    const ok =
      arg?.kind === "string" &&
      tokens[typed.endIdx + 2]?.kind === "rparen" &&
      pushMetadataProbeTarget(arg.raw, typed.kind, targets);
    return { matched: true, ok, endIdx: typed.endIdx + 2 };
  }
  return { matched: false, ok: true, endIdx: i };
}

/**
 * Consume schema-qualified composite/row type casts (`::schema.type` and
 * `CAST(expr AS schema.type)`), excluding `pg_catalog.*`.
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
      schemaTok.lower !== "pg_catalog"
    ) {
      targets.push({
        schema: tokenIdentValue(schemaTok),
        table: tokenIdentValue(typeTok),
      });
      return { matched: true, ok: true, endIdx: i + 4 };
    }
    return { matched: false, ok: true, endIdx: i };
  }

  const tok = tokens[i];
  if (isWordOrIdent(tok) && tok.lower === "cast" && tokens[i + 1]?.kind === "lparen") {
    const rparenIdx = rparenMap?.[i + 1] ?? -1;
    if (rparenIdx === -1) return { matched: false, ok: true, endIdx: i };
    let typeEnd = rparenIdx;
    // Allow optional trailing `[]` array brackets on `CAST(x AS secret.users[])`.
    while (
      typeEnd >= i + 6 &&
      tokens[typeEnd - 2]?.kind === "op" &&
      tokens[typeEnd - 2]?.raw === "[" &&
      tokens[typeEnd - 1]?.kind === "op" &&
      tokens[typeEnd - 1]?.raw === "]"
    ) {
      typeEnd -= 2;
    }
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
      schemaTok.lower !== "pg_catalog" &&
      consumeTrailingArrayBrackets(tokens, typeEnd, rparenIdx) === rparenIdx
    ) {
      const inner = scanNested(tokens, targets, i + 2, typeEnd - 4);
      if (!inner.ok) return { matched: true, ok: false, endIdx: rparenIdx };
      targets.push({
        schema: tokenIdentValue(schemaTok),
        table: tokenIdentValue(typeTok),
      });
      return { matched: true, ok: true, endIdx: rparenIdx };
    }
  }
  return { matched: false, ok: true, endIdx: i };
}
