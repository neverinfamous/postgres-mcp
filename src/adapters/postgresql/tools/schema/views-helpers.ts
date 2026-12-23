/**
 * PostgreSQL Schema Tools - View Helpers
 *
 * Shared list/filter/truncation helpers and comment/quote-aware trailing
 * semicolon stripping for `pg_list_views`, `pg_create_view`, and `pg_drop_view`.
 */

import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import { EXTENSION_ALIASES } from "./catalog-helpers.js";
import { ValidationError } from "../../../../types/errors.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactInlineSecrets,
  redactPgSqlLiterals,
  sanitizeLogText,
  stripUnsafeControlChars,
} from "../../../../utils/log-sanitizer.js";

/**
 * Normalize an optional schema string so blank/whitespace-only values become
 * `undefined` and consistently fall back to `"public"` across catalog checks,
 * DDL qualification, and response metadata.
 */
export function normalizeOptionalSchema(
  schema: string | undefined,
): string | undefined {
  return schema !== undefined && schema.trim() !== "" ? schema : undefined;
}

/**
 * Validate `checkOption` unconditionally and build the PostgreSQL `WITH ... CHECK OPTION`
 * clause. Rejects invalid values and unsupported usage on materialized views.
 */
export function buildViewCheckOptionClause(
  checkOption: string | undefined,
  materialized: boolean | undefined,
): string {
  if (checkOption === undefined) {
    return "";
  }
  const normalizedCheck = checkOption.trim().toUpperCase();
  if (normalizedCheck === "NONE") {
    return "";
  }
  if (normalizedCheck !== "CASCADED" && normalizedCheck !== "LOCAL") {
    throw new ValidationError(
      `Invalid checkOption "${sanitizeLogText(checkOption)}". Allowed: none, local, cascaded`,
    );
  }
  if (materialized === true) {
    throw new ValidationError(
      "WITH CHECK OPTION is not supported for materialized views in PostgreSQL",
    );
  }
  // [INVARIANT]: Leading newline prevents a trailing `--` comment in `query` from commenting out CHECK OPTION.
  return `\nWITH ${normalizedCheck} CHECK OPTION`;
}

export const MAX_VIEW_DEF_CHARS = 4096;

// [INVARIANT]: Caller query must alias pg_namespace as 'n' and pg_class as 'c'.
export function appendViewExcludeConditions(
  exclude: readonly unknown[],
  queryParams: unknown[],
  conditions: string[],
): void {
  const normalizedExclude = exclude.flatMap((s: unknown) => {
    const str = String(s);
    const alias = EXTENSION_ALIASES.get(str);
    return alias !== undefined && alias !== str ? [str, alias] : [str];
  });
  const uniqueExclude = [...new Set(normalizedExclude)];
  queryParams.push(uniqueExclude);
  const param = `$${String(queryParams.length)}`;
  conditions.push(`NOT (n.nspname = ANY(${param}::text[]))`);
  conditions.push(`NOT EXISTS (
                      SELECT 1 FROM pg_depend d
                      JOIN pg_extension e ON d.refobjid = e.oid
                      WHERE d.objid = c.oid
                      AND d.classid = 'pg_class'::regclass
                      AND d.refclassid = 'pg_extension'::regclass
                      AND d.deptype = 'e'
                      AND e.extname = ANY(${param}::text[])
                  )`);
}

export function resolveViewScanCap(truncateLimit: number): {
  effectiveLimit: number;
  scanCap: number;
} {
  const effectiveLimit =
    truncateLimit > 0
      ? Math.min(truncateLimit, MAX_VIEW_DEF_CHARS)
      : MAX_VIEW_DEF_CHARS;
  const scanCap = Math.min(Math.max(effectiveLimit * 2, 512), 16_384);
  return { effectiveLimit, scanCap };
}

export function truncateViewDefinitions(
  views: Record<string, unknown>[],
  truncateLimit: number,
): { views: Record<string, unknown>[]; truncatedCount: number } {
  let truncatedCount = 0;
  const { effectiveLimit, scanCap } = resolveViewScanCap(truncateLimit);
  const nonce = createResponseFenceNonce();
  const updated = views.map((v) => {
    const { total_count: _tc, ...next } = v;
    if (typeof v["schema"] === "string") {
      next["schema"] = fenceMetadataIdentifier(v["schema"], nonce);
    }
    if (typeof v["name"] === "string") {
      next["name"] = fenceMetadataIdentifier(v["name"], nonce);
    }
    const def = v["definition"];
    if (typeof def === "string") {
      // [BOUNDARY]: Bound input to scanCap before regex/literal redaction while leaving margin for literal masking.
      const bounded = def.length > scanCap ? def.slice(0, scanCap) : def;
      const redacted = stripUnsafeControlChars(
        redactInlineSecrets(redactPgSqlLiterals(bounded)),
        true,
      );
      const isTruncated = def.length > scanCap || redacted.length > effectiveLimit;
      if (isTruncated) {
        truncatedCount++;
        next["definitionTruncated"] = true;
      }
      next["definition"] = fenceUntrustedContent(redacted, effectiveLimit, nonce);
    }
    return next;
  });
  return { views: updated, truncatedCount };
}

function isIdentStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code >= 0x80
  );
}

function isIdentPartCode(code: number): boolean {
  return isIdentStartCode(code) || (code >= 48 && code <= 57) || code === 36;
}

function isDollarTagPartCode(code: number): boolean {
  return isIdentStartCode(code) || (code >= 48 && code <= 57);
}

/**
 * [INVARIANT]: Matches PostgreSQL dollar-quoting rules (`$$...$$` or `$tag$...$tag$`)
 * without matching positional parameters (`$1`). Unterminated tags consume to EOF.
 */
function trySkipDollarQuote(query: string, start: number): number | null {
  const len = query.length;
  let tagEnd = start + 1;
  if (tagEnd < len && query[tagEnd] !== "$") {
    if (!isIdentStartCode(query.charCodeAt(tagEnd))) return null;
    tagEnd++;
    while (tagEnd < len && query[tagEnd] !== "$") {
      if (!isDollarTagPartCode(query.charCodeAt(tagEnd))) return null;
      tagEnd++;
    }
  }
  if (tagEnd >= len || query[tagEnd] !== "$") return null;
  const tag = query.slice(start, tagEnd + 1);
  const closeIdx = query.indexOf(tag, tagEnd + 1);
  return closeIdx === -1 ? len : closeIdx + tag.length;
}

function skipQuotedToken(
  query: string,
  start: number,
  quote: string,
  allowBackslashEscape = false,
): number {
  const len = query.length;
  let i = start + 1;
  while (i < len) {
    const ch = query[i];
    if (allowBackslashEscape && ch === "\\") {
      i += i + 1 < len ? 2 : 1;
      continue;
    }
    if (ch !== quote) {
      i++;
      continue;
    }
    i++;
    if (query[i] === quote) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

function skipBlockComment(query: string, start: number): number {
  const len = query.length;
  let i = start + 2;
  let depth = 1;
  while (i < len && depth > 0) {
    if (query[i] === "/" && query[i + 1] === "*") {
      depth++;
      i += 2;
    } else if (query[i] === "*" && query[i + 1] === "/") {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  return i;
}

/**
 * Strip trailing statement-terminating semicolons while skipping SQL comments,
 * dollar-quoted strings, E-strings, quoted strings/identifiers, and whitespace so
 * `WITH ... CHECK OPTION` is never appended after a stray `;`.
 */
export function stripTrailingViewSemicolons(query: string): string {
  const len = query.length;
  let lastNonSemiEnd = 0;
  let i = 0;
  while (i < len) {
    const ch = query[i];
    const next = query[i + 1];
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\r" ||
      ch === "\n" ||
      ch === "\f" ||
      ch === "\v" ||
      ch === ";"
    ) {
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && query[i] !== "\n" && query[i] !== "\r") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(query, i);
      continue;
    }
    if (ch === "$" && (i === 0 || !isIdentPartCode(query.charCodeAt(i - 1)))) {
      const end = trySkipDollarQuote(query, i);
      if (end !== null) {
        i = end;
        lastNonSemiEnd = i;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const prev = i > 0 ? query[i - 1] : undefined;
      const isEscapeString =
        ch === "'" &&
        (prev === "E" || prev === "e") &&
        (i < 2 || !isIdentPartCode(query.charCodeAt(i - 2)));
      i = skipQuotedToken(query, i, ch, isEscapeString);
      lastNonSemiEnd = i;
      continue;
    }
    i++;
    lastNonSemiEnd = i;
  }
  return query.slice(0, lastNonSemiEnd).trim();
}
