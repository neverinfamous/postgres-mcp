/**
 * postgres-mcp - SSoT Checklist & Stale-Count Checks
 *
 * [INTENT]: Native-Node TypeScript type-stripping compatible helper module containing
 * checklist slicing (`sliceChecklistBody`), stale-count scanning (`collectStaleCounts`),
 * strict direct-probe drift detection (`collectStrictDirectProbeDrift`), relaxed
 * Code Mode probe drift detection (`collectRelaxedCodeModeProbeDrift`), source wrapper
 * verification (`verifyWrapperDefinitionsInSource`), unknown-tool scanning
 * (`collectUnknownDocTools`, `collectUnknownToolInvocations`), direct-call scanning
 * in Code Mode suites (`collectDirectToolInvocations`), and per-group checklist
 * filename resolution (`extractChecklistGroup`).
 * [BOUNDARY]: No enums or parameter properties (runs directly under `node`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { META_GROUPS, TOOL_GROUPS } from "../src/filtering/tool-constants.ts";
import { isMissingPathErr, readRegularFileNoFollow } from "./verify-ssot-io.ts";
import type { ParsedVerifyArgs, StaleCountHit } from "./verify-ssot.ts";

export interface ExpectedSsotCounts {
  totalTools?: number;
  groups?: number;
  metaGroups?: number;
  prompts?: number;
  resources?: number;
  baselineTables?: number;
  checklists?: number;
}

const DEFAULT_TOTAL_TOOLS = Object.values(TOOL_GROUPS).reduce((sum, list) => sum + list.length, 0);
const DEFAULT_TOTAL_GROUPS = Object.keys(TOOL_GROUPS).length;
const DEFAULT_TOTAL_META_GROUPS = Object.keys(META_GROUPS).length;

const PG_PREFIX_RE = /^pg_/;
const HYPHEN_RE = /-/g;
const SNAKE_CAMEL_RE = /_([a-z])/g;
const PG_TOOL_TOKEN_RE = /\bpg_[a-z0-9_]+\b/g;
const PG_CODEMODE_CALL_RE = /\bpg\.([a-z0-9_-]+)\.([a-zA-Z0-9_]+)\b/g;
const PG_TOP_LEVEL_CALL_RE = /\bpg\.([a-zA-Z0-9_]+)\s*\(/g;
const LINE_SPLIT_RE = /\r?\n/;
const COUNT_MENTION_RE =
  /\b(\d+)\s+(?:(tools|specialized)|((?:tool\s+)?groups)|(meta-?groups)|(prompts)|(resources)|(baseline\s+test_\*\s+tables)|(checklists))\b/gi;
// [INVARIANT]: Allows `exp.groups - 1` (28) and `exp.totalTools - 1` (319) only in explicit non-codemode/`pg.help()` contexts.
const NON_CODEMODE_GROUPS_CONTEXT_RE =
  /\b(?:underlying|non-codemode|groups\s+above|excluding\s+codemode|outside\s+codemode)\b|pg\.help\(\)/i;
const GROUP_COUNT_RE =
  /^(?:#+\s+([a-z][a-z0-9_-]*)\s+(?:(?:Tool\s+Group|Group\s+Tools|Group-Specific\s+Testing|Group)\s+)?|([a-z][a-z0-9_-]*)\s+(?:Tool\s+Group|Group\s+Tools|Group-Specific\s+Testing|Group)\s+)\((\d+)\s*(?:tools?\b|\+\s*1\b)/i;
const TABLE_GROUP_COUNT_RE = /(?<![a-z0-9_-])([a-z][a-z0-9_-]*)\s*\((\d+)\s+tools?\)/gi;
const PIPE_TABLE_GROUP_COUNT_RE =
  /^\|\s*([a-z][a-z0-9_-]*)\s*\|\s*(\d+)(?:\s*\+\s*1)?\s*\|/i;
const TOOL_GROUP_COUNTS: ReadonlyMap<string, number> = new Map(
  Object.entries(TOOL_GROUPS).map(([g, tools]) => [g.toLowerCase(), tools.length]),
);
const DIRECT_UNKNOWN_KEY_PROBE_RE =
  /\bpg_[a-z0-9_]+\(\s*\{[^}]{0,256}\b(?:unexpected|unknown|invalidParam|extraKey|bogusKey)[a-zA-Z0-9_]*\s*:/;
const STRICT_EXPECTATION_RE =
  /\.strict\(\)|code:\s*"VALIDATION_ERROR"|structured\s+`?VALIDATION_ERROR`?/;
const ALLOWS_STRIPPED_SUCCESS_RE =
  /\{\s*success:\s*true\s*\}|valid defaults|clean handling|ignores extra keys/i;
const CODEMODE_UNKNOWN_KEY_PROBE_RE =
  /\bpg\.[a-z0-9_-]+\.[a-zA-Z0-9_]+\(\s*\{[^}]{0,256}\b(?:unexpected|unknown|invalidParam|extraKey|bogusKey)[a-zA-Z0-9_]*\s*:/;
const RELAXED_CODEMODE_EXPECTATION_RE =
  /\{\s*success:\s*true\s*\}|ignores (?:extra|unknown) keys|relaxed\b[^.\n]{0,40}schema/i;
const DOC_TOOL_ROW_RE = /^\|\s*`(pg_[a-z0-9_]+)`\s*\|/gm;
const OBJECT_CALL_TOOL_RE = /\b(pg_[a-z0-9_]+)\s*\(\s*(?:\{|\))/g;
const DIRECT_CHECKLIST_CALL_RE = /\b(pg_[a-z0-9_]+)\s*\(/g;
const DIRECT_PROSE_TOOL_REF_RE = /(?:^|[\s(])(?:via|run|call|use|cleanup:)\s+`(pg_[a-z0-9_]+)`/gi;
const PG_SQL_BUILTIN_CALLS: ReadonlySet<string> = new Set([
  "pg_backend_pid",
  "pg_blocking_pids",
  "pg_current_wal_lsn",
  "pg_database_size",
  "pg_get_expr",
  "pg_get_indexdef",
  "pg_get_viewdef",
  "pg_is_in_recovery",
  "pg_postmaster_start_time",
  "pg_relation_size",
  "pg_sleep",
  "pg_stat_get_backend_pid",
  "pg_table_size",
  "pg_total_relation_size",
  "pg_typeof",
  "pg_walfile_name",
]);
const CHECKLIST_GROUP_FILE_RE =
  /^test-(?:tool-group-(?:codemode-)?|tools-advanced-)([a-z0-9_-]+?)(?:-part\d+)?\.md$/i;

// [INVARIANT]: Intentional cross-group delegation wrappers exposed on `PgApi` in `src/codemode/api/index.ts`.
export const CROSS_GROUP_WRAPPERS: Readonly<Record<string, readonly { group: string; method: string }[]>> = {
  pg_replication_status: [{ group: "monitoring", method: "replicationStatus" }],
  pg_recovery_status: [{ group: "monitoring", method: "recoveryStatus" }],
};

// [INVARIANT]: Intentional hand-wired helper methods exposed on `PgApi` groups in `src/codemode/api/group-api.ts` (`text`) and `src/codemode/api/performance-wrappers.ts` (`performance`).
export const HAND_WIRED_GROUP_METHODS: Readonly<Record<string, readonly string[]>> = {
  text: ["soundex", "metaphone"],
  performance: ["blockingQueries", "longRunningQueries", "runningQueries", "analyzeTable"],
};

// [INVARIANT]: Fails closed (returns `""`) when no checklist marker is found so header-only files cannot mask missing tools.
export function sliceChecklistBody(text: string): string {
  const markers = [
    "**Checklist:**",
    "**Checklist**",
    "### Category",
    "#### Deterministic Checklist",
    "> **Instructions**:",
  ];
  let earliest = -1;
  for (const marker of markers) {
    const idx = text.indexOf(marker);
    if (idx !== -1 && (earliest === -1 || idx < earliest)) earliest = idx;
  }
  return earliest === -1 ? "" : text.slice(earliest);
}

/**
 * Extract the canonical tool-group name from a checklist filename such as
 * `test-tool-group-core-part1.md`, `test-tool-group-codemode-admin.md`, or
 * `test-tools-advanced-admin.md`.
 */
export function extractChecklistGroup(fileName: string): string | undefined {
  const match = CHECKLIST_GROUP_FILE_RE.exec(fileName);
  return match?.[1]?.toLowerCase();
}

/**
 * Collect unknown/renamed ``| `pg_<name>` |`` rows in Tool-Reference docs.
 */
export function collectUnknownDocTools(
  text: string,
  allTools: ReadonlySet<string>,
): string[] {
  const unknown = new Set<string>();
  DOC_TOOL_ROW_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DOC_TOOL_ROW_RE.exec(text)) !== null) {
    const tool = match[1];
    if (tool !== undefined && !allTools.has(tool)) {
      unknown.add(tool);
    }
  }
  return [...unknown].sort();
}

/**
 * Collect unknown/renamed `pg_<name>({ ... })` or zero-arg `pg_<name>()` calls in
 * checklist bodies, skipping PostgreSQL SQL built-ins via `PG_SQL_BUILTIN_CALLS`.
 */
export function collectUnknownToolInvocations(
  text: string,
  allTools: ReadonlySet<string>,
): string[] {
  const unknown = new Set<string>();
  OBJECT_CALL_TOOL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = OBJECT_CALL_TOOL_RE.exec(text)) !== null) {
    const tool = match[1];
    if (
      tool !== undefined &&
      !allTools.has(tool) &&
      !PG_SQL_BUILTIN_CALLS.has(tool)
    ) {
      unknown.add(tool);
    }
  }
  return [...unknown].sort();
}

/**
 * Collect direct MCP `pg_<name>(...)` invocations and imperative prose backtick
 * references matching `DIRECT_PROSE_TOOL_REF_RE` (`via`/`run`/`call`/`use`/`cleanup:` `` `pg_<name>` ``)
 * inside Code Mode checklist bodies (excluding `pg_execute_code` and PostgreSQL SQL built-in functions).
 */
export function collectDirectToolInvocations(
  text: string,
  allTools: ReadonlySet<string>,
): string[] {
  const direct = new Set<string>();
  DIRECT_CHECKLIST_CALL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DIRECT_CHECKLIST_CALL_RE.exec(text)) !== null) {
    const tool = match[1];
    if (
      tool !== undefined &&
      tool !== "pg_execute_code" &&
      allTools.has(tool) &&
      !PG_SQL_BUILTIN_CALLS.has(tool)
    ) {
      direct.add(tool);
    }
  }
  DIRECT_PROSE_TOOL_REF_RE.lastIndex = 0;
  while ((match = DIRECT_PROSE_TOOL_REF_RE.exec(text)) !== null) {
    const tool = match[1];
    if (
      tool !== undefined &&
      tool !== "pg_execute_code" &&
      allTools.has(tool) &&
      !PG_SQL_BUILTIN_CALLS.has(tool)
    ) {
      direct.add(tool);
    }
  }
  return [...direct].sort();
}

function isStaleCountMatch(
  match: RegExpExecArray,
  exp: Required<ExpectedSsotCounts>,
  line: string,
): boolean {
  const n = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isSafeInteger(n)) return false;
  if (match[2] !== undefined) {
    return n >= 100 && n <= 499 && n !== exp.totalTools && !(n === exp.totalTools - 1 && NON_CODEMODE_GROUPS_CONTEXT_RE.test(line));
  }
  if (match[3] !== undefined) {
    if (n === exp.groups - 1 && NON_CODEMODE_GROUPS_CONTEXT_RE.test(line)) {
      return false;
    }
    return n >= 20 && n <= 40 && n !== exp.groups;
  }
  if (match[4] !== undefined) return n >= 10 && n <= 25 && n !== exp.metaGroups;
  if (match[5] !== undefined) return n >= 20 && n <= 35 && n !== exp.prompts;
  if (match[6] !== undefined) return n >= 20 && n <= 40 && n !== exp.resources;
  if (match[7] !== undefined) return n >= 10 && n <= 30 && n !== exp.baselineTables;
  if (match[8] !== undefined) return n >= 25 && n <= 45 && n !== exp.checklists;
  return false;
}

function collectStaleCountsInLine(
  fileName: string,
  lineNumber: number,
  line: string,
  hits: StaleCountHit[],
  exp: Required<ExpectedSsotCounts>,
): void {
  COUNT_MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = COUNT_MENTION_RE.exec(line)) !== null) {
    if (isStaleCountMatch(match, exp, line)) {
      hits.push({ file: fileName, line: lineNumber, match: match[0] });
    }
  }
  const hdr = GROUP_COUNT_RE.exec(line);
  const groupName = hdr?.[1] ?? hdr?.[2];
  const countStr = hdr?.[3];
  const hdrExpected =
    groupName !== undefined ? TOOL_GROUP_COUNTS.get(groupName.toLowerCase()) : undefined;
  if (hdrExpected !== undefined && groupName !== undefined && countStr !== undefined) {
    const actual = Number.parseInt(countStr, 10);
    if (actual !== hdrExpected) {
      hits.push({
        file: fileName,
        line: lineNumber,
        match: `${groupName} (${String(actual)} != ${String(hdrExpected)} tools)`,
      });
    }
    return;
  }
  const pipeMatch = PIPE_TABLE_GROUP_COUNT_RE.exec(line);
  if (pipeMatch !== null) {
    const gName = pipeMatch[1];
    const tCountStr = pipeMatch[2];
    if (gName !== undefined && tCountStr !== undefined) {
      const expected = TOOL_GROUP_COUNTS.get(gName.toLowerCase());
      if (expected !== undefined) {
        const actual = Number.parseInt(tCountStr, 10);
        if (actual !== expected) {
          hits.push({
            file: fileName,
            line: lineNumber,
            match: `${gName} (${String(actual)} != ${String(expected)} tools)`,
          });
        }
        return;
      }
    }
  }
  TABLE_GROUP_COUNT_RE.lastIndex = 0;
  let tm: RegExpExecArray | null;
  while ((tm = TABLE_GROUP_COUNT_RE.exec(line)) !== null) {
    const gName = tm[1];
    const tCountStr = tm[2];
    if (gName === undefined || tCountStr === undefined) continue;
    const expected = TOOL_GROUP_COUNTS.get(gName.toLowerCase());
    const actual = Number.parseInt(tCountStr, 10);
    if (expected !== undefined && actual !== expected) {
      hits.push({
        file: fileName,
        line: lineNumber,
        match: `${gName} (${String(actual)} != ${String(expected)} tools)`,
      });
    }
  }
}

export function collectStaleCounts(
  files: readonly { name: string; text: string; lines?: readonly string[] }[],
  expected?: ExpectedSsotCounts,
): StaleCountHit[] {
  const exp: Required<ExpectedSsotCounts> = {
    totalTools: expected?.totalTools ?? DEFAULT_TOTAL_TOOLS,
    groups: expected?.groups ?? DEFAULT_TOTAL_GROUPS,
    metaGroups: expected?.metaGroups ?? DEFAULT_TOTAL_META_GROUPS,
    prompts: expected?.prompts ?? 25,
    resources: expected?.resources ?? 27,
    baselineTables: expected?.baselineTables ?? 18,
    checklists: expected?.checklists ?? 34,
  };
  const hits: StaleCountHit[] = [];
  for (const file of files) {
    const lines = file.lines ?? file.text.split(LINE_SPLIT_RE);
    for (let idx = 0; idx < lines.length; idx++) {
      collectStaleCountsInLine(file.name, idx + 1, lines[idx] ?? "", hits, exp);
    }
  }
  return hits;
}

/**
 * Verify hardcoded `CROSS_GROUP_WRAPPERS` and `HAND_WIRED_GROUP_METHODS`
 * remain assigned in `src/codemode/api/{index,group-api,performance-wrappers}.ts`.
 * [BOUNDARY]: Reports missing source files explicitly when `src/codemode/api` exists;
 * skips cleanly for minimal synthetic `rootDir` fixtures that omit `src/codemode/api`.
 */
export function verifyWrapperDefinitionsInSource(rootDir: string): string[] {
  const issues: string[] = [];
  const apiDir = path.join(rootDir, "src/codemode/api");
  let apiDirStat: fs.BigIntStats;
  try {
    for (const rel of ["src", "src/codemode"]) {
      const anc = fs.lstatSync(path.join(rootDir, rel));
      if (anc.isSymbolicLink() || !anc.isDirectory()) return [`wrapper source directory is a symlink or non-directory: ${rel}`];
    }
    apiDirStat = fs.lstatSync(apiDir, { bigint: true });
    if (apiDirStat.isSymbolicLink() || !apiDirStat.isDirectory()) return ["wrapper source directory is a symlink or non-directory: src/codemode/api"];
  } catch (err: unknown) {
    if (isMissingPathErr(err)) return issues;
    throw err;
  }
  const readReq = (rel: string): string | null => {
    const content = readRegularFileNoFollow(path.join(rootDir, rel));
    if (content === undefined) {
      issues.push(`wrapper source file missing: ${rel}`);
      return null;
    }
    return content;
  };
  const apiIndex = readReq("src/codemode/api/index.ts");
  if (apiIndex !== null) {
    for (const wrappers of Object.values(CROSS_GROUP_WRAPPERS)) {
      for (const w of wrappers) {
        if (!apiIndex.includes(`this.${w.group}["${w.method}"] =`)) {
          issues.push(`cross-group wrapper missing in api/index.ts: ${w.group}.${w.method}`);
        }
      }
    }
  }
  const groupApi = readReq("src/codemode/api/group-api.ts");
  const perfWrappers = readReq("src/codemode/api/performance-wrappers.ts");
  for (const [group, methods] of Object.entries(HAND_WIRED_GROUP_METHODS)) {
    const src = group === "performance" ? perfWrappers : groupApi;
    if (src === null) continue;
    for (const method of methods) {
      if (!src.includes(`api["${method}"] =`)) {
        issues.push(`hand-wired method missing in api/${group === "performance" ? "performance-wrappers" : "group-api"}.ts: ${group}.${method}`);
      }
    }
  }
  const postApiStat = fs.lstatSync(apiDir, { bigint: true });
  if (postApiStat.isSymbolicLink() || !postApiStat.isDirectory() || (postApiStat.ino !== 0n && (apiDirStat.dev !== postApiStat.dev || apiDirStat.ino !== postApiStat.ino))) {
    issues.push("wrapper source directory changed during read: src/codemode/api");
  }
  return issues;
}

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
 * `{invalidParam*: ...}`, `{extraKey*: ...}`, or `{bogusKey*: ...}` when the line
 * expects `{success: true}`, `ignores extra/unknown keys`, or a `relaxed ... schema`
 * without also asserting `.strict()` or `VALIDATION_ERROR`.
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

export function collectToolTokens(text: string): Set<string> {
  const tools = new Set<string>();
  PG_TOOL_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PG_TOOL_TOKEN_RE.exec(text)) !== null) tools.add(m[0]);
  return tools;
}

export function collectTokens(text: string): { tools: Set<string>; calls: Set<string>; topLevelCalls: Set<string> } {
  const tools = collectToolTokens(text);
  const calls = new Set<string>();
  PG_CODEMODE_CALL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PG_CODEMODE_CALL_RE.exec(text)) !== null) {
    calls.add(`${m[1]}.${m[2]}`);
  }
  const topLevelCalls = new Set<string>();
  PG_TOP_LEVEL_CALL_RE.lastIndex = 0;
  while ((m = PG_TOP_LEVEL_CALL_RE.exec(text)) !== null) {
    const fn = m[1];
    if (fn !== undefined) topLevelCalls.add(fn);
  }
  return { tools, calls, topLevelCalls };
}

/**
 * Convert canonical `pg_*` tool name to its camelCase Code Mode method name.
 * Mirrors `toolNameToMethodName` in `src/codemode/api/group-api.ts`.
 */
export function toolNameToMethodName(toolName: string, groupName: string): string {
  let name = toolName.replace(PG_PREFIX_RE, "");
  const groupPrefix = groupName.replace(HYPHEN_RE, "_") + "_";
  if (name.startsWith(groupPrefix)) name = name.substring(groupPrefix.length);
  return name.replace(SNAKE_CAMEL_RE, (_, letter: string) => letter.toUpperCase());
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
