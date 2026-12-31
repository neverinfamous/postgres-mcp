/**
 * postgres-mcp - SSoT Checklist & Stale-Count Checks
 *
 * [INTENT]: Native-Node TypeScript type-stripping compatible helper module containing
 * checklist slicing (`sliceChecklistBody`), stale-count scanning (`collectStaleCounts`),
 * source wrapper verification (`verifyWrapperDefinitionsInSource`), unknown-tool scanning
 * (`collectUnknownDocTools`, `collectUnknownToolInvocations`), direct-call scanning
 * in Code Mode suites (`collectDirectToolInvocations`), and per-group checklist
 * filename resolution (`extractChecklistGroup`). Re-exports probe-drift and CLI helpers
 * from `./verify-ssot-probes.ts` and wrapper constants from `./verify-ssot-wrappers.ts`.
 * [BOUNDARY]: No enums or parameter properties (runs directly under `node`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { META_GROUPS, TOOL_GROUPS } from "../src/filtering/tool-constants.ts";
import { isMissingPathErr, readRegularFileNoFollow } from "./verify-ssot-io.ts";
import { stripTsComments } from "./verify-ssot-probes.ts";
import {
  CROSS_GROUP_WRAPPERS,
  HAND_WIRED_GROUP_METHODS,
} from "./verify-ssot-wrappers.ts";
import type { ExpectedSsotCounts, StaleCountHit } from "./verify-ssot-types.ts";
export type { ExpectedSsotCounts } from "./verify-ssot-types.ts";
export {
  collectRelaxedCodeModeProbeDrift,
  collectStrictDirectProbeDrift,
  parseCliArgs,
} from "./verify-ssot-probes.ts";
export {
  CROSS_GROUP_WRAPPERS,
  HAND_WIRED_GROUP_METHODS,
} from "./verify-ssot-wrappers.ts";

const DEFAULT_TOTAL_TOOLS = Object.values(TOOL_GROUPS).reduce((sum, list) => sum + list.length, 0);
const DEFAULT_TOTAL_GROUPS = Object.keys(TOOL_GROUPS).length;
const DEFAULT_TOTAL_META_GROUPS = Object.keys(META_GROUPS).length;

const PG_PREFIX_RE = /^pg_/;
const HYPHEN_RE = /-/g;
const SNAKE_CAMEL_RE = /_([a-z])/g;
const PG_TOOL_TOKEN_RE = /\bpg_[a-z0-9_]+\b/g;
const PG_CODEMODE_CALL_RE = /\bpg\.([a-z0-9_-]+)\.([a-zA-Z0-9_]+)\s*\(/g;
const PG_TOP_LEVEL_CALL_RE = /\bpg\.([a-zA-Z0-9_]+)\s*\(/g;
const LINE_SPLIT_RE = /\r?\n/;
const COUNT_MENTION_RE =
  /\b(\d+)[`*]*[\s-]+(?:(tools|specialized|tool(?!\s+groups?\b))|((?:tool\s+)?groups)|(meta-?groups)|(prompts)|(resources)|(baseline\s+test_\*\s+tables)|(checklists))\b/gi;
// [INVARIANT]: Allows `exp.groups - 1` (28) and `exp.totalTools - 1` (319) only in explicit non-codemode/`pg.help()` contexts.
const NON_CODEMODE_GROUPS_CONTEXT_RE =
  /\b(?:underlying|non-codemode|groups\s+above|excluding\s+codemode|outside\s+codemode)\b|pg\.help\(\)/i;
const GROUP_COUNT_RE =
  /^(?:#+\s+([a-z][a-z0-9_-]*)\s+(?:(?:Tool\s+Group|Group\s+Tools|Group-Specific\s+Testing|Group)\s+)?|([a-z][a-z0-9_-]*)\s+(?:Tool\s+Group|Group\s+Tools|Group-Specific\s+Testing|Group)\s+)\((\d+)\s*(?:tools?\b|\+\s*1\b)/i;
const TABLE_GROUP_COUNT_RE = /(?<![a-z0-9_-])([a-z][a-z0-9_-]*)\s*\((\d+)\s+tools?\)/gi;
const PIPE_TABLE_GROUP_COUNT_RE =
  /^\|\s*`?([a-z][a-z0-9_-]*)`?\s*\|\s*(\d+)(?:\s*\+\s*1)?\s*\|/i;
const TOOL_GROUP_COUNTS: ReadonlyMap<string, number> = new Map(
  Object.entries(TOOL_GROUPS).map(([g, tools]) => [g.toLowerCase(), tools.length]),
);
const DOC_TOOL_ROW_RE = /^\|\s*`(pg_[a-z0-9_]+)`\s*\|/gm;
const DIRECT_CHECKLIST_CALL_RE = /\b(pg_[a-z0-9_]+)\s*\(/g;
const CREATE_TEST_TABLE_RE = /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(test_[a-z0-9_]+)\b/gim;
const QUARTER_PARTITION_SUFFIX_RE = /_\d{4}_q\d$/i;
const METHOD_ASSIGNMENT_RE = /\b((?:this\.)?[a-zA-Z0-9_]+)\s*\[\s*["']([a-zA-Z0-9_]+)["']\s*\]\s*=/g;
const DIRECT_PROSE_TOOL_REF_RE =
  /(?:^|[\s(])(?:via|run|call|use|using|execute|invoke|cleanup:)\s+`(pg_[a-z0-9_]+)`/gi;
export const PG_SQL_BUILTIN_CALLS: ReadonlySet<string> = new Set([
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

// [INVARIANT]: Fails closed (returns `""`) when no checklist marker is found so header-only files cannot mask missing tools.
export function sliceChecklistBody(text: string): string {
  const markers = [
    "**Checklist:**",
    "**Checklist**",
    "### Category",
    "#### Deterministic Checklist",
    "> **Instructions**:",
    "Execute exclusively in Code Mode",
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
 * Collect unknown/renamed `pg_<name>(...)` calls in checklist bodies (object, zero-arg,
 * or scalar/variable arguments), skipping PostgreSQL SQL built-ins via `PG_SQL_BUILTIN_CALLS`.
 */
export function collectUnknownToolInvocations(
  text: string,
  allTools: ReadonlySet<string>,
): string[] {
  const unknown = new Set<string>();
  DIRECT_CHECKLIST_CALL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DIRECT_CHECKLIST_CALL_RE.exec(text)) !== null) {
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
 * references matching `DIRECT_PROSE_TOOL_REF_RE` (`via`/`run`/`call`/`use`/`using`/`execute`/`invoke`/`cleanup:` `` `pg_<name>` ``)
 * inside Code Mode checklist bodies (excluding `pg_execute_code` and PostgreSQL
 * SQL built-in calls with scalar arguments, while still flagging direct MCP calls
 * such as `pg_database_size()` / `pg_database_size({ ... })` and prose tool refs).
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
    if (tool === undefined || tool === "pg_execute_code" || !allTools.has(tool)) {
      continue;
    }
    if (!PG_SQL_BUILTIN_CALLS.has(tool)) {
      direct.add(tool);
      continue;
    }
    let idx = match.index + match[0].length;
    while (idx < text.length && /\s/.test(text[idx] ?? "")) {
      idx++;
    }
    const nextChar = text[idx];
    if (nextChar === "{" || nextChar === ")") {
      direct.add(tool);
    }
  }
  DIRECT_PROSE_TOOL_REF_RE.lastIndex = 0;
  while ((match = DIRECT_PROSE_TOOL_REF_RE.exec(text)) !== null) {
    const tool = match[1];
    if (tool !== undefined && tool !== "pg_execute_code" && allTools.has(tool)) {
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
    return n >= 100 && n <= 999 && n !== exp.totalTools && !(n === exp.totalTools - 1 && NON_CODEMODE_GROUPS_CONTEXT_RE.test(line));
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

export function countBaselineTables(rootDir: string): number | undefined {
  const testServerDir = path.join(rootDir, "test-server");
  try {
    const dirStat = fs.lstatSync(testServerDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
  } catch (err: unknown) {
    if (isMissingPathErr(err)) return undefined;
    throw err;
  }
  const seedSql = readRegularFileNoFollow(path.join(testServerDir, "test-database.sql"));
  if (seedSql === undefined) return undefined;
  const names = new Set<string>();
  CREATE_TEST_TABLE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CREATE_TEST_TABLE_RE.exec(seedSql)) !== null) {
    const tbl = m[1];
    if (tbl !== undefined && !QUARTER_PARTITION_SUFFIX_RE.test(tbl)) {
      names.add(tbl.toLowerCase());
    }
  }
  return names.size > 0 ? names.size : undefined;
}

function collectMethodAssignments(source: string): Set<string> {
  const found = new Set<string>();
  const stripped = stripTsComments(source);
  METHOD_ASSIGNMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = METHOD_ASSIGNMENT_RE.exec(stripped)) !== null) {
    const target = match[1];
    const method = match[2];
    if (target !== undefined && method !== undefined) {
      found.add(`${target}:${method}`);
    }
  }
  return found;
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
    const assignments = collectMethodAssignments(apiIndex);
    for (const wrappers of Object.values(CROSS_GROUP_WRAPPERS)) {
      for (const w of wrappers) {
        if (!assignments.has(`this.${w.group}:${w.method}`)) {
          issues.push(`cross-group wrapper missing in api/index.ts: ${w.group}.${w.method}`);
        }
      }
    }
  }
  const groupApi = readReq("src/codemode/api/group-api.ts");
  const perfWrappers = readReq("src/codemode/api/performance-wrappers.ts");
  const groupApiAssignments = groupApi !== null ? collectMethodAssignments(groupApi) : null;
  const perfAssignments = perfWrappers !== null ? collectMethodAssignments(perfWrappers) : null;
  for (const [group, methods] of Object.entries(HAND_WIRED_GROUP_METHODS)) {
    const assignments = group === "performance" ? perfAssignments : groupApiAssignments;
    if (assignments === null) continue;
    for (const method of methods) {
      if (!assignments.has(`api:${method}`)) {
        issues.push(`hand-wired method missing in api/${group === "performance" ? "performance-wrappers" : "group-api"}.ts: ${group}.${method}`);
      }
    }
  }
  let postApiStat: fs.BigIntStats;
  try {
    postApiStat = fs.lstatSync(apiDir, { bigint: true });
  } catch (err: unknown) {
    if (isMissingPathErr(err)) {
      issues.push("wrapper source directory changed during read: src/codemode/api");
      return issues;
    }
    throw err;
  }
  if (postApiStat.isSymbolicLink() || !postApiStat.isDirectory() || (postApiStat.ino !== 0n && (apiDirStat.dev !== postApiStat.dev || apiDirStat.ino !== postApiStat.ino))) {
    issues.push("wrapper source directory changed during read: src/codemode/api");
  }
  return issues;
}

export function collectToolTokens(text: string): Set<string> {
  const tools = new Set<string>();
  PG_TOOL_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PG_TOOL_TOKEN_RE.exec(text)) !== null) tools.add(m[0]);
  return tools;
}

export function collectTokens(text: string): { tools: Set<string>; directCalls: Set<string>; calls: Set<string>; topLevelCalls: Set<string> } {
  const tools = collectToolTokens(text);
  const directCalls = new Set<string>();
  DIRECT_CHECKLIST_CALL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DIRECT_CHECKLIST_CALL_RE.exec(text)) !== null) {
    const tool = m[1];
    if (tool !== undefined) directCalls.add(tool);
  }
  const calls = new Set<string>();
  PG_CODEMODE_CALL_RE.lastIndex = 0;
  while ((m = PG_CODEMODE_CALL_RE.exec(text)) !== null) {
    calls.add(`${m[1]}.${m[2]}`);
  }
  const topLevelCalls = new Set<string>();
  PG_TOP_LEVEL_CALL_RE.lastIndex = 0;
  while ((m = PG_TOP_LEVEL_CALL_RE.exec(text)) !== null) {
    const fn = m[1];
    if (fn !== undefined) topLevelCalls.add(fn);
  }
  return { tools, directCalls, calls, topLevelCalls };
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
