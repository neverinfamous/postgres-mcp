/**
 * postgres-mcp - Lexical Array-Type Suffix & Qualified Composite Cast Helpers
 *
 * [INTENT]: Scans and strips trailing `ARRAY` / `[]` / `[N]` type modifiers while matching
 * `tokenizePgSql()` digit emission, and consumes schema-qualified composite type casts
 * (`::schema.type`, `CAST(... AS schema.type)`, `schema.type 'literal'`).
 * [INVARIANT]: `tokenizePgSql()` emits ASCII digits as individual single-char `{ kind: "op" }`
 * tokens, never `{ kind: "word" }` — array-bound checks must inspect contiguous digit `op` tokens.
 * 3-part `catalog.schema.type` forms fail closed uniformly across `::`, `CAST(...)`, and typed literals.
 */

import type { PgToken } from "../utils/pg-sql-lexer.js";
import type { ScopedTarget } from "./scope-target-extraction.js";

/** Match a single ASCII digit emitted by `tokenizePgSql()` as `{ kind: "op", raw: "0".."9" }`. */
export function isAsciiDigitOp(tok: PgToken | undefined): boolean {
  return tok?.kind === "op" && tok.raw.length === 1 && tok.raw >= "0" && tok.raw <= "9";
}

/** Strip trailing `[]`, `[N]`, and `ARRAY` modifiers from a raw SQL type string. */
export function stripTypeArraySuffix(raw: string): { base: string; isArray: boolean } {
  let end = raw.length;
  const skipWs = (): void => {
    while (end > 0 && /\s/.test(raw[end - 1] ?? "")) end--;
  };
  skipWs();
  let isArray = false;
  while (end > 0) {
    if (raw[end - 1] === "]") {
      const saved = end;
      end--;
      skipWs();
      while (end > 0 && (raw[end - 1] ?? "") >= "0" && (raw[end - 1] ?? "") <= "9") end--;
      skipWs();
      if (end > 0 && raw[end - 1] === "[") {
        end--;
        skipWs();
        isArray = true;
        continue;
      }
      end = saved;
      break;
    }
    if (
      end >= 6 &&
      raw.slice(end - 5, end).toLowerCase() === "array" &&
      (/\s/.test(raw[end - 6] ?? "") ||
        raw[end - 6] === '"' ||
        raw[end - 6] === "]" ||
        (end >= 7 && raw[end - 6] === "/" && raw[end - 7] === "*"))
    ) {
      end -= 5;
      skipWs();
      isArray = true;
      continue;
    }
    break;
  }
  return { base: raw.slice(0, end).trimStart(), isArray };
}

/** Return the base SQL type string with trailing array modifiers removed. */
export function stripTrailingArraySuffix(raw: string): string {
  return stripTypeArraySuffix(raw).base;
}

/** Advance past zero or more trailing `ARRAY`, `[]`, or `[N]` token sequences. */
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
    } else if (tok?.kind === "op" && tok.raw === "[") {
      let k = pos + 1;
      while (k < limitIdx && isAsciiDigitOp(tokens[k])) k++;
      if (k < limitIdx && tokens[k]?.kind === "op" && tokens[k]?.raw === "]") {
        pos = k + 1;
        isArray = true;
      } else {
        break;
      }
    } else {
      break;
    }
  }
  return { endIdx: pos, isArray };
}

/** Walk backward past zero or more trailing `ARRAY`, `[]`, or `[N]` token sequences before `rparenIdx`. */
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
    } else if (prev?.kind === "op" && prev.raw === "]") {
      let k = pos - 2;
      while (k >= minIdx && isAsciiDigitOp(tokens[k])) k--;
      if (k >= minIdx && tokens[k]?.kind === "op" && tokens[k]?.raw === "[") {
        pos = k;
        isArray = true;
      } else {
        break;
      }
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
    tokens[idx]?.kind === "op" &&
    tokens[idx]?.raw === ":" &&
    tokens[idx + 1]?.kind === "op" &&
    tokens[idx + 1]?.raw === ":"
  );
}

function tryConsumeDoubleColonCompositeCast(
  tokens: readonly PgToken[],
  i: number,
  targets: ScopedTarget[],
): { matched: boolean; ok: boolean; endIdx: number } {
  const schemaTok = tokens[i + 2];
  const typeTok = tokens[i + 4];
  if (!isWordOrIdent(schemaTok) || tokens[i + 3]?.kind !== "dot" || !isWordOrIdent(typeTok)) {
    return { matched: false, ok: true, endIdx: i };
  }
  if (tokens[i + 5]?.kind === "dot") {
    // Fail closed on 3-part catalog.schema.type casts.
    return { matched: true, ok: false, endIdx: i + 5 };
  }
  if (tokenIdentValue(schemaTok) !== "pg_catalog") {
    targets.push({ schema: tokenIdentValue(schemaTok), table: tokenIdentValue(typeTok) });
  }
  return { matched: true, ok: true, endIdx: i + 4 };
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
    return tryConsumeDoubleColonCompositeCast(tokens, i, targets);
  }

  const tok = tokens[i];
  if (isWordOrIdent(tok) && tok.lower === "cast" && tokens[i + 1]?.kind === "lparen") {
    const rparenIdx = rparenMap?.[i + 1] ?? -1;
    if (rparenIdx === -1) return { matched: false, ok: true, endIdx: i };
    const { typeEnd } = stripTrailingTypeArrayBefore(tokens, rparenIdx, i + 6);
    if (
      tokens[typeEnd - 6]?.kind === "word" &&
      tokens[typeEnd - 6]?.lower === "as" &&
      tokens[typeEnd - 4]?.kind === "dot" &&
      tokens[typeEnd - 2]?.kind === "dot"
    ) {
      // Fail closed on 3-part CAST(expr AS catalog.schema.type).
      return { matched: true, ok: false, endIdx: rparenIdx };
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
      tokenIdentValue(schemaTok) !== "pg_catalog"
    ) {
      const inner = scanNested(tokens, targets, i + 2, typeEnd - 4, rparenMap);
      if (!inner.ok) return { matched: true, ok: false, endIdx: rparenIdx };
      targets.push({ schema: tokenIdentValue(schemaTok), table: tokenIdentValue(typeTok) });
      return { matched: true, ok: true, endIdx: rparenIdx };
    }
  }

  const typeTok = tokens[i + 2];
  if (isWordOrIdent(tok) && tokens[i + 1]?.kind === "dot" && isWordOrIdent(typeTok)) {
    const arr = consumeTrailingTypeArrayTokens(tokens, i + 3, tokens.length);
    if (tokens[arr.endIdx]?.kind === "string") {
      if (tokens[i - 1]?.kind === "dot") {
        // Fail closed on 3-part catalog.schema.type 'literal' typed literals.
        return { matched: true, ok: false, endIdx: arr.endIdx };
      }
      if (tokenIdentValue(tok) !== "pg_catalog") {
        targets.push({ schema: tokenIdentValue(tok), table: tokenIdentValue(typeTok) });
      }
      return { matched: true, ok: true, endIdx: arr.endIdx };
    }
  }
  return { matched: false, ok: true, endIdx: i };
}
