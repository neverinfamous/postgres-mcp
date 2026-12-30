/**
 * postgres-mcp - SSoT Probe-Drift & CLI Argument Helpers
 *
 * [INTENT]: Native-Node TypeScript type-stripping compatible helper module containing
 * strict direct-probe drift detection (`collectStrictDirectProbeDrift`), relaxed
 * Code Mode probe drift detection (`collectRelaxedCodeModeProbeDrift`), and strict
 * CLI argument parsing (`parseCliArgs`), plus
 * unresolved checklist file-reference detection (`collectUnresolvedChecklistRefs`),
 * TypeScript comment stripping (`stripTsComments`), `Tool-Reference.md` table-row
 * tool extraction (`collectToolReferenceRowTools`), `Tool-Reference.md`
 * section-scoped drift detection (`collectToolReferenceSectionDrift`), and
 * temp-object prefix drift detection (`collectTempObjectPrefixDrift`).
 * [BOUNDARY]: No enums or parameter properties (runs directly under `node`).
 */

import * as path from "node:path";
import type { ParsedVerifyArgs, StaleCountHit } from "./verify-ssot-types.ts";

const LINE_SPLIT_RE = /\r?\n/;
const CHECKLIST_FILE_REF_RE =
  /`((?:\.\.\/(?:test-tool-groups|test-tool-groups-codemode|test-advanced)\/)?[a-z0-9_-]+\.md)`/gi;
const KNOWN_NON_CHECKLIST_DOCS = new Set([
  "agents.md",
  "changelog.md",
  "code-map.md",
  "readme.md",
  "security.md",
  "skill.md",
  "test-preflight.md",
  "tool-reference.md",
]);
const MARKDOWN_CHECKLIST_LINK_RE =
  /\]\(((?:\.\.\/(?:test-tool-groups|test-tool-groups-codemode|test-advanced)\/)?[a-z0-9_-]+\.md(?:#[a-z0-9_-]+)?)\)/gi;
const DIRECT_UNKNOWN_KEY_PROBE_RE =
  /\bpg_[a-z0-9_]+\(\s*\{[^}]{0,256}\b(?:unexpected|unknown|invalidParam|extraKey|bogusKey)[a-zA-Z0-9_]*\s*:/;
const STRICT_EXPECTATION_RE =
  /\.strict\(\)|code:\s*"VALIDATION_ERROR"|structured\s+`?VALIDATION_ERROR`?/;
const ALLOWS_STRIPPED_SUCCESS_RE =
  /\{\s*success:\s*true\s*\}|valid defaults|clean handling|ignores extra keys/i;
const CODEMODE_UNKNOWN_KEY_PROBE_RE =
  /\bpg\.(?:[a-z0-9_-]+\.)?[a-zA-Z0-9_]+\(\s*\{[^}]{0,256}\b(?:unexpected|unknown|invalidParam|extraKey|bogusKey)[a-zA-Z0-9_]*\s*:/;
const RELAXED_CODEMODE_EXPECTATION_RE =
  /\{\s*success:\s*true\s*\}|ignores (?:extra|unknown) keys|relaxed\b[^.\n]{0,40}schema/i;
const TEMP_SCHEMA_PREFIX_RE =
  /\b(?:pg_create_schema|pg\.schema\.createSchema)\(\s*\{[^}]{0,256}\bname\s*:\s*["'](temp_schema_[a-zA-Z0-9_-]*)["']/g;
const TEMP_VIEW_PREFIX_RE =
  /\b(?:pg_create_view|pg\.schema\.createView)\(\s*\{[^}]{0,256}\bname\s*:\s*["'](temp_view_[a-zA-Z0-9_-]*)["']/g;
const TEMP_OBJECT_PREFIX_RES = [TEMP_SCHEMA_PREFIX_RE, TEMP_VIEW_PREFIX_RE] as const;

/**
 * Flag direct-MCP checklist lines that probe `{unexpected*: ...}`, `{unknown*: ...}`,
 * `{invalidParam*: ...}`, `{extraKey*: ...}`, or `{bogusKey*: ...}`
 * and assert `.strict()` or `VALIDATION_ERROR` without allowing stripped-key success.
 */
export function collectStrictDirectProbeDrift(
  files: readonly { name: string; text: string; lines?: readonly string[] }[],
): StaleCountHit[] {
  const hits: StaleCountHit[] = [];
  for (const file of files) {
    if (file.name.toLowerCase() === "readme.md") continue;
    const lines = file.lines ?? file.text.split(LINE_SPLIT_RE);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx] ?? "";
      const probeMatch = DIRECT_UNKNOWN_KEY_PROBE_RE.exec(line);
      if (probeMatch === null) continue;
      if (STRICT_EXPECTATION_RE.test(line) && !ALLOWS_STRIPPED_SUCCESS_RE.test(line)) {
        hits.push({ file: file.name, line: idx + 1, match: probeMatch[0] });
      }
    }
  }
  return hits;
}

/**
 * Line-level regex scan (does not inspect handler schemas for `.strict()`) that flags
 * Code Mode checklist lines probing `{unexpected*: ...}`, `{unknown*: ...}`,
 * `{invalidParam*: ...}`, `{extraKey*: ...}`, or `{bogusKey*: ...}` across both
 * 2-segment `pg.<group>.<method>({ ... })` and 1-segment `pg.<alias>({ ... })` calls
 * when the line expects `{success: true}`, `ignores extra/unknown keys`, or a
 * `relaxed ... schema` without also asserting `.strict()` or `VALIDATION_ERROR`.
 */
export function collectRelaxedCodeModeProbeDrift(
  files: readonly { name: string; text: string; lines?: readonly string[] }[],
): StaleCountHit[] {
  const hits: StaleCountHit[] = [];
  for (const file of files) {
    if (file.name.toLowerCase() === "readme.md") continue;
    const lines = file.lines ?? file.text.split(LINE_SPLIT_RE);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx] ?? "";
      const probeMatch = CODEMODE_UNKNOWN_KEY_PROBE_RE.exec(line);
      if (probeMatch === null) continue;
      if (RELAXED_CODEMODE_EXPECTATION_RE.test(line) && !STRICT_EXPECTATION_RE.test(line)) {
        hits.push({ file: file.name, line: idx + 1, match: probeMatch[0] });
      }
    }
  }
  return hits;
}

/**
 * Flag non-glob backticked `.md` refs (`<file>.md` or `../<suite>/<file>.md`,
 * skipping `KNOWN_NON_CHECKLIST_DOCS` only for slashless backticked refs) and
 * relative Markdown links (`](<file>.md[#<anchor>])` or
 * `](../<suite>/<file>.md[#<anchor>])`, stripping any `#<anchor>` fragment
 * before resolution) that do not resolve to an existing file in
 * `validSuiteFilePaths` relative to `suiteDir`. `<suite>` is restricted to the
 * three test suite directories.
 */
export function collectUnresolvedChecklistRefs(
  suiteDir: string,
  validSuiteFilePaths: ReadonlySet<string>,
  files: readonly { name: string; text: string; lines?: readonly string[] }[],
): StaleCountHit[] {
  const hits: StaleCountHit[] = [];
  const normalizedSuiteDir = suiteDir.replaceAll("\\", "/");
  for (const file of files) {
    const lines = file.lines ?? file.text.split(LINE_SPLIT_RE);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx] ?? "";
      CHECKLIST_FILE_REF_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = CHECKLIST_FILE_REF_RE.exec(line)) !== null) {
        const ref = match[1];
        if (ref === undefined) continue;
        if (!ref.includes("/") && KNOWN_NON_CHECKLIST_DOCS.has(ref.toLowerCase())) {
          continue;
        }
        const resolved = path.posix.normalize(`${normalizedSuiteDir}/${ref}`);
        if (!validSuiteFilePaths.has(resolved)) {
          hits.push({ file: file.name, line: idx + 1, match: ref });
        }
      }
      MARKDOWN_CHECKLIST_LINK_RE.lastIndex = 0;
      while ((match = MARKDOWN_CHECKLIST_LINK_RE.exec(line)) !== null) {
        const rawRef = match[1];
        if (rawRef === undefined) continue;
        const hashIdx = rawRef.indexOf("#");
        const ref = hashIdx === -1 ? rawRef : rawRef.slice(0, hashIdx);
        const resolved = path.posix.normalize(`${normalizedSuiteDir}/${ref}`);
        if (!validSuiteFilePaths.has(resolved)) {
          hits.push({ file: file.name, line: idx + 1, match: ref });
        }
      }
    }
  }
  return hits;
}

/**
 * Parse CLI arguments strictly; rejects blank paths, NUL bytes, missing flag
 * values, unknown flags, and unexpected positional arguments.
 */
export function parseCliArgs(argv: readonly string[]): ParsedVerifyArgs {
  let json = false;
  let outputPath: string | undefined;
  let endOfOptions = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.trim() === "" || arg.includes("\0")) {
      return { ok: false, error: 'Blank or NUL-containing argument is not allowed. Supported flags: "--json", "--output <path>".' };
    }
    if (!endOfOptions && arg === "--") { endOfOptions = true; continue; }
    if (endOfOptions) {
      return { ok: false, error: `Unexpected positional argument "${arg}". Supported flags: "--json", "--output <path>".` };
    }
    if (arg === "--json") { json = true; continue; }
    if (arg === "--output") {
      const next = argv[i + 1];
      if (next === undefined || next.trim() === "" || next.includes("\0")) {
        return { ok: false, error: 'Missing or invalid path after "--output".' };
      }
      outputPath = next;
      i++;
      continue;
    }
    return { ok: false, error: `Unknown argument "${arg}". Supported flags: "--json", "--output <path>".` };
  }

  return { ok: true, json, outputPath };
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

function canStartRegexLiteral(source: string, slashIdx: number): boolean {
  let j = slashIdx - 1;
  while (j >= 0 && /\s/.test(source[j] ?? "")) j--;
  if (j < 0) return true;
  const prev = source[j] ?? "";
  if ("=([,{;:?!&|^~*%<>".includes(prev)) return true;
  if (prev === "+" || prev === "-") {
    // Postfix `x++ / y` or `x-- / y` divides rather than starting a regex literal.
    return source[j - 1] !== prev;
  }
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = j;
    while (start > 0 && /[A-Za-z0-9_$]/.test(source[start - 1] ?? "")) start--;
    return REGEX_PREFIX_KEYWORDS.has(source.slice(start, j + 1));
  }
  return false;
}

function skipRegexLiteral(source: string, slashIdx: number): number {
  let i = slashIdx + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "\\" && i + 1 < source.length) {
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === "\r") return slashIdx + 1;
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      while (i < source.length && /[A-Za-z]/.test(source[i] ?? "")) i++;
      return i;
    }
    i++;
  }
  return slashIdx + 1;
}

/**
 * Strip single-line (`// ...`) and block (`/* ... *\/`) TypeScript comments in O(N)
 * using span slicing while preserving string/template literals (including nested `${...}`),
 * regex literals (`/.../`), and skipping escaped characters.
 */
export function stripTsComments(source: string): string {
  const parts: string[] = [];
  let segStart = 0;
  let i = 0;
  let failedRegexLineEnd = -1;
  let quote: "'" | '"' | null = null;
  let templateDepth = 0;
  const braceStack: number[] = [];

  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    if (quote !== null) {
      if (ch === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (templateDepth > 0 && braceStack.length === templateDepth - 1) {
      if (ch === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (ch === "`") {
        templateDepth--;
      } else if (ch === "$" && next === "{") {
        braceStack.push(0);
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "`") {
      templateDepth++;
      i++;
      continue;
    }
    if (braceStack.length > 0) {
      if (ch === "{") {
        braceStack[braceStack.length - 1] = (braceStack[braceStack.length - 1] ?? 0) + 1;
      } else if (ch === "}") {
        const depth = braceStack[braceStack.length - 1] ?? 0;
        if (depth === 0) braceStack.pop();
        else braceStack[braceStack.length - 1] = depth - 1;
      }
    }
    if (ch === "/" && next === "/") {
      parts.push(source.slice(segStart, i));
      const nl = source.indexOf("\n", i + 2);
      if (nl === -1) {
        segStart = source.length;
        break;
      }
      segStart = nl;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      parts.push(source.slice(segStart, i));
      const end = source.indexOf("*/", i + 2);
      if (end === -1) {
        segStart = source.length;
        break;
      }
      for (let j = i; j < end + 2; j++) {
        if (source[j] === "\n") parts.push("\n");
      }
      segStart = end + 2;
      i = end + 2;
      continue;
    }
    if (ch === "/" && i >= failedRegexLineEnd && canStartRegexLiteral(source, i)) {
      const nextIdx = skipRegexLiteral(source, i);
      if (nextIdx === i + 1) {
        const nl = source.indexOf("\n", i);
        failedRegexLineEnd = nl === -1 ? source.length : nl;
      }
      i = nextIdx;
      continue;
    }
    i++;
  }
  if (segStart < source.length) parts.push(source.slice(segStart));
  return parts.join("");
}

const TOOL_REF_HEADING_RE = /^##\s+([a-z][a-z0-9_-]*)\b/i;
const TOOL_REF_ROW_RE = /^\|\s*`(pg_[a-z0-9_]+)`\s*\|/;

/**
 * Collect canonical tool names declared as table rows (`| `pg_<name>` |`)
 * in `test-server/Tool-Reference.md` so prose cross-references cannot mask
 * deleted tool rows.
 */
export function collectToolReferenceRowTools(
  text: string,
  preSplitLines?: readonly string[],
): ReadonlySet<string> {
  const found = new Set<string>();
  for (const line of preSplitLines ?? text.split(LINE_SPLIT_RE)) {
    const tool = TOOL_REF_ROW_RE.exec(line)?.[1];
    if (tool !== undefined) {
      found.add(tool);
    }
  }
  return found;
}

/**
 * Scan `test-server/Tool-Reference.md` for duplicate or misgrouped tool rows
 * relative to the active `## <group>` heading and canonical `toolOwner` map.
 */
export function collectToolReferenceSectionDrift(
  text: string,
  toolOwner: ReadonlyMap<string, string>,
  preSplitLines?: readonly string[],
): string[] {
  const drift: string[] = [];
  const seen = new Set<string>();
  let currentSection: string | undefined;
  for (const line of preSplitLines ?? text.split(LINE_SPLIT_RE)) {
    const headingMatch = TOOL_REF_HEADING_RE.exec(line);
    if (headingMatch !== null) {
      currentSection = headingMatch[1]?.toLowerCase();
      continue;
    }
    const rowMatch = TOOL_REF_ROW_RE.exec(line);
    const tool = rowMatch?.[1];
    if (tool === undefined) continue;
    const sectionLabel = currentSection ?? "(no section)";
    if (seen.has(tool)) {
      drift.push(`duplicate ${tool} in ## ${sectionLabel}`);
      continue;
    }
    seen.add(tool);
    const owner = toolOwner.get(tool);
    if (owner !== undefined && currentSection !== owner.toLowerCase()) {
      drift.push(`misgrouped ${tool} in ## ${sectionLabel} (expected ${owner})`);
    }
  }
  return drift.sort();
}

function collectLinePrefixDrift(
  fileName: string,
  lineNumber: number,
  line: string,
  hits: StaleCountHit[],
): void {
  for (const re of TEMP_OBJECT_PREFIX_RES) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(line)) !== null) {
      if (match[1] !== undefined) {
        hits.push({ file: fileName, line: lineNumber, match: match[1] });
      }
    }
  }
}

/**
 * Flag non-`README.md` checklist lines calling `pg_create_schema`/`pg.schema.createSchema`
 * with a `temp_schema_*` name or `pg_create_view`/`pg.schema.createView` with a
 * `temp_view_*` name instead of the documented `test_schema_*` / `test_view_*` prefixes.
 */
export function collectTempObjectPrefixDrift(
  files: readonly { name: string; text: string; lines?: readonly string[] }[],
): StaleCountHit[] {
  const hits: StaleCountHit[] = [];
  for (const file of files) {
    if (file.name.toLowerCase() === "readme.md") continue;
    const lines = file.lines ?? file.text.split(LINE_SPLIT_RE);
    for (let idx = 0; idx < lines.length; idx++) {
      collectLinePrefixDrift(file.name, idx + 1, lines[idx] ?? "", hits);
    }
  }
  return hits;
}
