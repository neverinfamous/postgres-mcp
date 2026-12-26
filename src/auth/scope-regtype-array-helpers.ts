/**
 * postgres-mcp - Lexical Array-Type Suffix Helpers for `reg*` & Composite Cast Scanning
 *
 * [INTENT]: Extracts trailing `ARRAY` / `[]` / `[N]` type-modifier scanning out of
 * `scope-regtype-targets.ts` while matching `tokenizePgSql()` digit emission.
 * [INVARIANT]: `tokenizePgSql()` emits ASCII digits as individual single-char `{ kind: "op" }`
 * tokens, never `{ kind: "word" }` — array-bound checks must inspect contiguous digit `op` tokens.
 */

import type { PgToken } from "../utils/pg-sql-lexer.js";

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
