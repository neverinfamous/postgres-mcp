/**
 * postgres-mcp - SSoT Parity Verifier
 *
 * [INTENT]: Native-Node TypeScript verifier (non-mutating unless `--output`
 * is passed) comparing live `TOOL_GROUPS`, alias registries, and `GROUP_EXAMPLES`
 * against hand-maintained checklists in `test-server/test-{tool-groups,tool-groups-codemode,advanced}/`
 * and reference docs (`test-server/README.md`, `Tool-Reference.md`, `test-preflight.md`, `code-map.md`).
 * Prompts and resources are only regex-inventoried from source files (verifying their paths exist).
 * Excludes suite `README.md` files from checklist token scanning (stale-count and unresolved-ref checked only);
 * slices from checklist markers for `test-tool-groups/` and `test-tool-groups-codemode/`,
 * while scanning full file text for `test-advanced/`.
 * Rejects `pg.<group>.<method>()` and 1-segment top-level `pg.<alias>()` Code Mode syntax in
 * `test-tool-groups/` (while requiring direct `pg_<tool>(` invocations via `collectTokens().directCalls`
 * so bare prose mentions cannot mask removed tools), requires Code Mode call syntax (`requireCodeModeCalls: true`) in
 * `test-tool-groups-codemode/` only, rejects direct `pg_<tool>()` invocations and prose backtick
 * refs (`forbidDirectCalls: true` via `collectDirectToolInvocations`) in both
 * `test-tool-groups-codemode/` and `test-advanced/`, flags strict unknown-key direct-MCP probe drift (`collectStrictDirectProbeDrift`
 * / `strictDirectProbes`) in non-`README.md` `test-tool-groups/` checklists, flags relaxed Code Mode
 * unknown-key probe drift (`collectRelaxedCodeModeProbeDrift` / `relaxedCodeModeProbes`) in
 * non-`README.md` `test-tool-groups-codemode/` and `test-advanced/` checklists (`allowCodeModeSyntax: true`),
 * flags unresolved backtick checklist file refs and relative Markdown sibling checklist links (`collectUnresolvedChecklistRefs` / `unresolvedRefs`),
 * flags `temp_schema_*` / `temp_view_*` non-`README.md` checklist creation prefixes (`collectTempObjectPrefixDrift` / `tempObjectPrefixDrift`),
 * enforces equal non-zero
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
  assertNoSymlinkAncestors,
  collectWrapperMethodsByGroup,
  formatSsotMarkdown,
  readRegularFileNoFollow,
  scanRegexMatchesInDir,
  scanResources,
  validateAliases,
  validateGroupExamples,
  validateParamMaps,
  writeReportSafely,
} from "./verify-ssot-io.ts";
import {
  CROSS_GROUP_WRAPPERS,
  type ExpectedSsotCounts,
  PG_SQL_BUILTIN_CALLS,
  collectDirectToolInvocations,
  collectRelaxedCodeModeProbeDrift,
  collectStaleCounts,
  collectStrictDirectProbeDrift,
  collectTokens,
  collectToolTokens,
  collectUnknownDocTools,
  countBaselineTables,
  extractChecklistGroup,
  parseCliArgs,
  sliceChecklistBody,
  toolNameToMethodName,
  verifyWrapperDefinitionsInSource,
} from "./verify-ssot-checks.ts";
import {
  collectTempObjectPrefixDrift,
  collectToolReferenceRowTools,
  collectToolReferenceSectionDrift,
  collectUnresolvedChecklistRefs,
} from "./verify-ssot-probes.ts";

import type {
  DocParityReport,
  SuiteParityReport,
  VerifySsotReport,
} from "./verify-ssot-types.ts";

export { formatSsotMarkdown } from "./verify-ssot-io.ts";
export { parseCliArgs, toolNameToMethodName } from "./verify-ssot-checks.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, "..");

const PROMPT_NAME_RE = /name:\s*"(pg_[a-z0-9_]+)"/g;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const SUITE_DIRS: readonly { relDir: string; allowCodeModeSyntax: boolean; forbidDirectCalls: boolean; requireCodeModeCalls: boolean; requireChecklistBody: boolean }[] = [
  { relDir: "test-server/test-tool-groups", allowCodeModeSyntax: false, forbidDirectCalls: false, requireCodeModeCalls: false, requireChecklistBody: true },
  { relDir: "test-server/test-tool-groups-codemode", allowCodeModeSyntax: true, forbidDirectCalls: true, requireCodeModeCalls: true, requireChecklistBody: true },
  { relDir: "test-server/test-advanced", allowCodeModeSyntax: true, forbidDirectCalls: true, requireCodeModeCalls: false, requireChecklistBody: false },
];

const DOC_FILES: readonly { relPath: string; requireAllTools: boolean }[] = [
  { relPath: "test-server/README.md", requireAllTools: false },
  { relPath: "test-server/Tool-Reference.md", requireAllTools: true },
  { relPath: "test-server/test-preflight.md", requireAllTools: false },
  { relPath: "test-server/code-map.md", requireAllTools: true },
];

export type {
  DocParityReport,
  ParsedVerifyArgs,
  StaleCountHit,
  SuiteParityReport,
  VerifySsotReport,
} from "./verify-ssot-types.ts";

type MarkdownDirFile = { name: string; text: string; lines: string[] };

function readMarkdownDir(dirPath: string): MarkdownDirFile[] {
  let entries: string[];
  try {
    assertNoSymlinkAncestors(path.dirname(path.resolve(dirPath)), "read suite directory");
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Refusing non-directory or symlinked suite path: ${dirPath}`);
    entries = fs.readdirSync(dirPath).sort();
  } catch (err: unknown) {
    const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
  const files: MarkdownDirFile[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".md")) continue;
    const text = readRegularFileNoFollow(path.join(dirPath, entry));
    if (text !== undefined) files.push({ name: entry, text, lines: text.split(/\r?\n/) });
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
  const wrappers = Object.hasOwn(CROSS_GROUP_WRAPPERS, tool)
    ? (CROSS_GROUP_WRAPPERS[tool] ?? [])
    : [];
  for (const wrapper of wrappers) {
    if (calls.has(`${wrapper.group}.${wrapper.method}`)) return true;
  }
  return false;
}

function collectSuiteTokens(
  bodyByFile: readonly { name: string; body: string }[],
  allTools: ReadonlySet<string>,
  forbidDirectCalls: boolean,
  requireDirectCalls: boolean,
): {
  foundTools: Set<string>;
  foundCalls: Set<string>;
  foundTopLevelCalls: Set<string>;
  tokensByGroup: Map<string, { tools: Set<string>; calls: Set<string> }>;
  unknownToolCalls: Set<string>;
  directCallsInCodeMode: Set<string>;
} {
  // [INVARIANT]: Tokenize each checklist body once and merge into both suite-wide
  // and per-group sets so cross-group setup/cleanup mentions cannot mask deletions.
  // Direct suites require `pg_<tool>(` invocations so bare prose cannot mask removals.
  const foundTools = new Set<string>();
  const foundCalls = new Set<string>();
  const foundTopLevelCalls = new Set<string>();
  const tokensByGroup = new Map<string, { tools: Set<string>; calls: Set<string> }>();
  const unknownToolCalls = new Set<string>();
  const directCallsInCodeMode = new Set<string>();
  for (const f of bodyByFile) {
    const parsed = collectTokens(f.body);
    const effectiveTools = requireDirectCalls ? parsed.directCalls : parsed.tools;
    for (const t of effectiveTools) foundTools.add(t);
    for (const c of parsed.calls) foundCalls.add(c);
    for (const tl of parsed.topLevelCalls) foundTopLevelCalls.add(tl);
    for (const u of parsed.directCalls) {
      if (!allTools.has(u) && !PG_SQL_BUILTIN_CALLS.has(u)) unknownToolCalls.add(u);
    }
    if (forbidDirectCalls) {
      for (const d of collectDirectToolInvocations(f.body, allTools)) directCallsInCodeMode.add(d);
    }
    const fileGroup = extractChecklistGroup(f.name);
    if (fileGroup === undefined) continue;
    const existing = tokensByGroup.get(fileGroup);
    if (existing === undefined) {
      tokensByGroup.set(fileGroup, { tools: new Set(effectiveTools), calls: new Set(parsed.calls) });
    } else {
      for (const t of effectiveTools) existing.tools.add(t);
      for (const c of parsed.calls) existing.calls.add(c);
    }
  }
  return { foundTools, foundCalls, foundTopLevelCalls, tokensByGroup, unknownToolCalls, directCallsInCodeMode };
}

function collectUnresolvedCalls(
  foundCalls: ReadonlySet<string>,
  foundTopLevelCalls: ReadonlySet<string>,
  unknownToolCalls: ReadonlySet<string>,
  directCallsInCodeMode: ReadonlySet<string>,
  allowCodeModeSyntax: boolean,
  canonicalByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  aliasNamesByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  wrappersByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  topLevelBindingNames: ReadonlySet<string>,
): string[] {
  const unresolved: string[] = [];
  for (const unknownTool of unknownToolCalls) unresolved.push(`unknown tool ${unknownTool}()`);
  for (const directTool of directCallsInCodeMode) unresolved.push(`direct call ${directTool}() in codemode suite`);
  if (!allowCodeModeSyntax) {
    for (const call of foundCalls) unresolved.push(`pg.${call}()`);
    for (const fn of foundTopLevelCalls) unresolved.push(`pg.${fn}()`);
    return unresolved.sort();
  }
  for (const call of foundCalls) {
    const dot = call.indexOf(".");
    const group = call.slice(0, dot);
    const method = call.slice(dot + 1);
    const canonical = canonicalByGroup.get(group);
    if (canonical === undefined) { unresolved.push(`pg.${call}()`); continue; }
    if (method === "help") continue;
    const okCall =
      canonical.has(method) ||
      aliasNamesByGroup.get(group)?.has(method) === true ||
      wrappersByGroup.get(group)?.has(method) === true;
    if (!okCall) unresolved.push(`pg.${call}()`);
  }
  for (const fn of foundTopLevelCalls) {
    if (fn !== "help" && !topLevelBindingNames.has(fn)) unresolved.push(`pg.${fn}()`);
  }
  return unresolved.sort();
}

function checkSuitesParity(
  allTools: ReadonlySet<string>,
  groupEntries: readonly [string, readonly string[]][],
  canonicalByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  aliasesByGroupAndTarget: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
  aliasNamesByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  wrappersByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  topLevelBindingNames: ReadonlySet<string>,
  expectedCounts: ExpectedSsotCounts,
  suiteFilesByDir: ReadonlyMap<string, readonly MarkdownDirFile[]>,
): Record<string, SuiteParityReport> {
  const suites: Record<string, SuiteParityReport> = {};
  const validSuiteFilePaths = new Set<string>();
  for (const [dir, dirFiles] of suiteFilesByDir) {
    for (const f of dirFiles) validSuiteFilePaths.add(`${dir}/${f.name}`);
  }
  for (const { relDir, allowCodeModeSyntax, forbidDirectCalls, requireCodeModeCalls, requireChecklistBody } of SUITE_DIRS) {
    const files = suiteFilesByDir.get(relDir) ?? [];
    const bodyByFile = files
      .filter((f) => f.name.toLowerCase() !== "readme.md")
      .map((f) => ({ name: f.name, body: requireChecklistBody ? sliceChecklistBody(f.text) : f.text }));
    const { foundTools, foundCalls, foundTopLevelCalls, tokensByGroup, unknownToolCalls, directCallsInCodeMode } =
      collectSuiteTokens(bodyByFile, allTools, forbidDirectCalls, !allowCodeModeSyntax);
    const missingTools: string[] = [];
    // [INVARIANT]: When a suite uses group-named checklists, fail closed on missing
    // group files instead of falling back to suite-wide tokens so cross-group mentions
    // cannot mask a deleted checklist; single-file synthetic fixtures (tokensByGroup.size === 0)
    // retain suite-wide matching.
    const hasGroupChecklists = tokensByGroup.size > 0;
    for (const [group, tools] of groupEntries) {
      const byTarget = aliasesByGroupAndTarget.get(group) ?? new Map<string, string[]>();
      const scoped = tokensByGroup.get(group.toLowerCase());
      const checkTools = hasGroupChecklists ? (scoped?.tools ?? EMPTY_STRING_SET) : foundTools;
      const checkCalls = hasGroupChecklists ? (scoped?.calls ?? EMPTY_STRING_SET) : foundCalls;
      for (const tool of tools) {
        if (tool === "pg_execute_code") continue;
        if (!requireCodeModeCalls && checkTools.has(tool)) continue;
        if (allowCodeModeSyntax && hasCodeModeCall(tool, group, toolNameToMethodName(tool, group), byTarget, checkCalls)) continue;
        missingTools.push(`${tool} (${group})`);
      }
    }
    suites[relDir] = {
      fileCount: files.length,
      missingTools,
      unresolvedCalls: collectUnresolvedCalls(
        foundCalls, foundTopLevelCalls, unknownToolCalls, directCallsInCodeMode,
        allowCodeModeSyntax, canonicalByGroup, aliasNamesByGroup, wrappersByGroup, topLevelBindingNames,
      ),
      staleCounts: collectStaleCounts(files, expectedCounts),
      strictDirectProbes: allowCodeModeSyntax ? [] : collectStrictDirectProbeDrift(files),
      relaxedCodeModeProbes: allowCodeModeSyntax ? collectRelaxedCodeModeProbeDrift(files) : [],
      unresolvedRefs: collectUnresolvedChecklistRefs(relDir, validSuiteFilePaths, files),
      tempObjectPrefixDrift: collectTempObjectPrefixDrift(files),
    };
  }
  return suites;
}

function checkDocsParity(
  rootDir: string,
  allTools: ReadonlySet<string>,
  toolOwner: ReadonlyMap<string, string>,
  expectedCounts: ExpectedSsotCounts,
): Record<string, DocParityReport> {
  const docs: Record<string, DocParityReport> = {};
  for (const { relPath, requireAllTools } of DOC_FILES) {
    const fullPath = path.join(rootDir, relPath);
    const text = readRegularFileNoFollow(fullPath);
    if (text === undefined) {
      docs[relPath] = { missingFile: true, missingTools: [], unknownTools: [], staleCounts: [] };
      continue;
    }
    const isToolRef = relPath === "test-server/Tool-Reference.md";
    const docLines = isToolRef ? text.split(/\r?\n/) : undefined;
    const docTools = requireAllTools
      ? isToolRef
        ? collectToolReferenceRowTools(text, docLines)
        : collectToolTokens(text)
      : undefined;
    const missingTools =
      docTools !== undefined
        ? [...allTools].filter((tool) => !docTools.has(tool))
        : [];
    const unknownTools = isToolRef
      ? [...collectUnknownDocTools(text, allTools), ...collectToolReferenceSectionDrift(text, toolOwner, docLines)]
      : relPath === "test-server/README.md" || relPath === "test-server/test-preflight.md"
        ? collectUnknownDocTools(text, allTools)
        : [];
    docs[relPath] = {
      missingFile: false,
      missingTools,
      unknownTools,
      staleCounts: collectStaleCounts([{ name: relPath, text }], expectedCounts),
    };
  }
  return docs;
}

/**
 * [INVARIANT]: Never mutates repository state; returns `ok: false` on any
 * duplicate tool (`duplicateTools`), broken alias, broken `GROUP_EXAMPLES` entry,
 * suite file-count mismatch, unresolved Code Mode call, unknown tool invocation
 * (`unknown tool <tool>()` collected inline in `collectSuiteTokens` from `parsed.directCalls` excluding `allTools` and `PG_SQL_BUILTIN_CALLS`), direct MCP call
 * in `test-tool-groups-codemode/` and `test-advanced/` (`forbidDirectCalls: true`; `direct call <tool>() in codemode suite`),
 * Code Mode syntax leaked into `test-tool-groups/`, strict direct-probe drift
 * (`strictDirectProbes`), relaxed Code Mode probe drift (`relaxedCodeModeProbes`), unresolved checklist refs (`unresolvedRefs`), temp-object prefix drift (`tempObjectPrefixDrift`), missing source path,
 * missing doc file, missing tool reference, unknown doc tool row (`unknownTools` in `Tool-Reference.md`, `README.md`, and `test-preflight.md`; `Tool-Reference.md` also includes duplicate/misgrouped tool-row drift from `collectToolReferenceSectionDrift`),
 * or stale count across suites/docs.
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
  brokenAliases.push(...validateParamMaps(canonicalByGroup, aliasNamesByGroup, wrappersByGroup, topLevelBindingNames));
  const brokenExamples = validateGroupExamples(canonicalByGroup, aliasNamesByGroup, wrappersByGroup);
  const missingSourcePaths: string[] = [];
  const promptNames = scanRegexMatchesInDir(path.join(rootDir, "src/adapters/postgresql/prompts"), PROMPT_NAME_RE, new Set(), missingSourcePaths, "src/adapters/postgresql/prompts");
  const resourceUris = scanResources(rootDir, missingSourcePaths);
  const suiteFilesByDir = new Map(SUITE_DIRS.map((s) => [s.relDir, readMarkdownDir(path.join(rootDir, s.relDir))]));
  const checklistCount = (suiteFilesByDir.get("test-server/test-tool-groups") ?? []).filter((f) => f.name.toLowerCase() !== "readme.md").length;
  const baselineTables = countBaselineTables(rootDir);
  const expectedCounts: ExpectedSsotCounts = {
    totalTools: allTools.size,
    groups: groupEntries.length,
    metaGroups: Object.keys(META_GROUPS).length,
    prompts: promptNames.length,
    resources: resourceUris.length,
    ...(baselineTables !== undefined ? { baselineTables } : {}),
    ...(checklistCount > 0 ? { checklists: checklistCount } : {}),
  };
  const suites = checkSuitesParity(allTools, groupEntries, canonicalByGroup, aliasesByGroupAndTarget, aliasNamesByGroup, wrappersByGroup, topLevelBindingNames, expectedCounts, suiteFilesByDir);
  const docs = checkDocsParity(rootDir, allTools, toolOwner, expectedCounts);

  const suiteCounts = Object.values(suites).map((s) => s.fileCount);
  const suiteFileCountMismatch = suiteCounts.some((c) => c === 0) || new Set(suiteCounts).size > 1;
  const hasSuiteDrift = Object.values(suites).some(
    (s) =>
      s.missingTools.length > 0 || s.unresolvedCalls.length > 0 || s.staleCounts.length > 0 ||
      s.strictDirectProbes.length > 0 || s.relaxedCodeModeProbes.length > 0 ||
      s.unresolvedRefs.length > 0 || s.tempObjectPrefixDrift.length > 0,
  );
  const hasDocDrift = Object.values(docs).some(
    (d) => d.missingFile || d.missingTools.length > 0 || d.unknownTools.length > 0 || d.staleCounts.length > 0,
  );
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
      if (
        info.missingTools.length > 0 || info.unresolvedCalls.length > 0 || info.staleCounts.length > 0 ||
        info.strictDirectProbes.length > 0 || info.relaxedCodeModeProbes.length > 0 ||
        info.unresolvedRefs.length > 0 || info.tempObjectPrefixDrift.length > 0
      ) {
        console.error(
          `  Suite ${suite}: missing=${String(info.missingTools.length)} unresolvedCalls=${String(info.unresolvedCalls.length)} staleCounts=${String(info.staleCounts.length)} strictDirectProbes=${String(info.strictDirectProbes.length)} relaxedCodeModeProbes=${String(info.relaxedCodeModeProbes.length)} unresolvedRefs=${String(info.unresolvedRefs.length)} tempObjectPrefixDrift=${String(info.tempObjectPrefixDrift.length)}`,
        );
      }
    }
    for (const [doc, info] of Object.entries(report.docs)) {
      if (info.missingFile || info.missingTools.length > 0 || info.unknownTools.length > 0 || info.staleCounts.length > 0) {
        const missingTag = info.missingFile ? "missingFile=true " : "";
        const unknownTag = info.unknownTools.length > 0 ? ` unknownTools=${String(info.unknownTools.length)}` : "";
        console.error(
          `  Doc ${doc}: ${missingTag}missing=${String(info.missingTools.length)}${unknownTag} staleCounts=${String(info.staleCounts.length)}`,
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
