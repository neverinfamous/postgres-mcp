/**
 * postgres-mcp - SSoT Parity Verifier
 *
 * [INTENT]: Native-Node TypeScript verifier (non-mutating unless `--output`
 * is passed) comparing live `TOOL_GROUPS`, alias registries, and `GROUP_EXAMPLES`
 * against hand-maintained checklists in `test-server/test-{tool-groups,tool-groups-codemode,advanced}/`
 * and reference docs (`test-server/README.md`, `Tool-Reference.md`, `test-preflight.md`, `code-map.md`).
 * Prompts and resources are only regex-inventoried from source files (verifying their paths exist).
 * Excludes suite `README.md` files from checklist token scanning (stale-count checked only);
 * slices from checklist markers for `test-tool-groups/` and `test-tool-groups-codemode/`,
 * while scanning full file text for `test-advanced/`.
 * Rejects `pg.<group>.<method>()` and 1-segment top-level `pg.<alias>()` Code Mode syntax in
 * `test-tool-groups/`, flags strict unknown-key direct-MCP probe drift (`collectStrictDirectProbeDrift`
 * / `strictDirectProbes`) in non-`README.md` `test-tool-groups/` checklists, enforces equal non-zero
 * file counts across all suite directories, validates
 * 1-segment `pg.<alias>()` calls against `TOP_LEVEL_ALIASES` (plus `pg.help()`), and resolves
 * `pg.<group>.<canonical|alias>()` (plus `pg.<group>.help()`, `HAND_WIRED_GROUP_METHODS` via
 * `wrappersByGroup`, and intentional `PgApi` cross-group delegation wrappers) in both
 * `test-tool-groups-codemode/` and `test-advanced/` so shorthand Code Mode calls never trigger
 * false-positive missing-tool counts.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_GROUPS, META_GROUPS } from "../src/filtering/tool-constants.ts";
import {
  CROSS_GROUP_WRAPPERS,
  collectStaleCounts,
  collectStrictDirectProbeDrift,
  collectWrapperMethodsByGroup,
  formatSsotMarkdown,
  scanRegexMatchesInDir,
  scanResources,
  sliceChecklistBody,
  validateAliases,
  validateGroupExamples,
  verifyWrapperDefinitionsInSource,
  writeReportSafely,
} from "./verify-ssot-io.ts";

export { formatSsotMarkdown } from "./verify-ssot-io.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, "..");

const PG_PREFIX_RE = /^pg_/;
const HYPHEN_RE = /-/g;
const SNAKE_CAMEL_RE = /_([a-z])/g;
const PG_TOOL_TOKEN_RE = /\bpg_[a-z0-9_]+\b/g;
const PG_CODEMODE_CALL_RE = /\bpg\.([a-z0-9_-]+)\.([a-zA-Z0-9_]+)\b/g;
const PG_TOP_LEVEL_CALL_RE = /\bpg\.([a-zA-Z0-9_]+)\s*\(/g;
const PROMPT_NAME_RE = /name:\s*"(pg_[a-z0-9_]+)"/g;

const SUITE_DIRS: readonly { relDir: string; allowCodeModeSyntax: boolean; requireChecklistBody: boolean }[] = [
  { relDir: "test-server/test-tool-groups", allowCodeModeSyntax: false, requireChecklistBody: true },
  { relDir: "test-server/test-tool-groups-codemode", allowCodeModeSyntax: true, requireChecklistBody: true },
  { relDir: "test-server/test-advanced", allowCodeModeSyntax: true, requireChecklistBody: false },
];

const DOC_FILES: readonly { relPath: string; requireAllTools: boolean }[] = [
  { relPath: "test-server/README.md", requireAllTools: false },
  { relPath: "test-server/Tool-Reference.md", requireAllTools: true },
  { relPath: "test-server/test-preflight.md", requireAllTools: false },
  { relPath: "test-server/code-map.md", requireAllTools: true },
];

export type ParsedVerifyArgs =
  | { ok: true; json: boolean; outputPath: string | undefined }
  | { ok: false; error: string };

export interface StaleCountHit {
  file: string;
  line: number;
  match: string;
}

export interface SuiteParityReport {
  fileCount: number;
  missingTools: string[];
  unresolvedCalls: string[];
  staleCounts: StaleCountHit[];
  strictDirectProbes: StaleCountHit[];
}

export interface DocParityReport {
  missingFile: boolean;
  missingTools: string[];
  staleCounts: StaleCountHit[];
}

export interface VerifySsotReport {
  ok: boolean;
  totalTools: number;
  groups: number;
  metaGroups: number;
  prompts: number;
  resources: number;
  promptNames: string[];
  resourceUris: string[];
  duplicateTools: string[];
  brokenAliases: string[];
  brokenExamples: string[];
  suiteFileCountMismatch: boolean;
  missingSourcePaths: string[];
  suites: Record<string, SuiteParityReport>;
  docs: Record<string, DocParityReport>;
}

function collectToolTokens(text: string): Set<string> {
  const tools = new Set<string>();
  PG_TOOL_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PG_TOOL_TOKEN_RE.exec(text)) !== null) tools.add(m[0]);
  return tools;
}

function collectTokens(text: string): { tools: Set<string>; calls: Set<string>; topLevelCalls: Set<string> } {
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

function readMarkdownDir(dirPath: string): { name: string; text: string }[] {
  if (!fs.existsSync(dirPath)) return [];
  const files: { name: string; text: string }[] = [];
  for (const entry of fs.readdirSync(dirPath).sort()) {
    if (!entry.endsWith(".md")) continue;
    files.push({
      name: entry,
      text: fs.readFileSync(path.join(dirPath, entry), "utf8"),
    });
  }
  return files;
}

function hasCodeModeCall(
  tool: string,
  group: string,
  canonicalMethod: string,
  aliasesByTarget: ReadonlyMap<string, readonly string[]>,
  calls: ReadonlySet<string>,
): boolean {
  if (calls.has(`${group}.${canonicalMethod}`)) return true;
  for (const alias of aliasesByTarget.get(canonicalMethod) ?? []) {
    if (calls.has(`${group}.${alias}`)) return true;
  }
  for (const wrapper of CROSS_GROUP_WRAPPERS[tool] ?? []) {
    if (calls.has(`${wrapper.group}.${wrapper.method}`)) return true;
  }
  return false;
}

function checkSuitesParity(
  rootDir: string,
  groupEntries: readonly [string, readonly string[]][],
  canonicalByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  aliasesByGroupAndTarget: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
  aliasNamesByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  wrappersByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  topLevelBindingNames: ReadonlySet<string>,
): Record<string, SuiteParityReport> {
  const suites: Record<string, SuiteParityReport> = {};
  for (const { relDir, allowCodeModeSyntax, requireChecklistBody } of SUITE_DIRS) {
    const files = readMarkdownDir(path.join(rootDir, relDir));
    const checklistText = files
      .filter((f) => f.name.toLowerCase() !== "readme.md")
      .map((f) => (requireChecklistBody ? sliceChecklistBody(f.text) : f.text))
      .join("\n");
    const { tools: foundTools, calls: foundCalls, topLevelCalls: foundTopLevelCalls } = collectTokens(checklistText);
    const missingTools: string[] = [];
    const unresolvedCalls: string[] = [];

    for (const [group, tools] of groupEntries) {
      const byTarget = aliasesByGroupAndTarget.get(group) ?? new Map<string, string[]>();
      for (const tool of tools) {
        if (tool === "pg_execute_code" || foundTools.has(tool)) continue;
        if (allowCodeModeSyntax && hasCodeModeCall(tool, group, toolNameToMethodName(tool, group), byTarget, foundCalls)) {
          continue;
        }
        missingTools.push(`${tool} (${group})`);
      }
    }

    if (allowCodeModeSyntax) {
      for (const call of foundCalls) {
        const dot = call.indexOf(".");
        const group = call.slice(0, dot);
        const method = call.slice(dot + 1);
        const canonical = canonicalByGroup.get(group);
        if (canonical === undefined) {
          unresolvedCalls.push(`pg.${call}()`);
          continue;
        }
        if (method === "help") continue;
        const okCall =
          canonical.has(method) ||
          aliasNamesByGroup.get(group)?.has(method) === true ||
          wrappersByGroup.get(group)?.has(method) === true;
        if (!okCall) unresolvedCalls.push(`pg.${call}()`);
      }
      for (const fn of foundTopLevelCalls) {
        if (fn === "help") continue;
        if (!topLevelBindingNames.has(fn)) unresolvedCalls.push(`pg.${fn}()`);
      }
    } else {
      for (const call of foundCalls) {
        unresolvedCalls.push(`pg.${call}()`);
      }
      for (const fn of foundTopLevelCalls) {
        unresolvedCalls.push(`pg.${fn}()`);
      }
    }

    suites[relDir] = {
      fileCount: files.length,
      missingTools,
      unresolvedCalls: unresolvedCalls.sort(),
      staleCounts: collectStaleCounts(files),
      strictDirectProbes: allowCodeModeSyntax ? [] : collectStrictDirectProbeDrift(files),
    };
  }
  return suites;
}

function checkDocsParity(
  rootDir: string,
  allTools: ReadonlySet<string>,
): Record<string, DocParityReport> {
  const docs: Record<string, DocParityReport> = {};
  for (const { relPath, requireAllTools } of DOC_FILES) {
    const fullPath = path.join(rootDir, relPath);
    if (!fs.existsSync(fullPath)) {
      docs[relPath] = { missingFile: true, missingTools: [], staleCounts: [] };
      continue;
    }
    const text = fs.readFileSync(fullPath, "utf8");
    const missingTools = requireAllTools
      ? (() => {
          const foundTools = collectToolTokens(text);
          return [...allTools].filter((tool) => !foundTools.has(tool));
        })()
      : [];
    docs[relPath] = {
      missingFile: false,
      missingTools,
      staleCounts: collectStaleCounts([{ name: relPath, text }]),
    };
  }
  return docs;
}

/**
 * [INVARIANT]: Never mutates repository state; returns `ok: false` on any
 * duplicate tool (`duplicateTools`), broken alias, broken `GROUP_EXAMPLES` entry,
 * suite file-count mismatch, unresolved Code Mode call (or Code Mode syntax leaked
 * into `test-tool-groups/`), strict direct-probe drift (`strictDirectProbes`), missing source path,
 * missing doc file, missing tool reference, or stale count across suites/docs.
 */
export function verifySsot(rootDir = DEFAULT_ROOT): VerifySsotReport {
  const groupEntries = Object.entries(TOOL_GROUPS);
  const groupNames = new Set(groupEntries.map(([g]) => g));
  const allTools = new Set<string>();
  const toolOwner = new Map<string, string>();
  const duplicateTools: string[] = [];
  const canonicalByGroup = new Map<string, Set<string>>();

  for (const [group, tools] of groupEntries) {
    const methods = new Set<string>();
    for (const tool of tools) {
      const prev = toolOwner.get(tool);
      if (prev !== undefined) duplicateTools.push(`${tool} (${prev}, ${group})`);
      else toolOwner.set(tool, group);
      allTools.add(tool);
      if (group !== "codemode") methods.add(toolNameToMethodName(tool, group));
    }
    if (group !== "codemode") canonicalByGroup.set(group, methods);
  }

  const { brokenAliases, aliasesByGroupAndTarget, aliasNamesByGroup, topLevelBindingNames } = validateAliases(canonicalByGroup, groupNames);
  brokenAliases.push(...verifyWrapperDefinitionsInSource(rootDir));
  const wrappersByGroup = collectWrapperMethodsByGroup();
  const brokenExamples = validateGroupExamples(canonicalByGroup, aliasNamesByGroup, wrappersByGroup);
  const suites = checkSuitesParity(
    rootDir,
    groupEntries,
    canonicalByGroup,
    aliasesByGroupAndTarget,
    aliasNamesByGroup,
    wrappersByGroup,
    topLevelBindingNames,
  );
  const docs = checkDocsParity(rootDir, allTools);

  const missingSourcePaths: string[] = [];
  const promptNames = scanRegexMatchesInDir(
    path.join(rootDir, "src/adapters/postgresql/prompts"),
    PROMPT_NAME_RE,
    new Set(),
    missingSourcePaths,
    "src/adapters/postgresql/prompts",
  );
  const resourceUris = scanResources(rootDir, missingSourcePaths);

  const suiteCounts = Object.values(suites).map((s) => s.fileCount);
  const suiteFileCountMismatch = suiteCounts.some((c) => c === 0) || new Set(suiteCounts).size > 1;
  const hasSuiteDrift = Object.values(suites).some(
    (s) => s.missingTools.length > 0 || s.unresolvedCalls.length > 0 || s.staleCounts.length > 0 || s.strictDirectProbes.length > 0,
  );
  const hasDocDrift = Object.values(docs).some((d) => d.missingFile || d.missingTools.length > 0 || d.staleCounts.length > 0);
  const ok =
    duplicateTools.length === 0 &&
    brokenAliases.length === 0 &&
    brokenExamples.length === 0 &&
    !suiteFileCountMismatch &&
    missingSourcePaths.length === 0 &&
    !hasSuiteDrift &&
    !hasDocDrift;

  return {
    ok, totalTools: allTools.size, groups: groupEntries.length, metaGroups: Object.keys(META_GROUPS).length,
    prompts: promptNames.length, resources: resourceUris.length, promptNames, resourceUris,
    duplicateTools, brokenAliases, brokenExamples, suiteFileCountMismatch, missingSourcePaths, suites, docs,
  };
}

/**
 * [SIDE-EFFECT]: When `--output <path>` is passed, creates parent directories and writes the Markdown report.
 * [BOUNDARY]: Rejects ancestor symlinks, target symlinks/non-regular files, and TOCTOU identity swaps (`O_NOFOLLOW` + `dev`/`ino`).
 */
export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    console.error(`❌ ${parsed.error}`);
    return 1;
  }

  const report = verifySsot();

  if (parsed.outputPath !== undefined) {
    try {
      writeReportSafely(path.resolve(parsed.outputPath), formatSsotMarkdown(report));
    } catch (err: unknown) {
      console.error(`❌ Failed to write --output path: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.ok) {
    console.log(
      `✅ SSoT verified: ${String(report.totalTools)} tools, ${String(report.groups)} groups, ${String(report.prompts)} prompts, ${String(report.resources)} resources, 0 broken aliases, 0 suite/doc drift.`,
    );
  } else {
    console.error("❌ SSoT drift detected:");
    if (report.duplicateTools.length > 0) {
      console.error(`  Duplicate tools: ${report.duplicateTools.join(", ")}`);
    }
    if (report.brokenAliases.length > 0) {
      console.error(`  Broken aliases: ${report.brokenAliases.join(", ")}`);
    }
    if (report.brokenExamples.length > 0) {
      console.error(`  Broken examples: ${report.brokenExamples.join(", ")}`);
    }
    if (report.suiteFileCountMismatch) {
      const counts = Object.entries(report.suites)
        .map(([suite, info]) => `${suite}=${String(info.fileCount)}`)
        .join(", ");
      console.error(`  Suite file count mismatch: ${counts}`);
    }
    if (report.missingSourcePaths.length > 0) {
      console.error(`  Missing source paths: ${report.missingSourcePaths.join(", ")}`);
    }
    for (const [suite, info] of Object.entries(report.suites)) {
      if (info.missingTools.length > 0 || info.unresolvedCalls.length > 0 || info.staleCounts.length > 0 || info.strictDirectProbes.length > 0) {
        console.error(
          `  Suite ${suite}: missing=${String(info.missingTools.length)} unresolvedCalls=${String(info.unresolvedCalls.length)} staleCounts=${String(info.staleCounts.length)} strictDirectProbes=${String(info.strictDirectProbes.length)}`,
        );
      }
    }
    for (const [doc, info] of Object.entries(report.docs)) {
      if (info.missingFile || info.missingTools.length > 0 || info.staleCounts.length > 0) {
        const missingTag = info.missingFile ? "missingFile=true " : "";
        console.error(
          `  Doc ${doc}: ${missingTag}missing=${String(info.missingTools.length)} staleCounts=${String(info.staleCounts.length)}`,
        );
      }
    }
  }

  return report.ok ? 0 : 1;
}

const normPath = (p: string): string =>
  process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
const isEntrypoint =
  process.argv[1] !== undefined &&
  normPath(process.argv[1]) === normPath(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  process.exitCode = main();
}
