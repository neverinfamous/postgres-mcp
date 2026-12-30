/**
 * postgres-mcp - SSoT Probe-Drift & CLI Argument Helpers
 *
 * [INTENT]: Native-Node TypeScript type-stripping compatible helper module containing
 * strict direct-probe drift detection (`collectStrictDirectProbeDrift`), relaxed
 * Code Mode probe drift detection (`collectRelaxedCodeModeProbeDrift`), and strict
 * CLI argument parsing (`parseCliArgs`) extracted from `verify-ssot-checks.ts`, plus
 * unresolved checklist file-reference detection (`collectUnresolvedChecklistRefs`).
 * [BOUNDARY]: No enums or parameter properties (runs directly under `node`).
 */

import * as path from "node:path";
import type { ParsedVerifyArgs, StaleCountHit } from "./verify-ssot-types.ts";

const LINE_SPLIT_RE = /\r?\n/;
const CHECKLIST_FILE_REF_RE =
  /`((?:\.\.\/(?:test-tool-groups|test-tool-groups-codemode|test-advanced)\/)?(?:test-tool-group(?:-codemode)?|test-tools-advanced)-[a-z0-9-]+\.md)`/g;
const MARKDOWN_CHECKLIST_LINK_RE =
  /\]\((\.\.\/(?:test-tool-groups|test-tool-groups-codemode|test-advanced)\/[a-z0-9_-]+\.md(?:#[a-z0-9_-]+)?)\)/gi;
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
 * Flag backtick checklist file references (`test-tool-group-*.md`,
 * `test-tool-group-codemode-*.md`, `test-tools-advanced-*.md`, with optional
 * sibling `../<suite>/` prefix) and relative Markdown sibling links
 * (`](../<suite>/<file>.md[#<anchor>])`, stripping any `#<anchor>` fragment
 * before resolution) that do not resolve to an existing file in
 * `validSuiteFilePaths` relative to `suiteDir`.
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
