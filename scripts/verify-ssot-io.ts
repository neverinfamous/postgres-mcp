/**
 * postgres-mcp - SSoT Verifier Markdown Formatter & Safe Report Writer
 *
 * [INTENT]: Cohesive formatting, alias validation (`METHOD_ALIASES` / `TOP_LEVEL_ALIASES`),
 * `GROUP_EXAMPLES` callable-method validation (`validateGroupExamples`),
 * prompt/resource source scanning (`scanRegexMatchesInDir` / `scanResources`),
 * checklist slicing (`sliceChecklistBody`), broadened stale-count scanning (`collectStaleCounts`),
 * strict unknown-key direct-MCP probe scanning (`collectStrictDirectProbeDrift`),
 * `HAND_WIRED_GROUP_METHODS` / `CROSS_GROUP_WRAPPERS` (`collectWrapperMethodsByGroup`),
 * and symlink/TOCTOU-safe output helpers for `scripts/verify-ssot.ts`.
 * [BOUNDARY]: Native-Node TypeScript type-stripping compatible (no enums/param props).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { TOOL_GROUPS } from "../src/filtering/tool-constants.ts";
import { METHOD_ALIASES } from "../src/codemode/api/maps-aliases.ts";
import { GROUP_EXAMPLES } from "../src/codemode/api/maps-examples.ts";
import { TOP_LEVEL_ALIASES_PART_1 } from "../src/codemode/api/aliases-part1.ts";
import { TOP_LEVEL_ALIASES_PART_2 } from "../src/codemode/api/aliases-part2.ts";
import type { StaleCountHit, VerifySsotReport } from "./verify-ssot.ts";

const TOP_LEVEL_ALIASES = [...TOP_LEVEL_ALIASES_PART_1, ...TOP_LEVEL_ALIASES_PART_2];
const LINE_SPLIT_RE = /\r?\n/;
const EXAMPLE_CALL_RE = /\bpg\.([a-z0-9_-]+)\.([a-zA-Z0-9_]+)\b/g;
const RESOURCE_URI_RE = /uri:\s*"(postgres:\/\/[^"]+)"/g;
const SERVER_RESOURCE_URI_RE = /"(postgres:\/\/[^"]+)"/g;
const SERVER_RESOURCE_FILES: readonly string[] = [
  "src/server/resources.ts",
  "src/server/observability.ts",
  "src/server/table-resource.ts",
];
const STALE_COUNT_RE =
  /\b(?:(?:2[789]\d|30\d|31[0-8])\s+(?:tools|specialized)|(?:25|26|27|28)\s+tool\s+groups|(?:20|21|22|23|24)\s+prompts|(?:20|21|22|23|24|25|26)\s+resources|(?:14|15|16|17)\s+baseline\s+test_\*\s+tables|(?:29|30|31|32|33)\s+checklists)\b/gi;
const GROUP_COUNT_RE =
  /^#+\s+([a-z][a-z0-9_-]*)\s+(?:(?:Tool Group|Group Tools)\s+)?\((\d+)\s*(?:tools\b|\+\s*1\b)/i;
const TABLE_GROUP_COUNT_RE = /(?<![a-z0-9_-])([a-z][a-z0-9_-]*)\s*\((\d+)\s+tools\)/gi;
const TOOL_GROUP_COUNTS: ReadonlyMap<string, number> = new Map(
  Object.entries(TOOL_GROUPS).map(([g, tools]) => [g.toLowerCase(), tools.length]),
);
const DIRECT_UNKNOWN_KEY_PROBE_RE =
  /\bpg_[a-z0-9_]+\(\s*\{[^}]*\b(?:unexpected|unknown)[a-zA-Z0-9_]*\s*:/;
const STRICT_EXPECTATION_RE =
  /\.strict\(\)|code:\s*"VALIDATION_ERROR"|structured\s+`?VALIDATION_ERROR`?/;
const ALLOWS_STRIPPED_SUCCESS_RE =
  /\{\s*success:\s*true\s*\}|valid defaults|clean handling|ignores extra keys/i;

// [INVARIANT]: Intentional cross-group delegation wrappers exposed on `PgApi` in `src/codemode/api/index.ts`.
export const CROSS_GROUP_WRAPPERS: Readonly<Record<string, readonly { group: string; method: string }[]>> = {
  pg_replication_status: [{ group: "monitoring", method: "replicationStatus" }],
  pg_recovery_status: [{ group: "monitoring", method: "recoveryStatus" }],
};

// [INVARIANT]: Intentional hand-wired helper methods exposed on `PgApi` groups in `src/codemode/api/group-api.ts`.
const HAND_WIRED_GROUP_METHODS: Readonly<Record<string, readonly string[]>> = {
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

export function collectWrapperMethodsByGroup(): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const [group, methods] of Object.entries(HAND_WIRED_GROUP_METHODS)) {
    const set = map.get(group) ?? new Set<string>();
    for (const method of methods) set.add(method);
    map.set(group, set);
  }
  for (const wrappers of Object.values(CROSS_GROUP_WRAPPERS)) {
    for (const w of wrappers) {
      const set = map.get(w.group) ?? new Set<string>();
      set.add(w.method);
      map.set(w.group, set);
    }
  }
  return map;
}

/**
 * Validate `METHOD_ALIASES` (no canonical shadowing, no collision with
 * `collectWrapperMethodsByGroup()` / `HAND_WIRED_GROUP_METHODS` / `CROSS_GROUP_WRAPPERS`,
 * valid same-group target) and `TOP_LEVEL_ALIASES` (no duplicate `bindingName`,
 * no group-name collision, target resolves to a canonical method or same-group alias).
 * Also returns `topLevelBindingNames` (the deduplicated `TOP_LEVEL_ALIASES` binding-name set
 * used for `PG_TOP_LEVEL_CALL_RE` validation).
 */
export function validateAliases(
  canonicalByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  groupNames: ReadonlySet<string>,
  overrides?: {
    methodAliases?: Readonly<Record<string, Readonly<Record<string, string>>>>;
    topLevelAliases?: readonly { group: string; bindingName: string; methodName: string }[];
  },
): { brokenAliases: string[]; aliasesByGroupAndTarget: Map<string, Map<string, string[]>>; aliasNamesByGroup: Map<string, Set<string>>; topLevelBindingNames: Set<string> } {
  const methodAliases = overrides?.methodAliases ?? METHOD_ALIASES;
  const topLevelAliases = overrides?.topLevelAliases ?? TOP_LEVEL_ALIASES;
  const brokenAliases: string[] = [];
  const aliasesByGroupAndTarget = new Map<string, Map<string, string[]>>();
  const aliasNamesByGroup = new Map<string, Set<string>>();

  const wrappersByGroup = collectWrapperMethodsByGroup();

  for (const [group, aliasMap] of Object.entries(methodAliases)) {
    const canonical = canonicalByGroup.get(group);
    const wrappers = wrappersByGroup.get(group);
    const byTarget = new Map<string, string[]>();
    const names = new Set<string>();
    for (const [alias, target] of Object.entries(aliasMap)) {
      if (canonical?.has(alias)) {
        brokenAliases.push(`${group}.${alias} shadows canonical method`);
        continue;
      }
      if (wrappers?.has(alias)) {
        brokenAliases.push(`${group}.${alias} collides with hand-wired method`);
        continue;
      }
      if (!canonical?.has(target)) {
        brokenAliases.push(`${group}.${alias} -> ${target} (missing in ${group})`);
        continue;
      }
      names.add(alias);
      const list = byTarget.get(target) ?? [];
      list.push(alias);
      byTarget.set(target, list);
    }
    aliasesByGroupAndTarget.set(group, byTarget);
    aliasNamesByGroup.set(group, names);
  }

  const seenTopLevelBindings = new Set<string>();
  for (const entry of topLevelAliases) {
    if (seenTopLevelBindings.has(entry.bindingName)) {
      brokenAliases.push(`top-level ${entry.bindingName} is duplicated`);
    } else {
      seenTopLevelBindings.add(entry.bindingName);
    }
    if (groupNames.has(entry.bindingName)) {
      brokenAliases.push(`top-level ${entry.bindingName} collides with group name`);
    }
    const validTarget =
      canonicalByGroup.get(entry.group)?.has(entry.methodName) === true ||
      aliasNamesByGroup.get(entry.group)?.has(entry.methodName) === true;
    if (!validTarget) {
      brokenAliases.push(`top-level ${entry.bindingName} -> ${entry.group}.${entry.methodName} (missing target)`);
    }
  }

  return { brokenAliases, aliasesByGroupAndTarget, aliasNamesByGroup, topLevelBindingNames: seenTopLevelBindings };
}

/**
 * Validate `GROUP_EXAMPLES` so every non-codemode group has at least one example
 * and every `pg.<group>.<method>()` call resolves to `help`, a canonical method,
 * alias, or hand-wired/cross-group wrapper.
 */
export function validateGroupExamples(
  canonicalByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  aliasNamesByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  wrappersByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  overrides?: { groupExamples?: Readonly<Record<string, readonly string[]>> },
): string[] {
  const examplesMap = overrides?.groupExamples ?? GROUP_EXAMPLES;
  const brokenExamples: string[] = [];

  for (const group of canonicalByGroup.keys()) {
    if (!Object.hasOwn(examplesMap, group) || (examplesMap[group]?.length ?? 0) === 0) {
      brokenExamples.push(`missing group examples: ${group}`);
    }
  }

  for (const [group, examples] of Object.entries(examplesMap)) {
    if (!canonicalByGroup.has(group)) {
      brokenExamples.push(`unknown example group: ${group}`);
      continue;
    }
    for (const example of examples) {
      EXAMPLE_CALL_RE.lastIndex = 0;
      let matchCount = 0;
      let match: RegExpExecArray | null;
      while ((match = EXAMPLE_CALL_RE.exec(example)) !== null) {
        matchCount++;
        const callGroup = match[1];
        const method = match[2];
        if (callGroup === undefined || method === undefined) continue;
        const canonical = canonicalByGroup.get(callGroup);
        const okCall =
          canonical !== undefined &&
          (method === "help" ||
            canonical.has(method) ||
            aliasNamesByGroup.get(callGroup)?.has(method) === true ||
            wrappersByGroup.get(callGroup)?.has(method) === true);
        if (!okCall) {
          brokenExamples.push(`example ${group}: unresolved pg.${callGroup}.${method}()`);
        }
      }
      if (matchCount === 0) {
        brokenExamples.push(`example ${group}: no pg.<group>.<method>() call found`);
      }
    }
  }

  return brokenExamples;
}

export function scanRegexMatchesInDir(
  dirPath: string,
  pattern: RegExp,
  excludeNames: ReadonlySet<string>,
  missingSourcePaths: string[],
  relLabel: string,
): string[] {
  if (!fs.existsSync(dirPath)) {
    missingSourcePaths.push(relLabel);
    return [];
  }
  const found = new Set<string>();
  for (const entry of fs.readdirSync(dirPath)) {
    if (!entry.endsWith(".ts") || entry.includes(".test.") || excludeNames.has(entry)) {
      continue;
    }
    const content = fs.readFileSync(path.join(dirPath, entry), "utf8");
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const captured = match[1];
      if (captured !== undefined) found.add(captured);
    }
  }
  return [...found].sort();
}

export function scanResources(rootDir: string, missingSourcePaths: string[]): string[] {
  const uris = new Set<string>(
    scanRegexMatchesInDir(
      path.join(rootDir, "src/adapters/postgresql/resources"),
      RESOURCE_URI_RE,
      new Set(["index.ts"]),
      missingSourcePaths,
      "src/adapters/postgresql/resources",
    ),
  );
  for (const relPath of SERVER_RESOURCE_FILES) {
    const fullPath = path.join(rootDir, relPath);
    if (!fs.existsSync(fullPath)) {
      missingSourcePaths.push(relPath);
      continue;
    }
    const content = fs.readFileSync(fullPath, "utf8");
    SERVER_RESOURCE_URI_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SERVER_RESOURCE_URI_RE.exec(content)) !== null) {
      const captured = match[1];
      if (captured !== undefined) uris.add(captured);
    }
  }
  return [...uris].sort();
}

export function collectStaleCounts(
  files: readonly { name: string; text: string }[],
): StaleCountHit[] {
  const hits: StaleCountHit[] = [];
  for (const file of files) {
    const lines = file.text.split(LINE_SPLIT_RE);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx] ?? "";
      STALE_COUNT_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = STALE_COUNT_RE.exec(line)) !== null) {
        hits.push({ file: file.name, line: idx + 1, match: match[0] });
      }
      const hdr = GROUP_COUNT_RE.exec(line);
      const hdrExpected =
        hdr?.[1] !== undefined ? TOOL_GROUP_COUNTS.get(hdr[1].toLowerCase()) : undefined;
      if (hdrExpected !== undefined && hdr?.[1] !== undefined && hdr[2] !== undefined) {
        const actual = Number.parseInt(hdr[2], 10);
        if (actual !== hdrExpected) {
          hits.push({
            file: file.name,
            line: idx + 1,
            match: `${hdr[1]} (${String(actual)} != ${String(hdrExpected)} tools)`,
          });
        }
      } else {
        TABLE_GROUP_COUNT_RE.lastIndex = 0;
        let tm: RegExpExecArray | null;
        while ((tm = TABLE_GROUP_COUNT_RE.exec(line)) !== null) {
          const gName = tm[1];
          const countStr = tm[2];
          if (gName === undefined || countStr === undefined) continue;
          const expected = TOOL_GROUP_COUNTS.get(gName.toLowerCase());
          const actual = Number.parseInt(countStr, 10);
          if (expected !== undefined && actual !== expected) {
            hits.push({
              file: file.name,
              line: idx + 1,
              match: `${gName} (${String(actual)} != ${String(expected)} tools)`,
            });
          }
        }
      }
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
  if (!fs.existsSync(apiDir)) return issues;
  const readReq = (rel: string): string | null => {
    const p = path.join(rootDir, rel);
    if (!fs.existsSync(p)) {
      issues.push(`wrapper source file missing: ${rel}`);
      return null;
    }
    return fs.readFileSync(p, "utf8");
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
  return issues;
}

/**
 * Flag direct-MCP checklist lines that probe `{unexpected*: ...}` / `{unknown*: ...}`
 * and assert `.strict()` or `VALIDATION_ERROR` without allowing stripped-key success.
 */
export function collectStrictDirectProbeDrift(
  files: readonly { name: string; text: string }[],
): StaleCountHit[] {
  const hits: StaleCountHit[] = [];
  for (const file of files) {
    if (file.name.toLowerCase() === "readme.md") continue;
    const lines = file.text.split(LINE_SPLIT_RE);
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

export function formatSsotMarkdown(report: VerifySsotReport): string {
  const lines: string[] = [
    "# postgres-mcp SSoT Inventory", "",
    `- **Status:** ${report.ok ? "PASS" : "DRIFT"}`,
    `- **Canonical Tools:** ${String(report.totalTools)} across ${String(report.groups)} groups (${String(report.groups - 1)} non-codemode / ${String(report.totalTools - 1)} in \`pg.help()\`)`,
    `- **Meta Groups:** ${String(report.metaGroups)}`,
    `- **Prompts:** ${String(report.prompts)}`,
    `- **Resource URIs Scanned:** ${String(report.resources)}`,
    `- **Duplicate TOOL_GROUPS Tools:** ${String(report.duplicateTools.length)}`,
    `- **Broken Aliases:** ${String(report.brokenAliases.length)}`,
    `- **Broken Examples:** ${String(report.brokenExamples.length)}`, "",
    "## Tool Groups",
    ...Object.entries(TOOL_GROUPS).map(([group, tools]) => `- **${group}** (${String(tools.length)}): ${tools.map((t) => `\`${t}\``).join(", ")}`), "",
    "## Prompts", ...report.promptNames.map((p) => `- \`${p}\``), "",
    "## Resources", ...report.resourceUris.map((r) => `- \`${r}\``), "",
    "## Duplicate Tools",
    ...(report.duplicateTools.length === 0 ? ["- None"] : report.duplicateTools.map((d) => `- ${d}`)), "",
    "## Broken Aliases",
    ...(report.brokenAliases.length === 0 ? ["- None"] : report.brokenAliases.map((b) => `- ${b}`)), "",
    "## Broken Examples",
    ...(report.brokenExamples.length === 0 ? ["- None"] : report.brokenExamples.map((e) => `- ${e}`)), "",
    "## Suite Parity",
  ];
  if (report.suiteFileCountMismatch) {
    lines.push("- **Suite File Count Mismatch:** true");
  }

  for (const [suite, info] of Object.entries(report.suites)) {
    lines.push(`### \`${suite}\` (${String(info.fileCount)} files)`);
    lines.push(`- Missing tools: ${String(info.missingTools.length)}${info.missingTools.length > 0 ? ` -> ${info.missingTools.join(", ")}` : ""}`);
    lines.push(`- Unresolved calls: ${String(info.unresolvedCalls.length)}${info.unresolvedCalls.length > 0 ? ` -> ${info.unresolvedCalls.join(", ")}` : ""}`);
    lines.push(`- Stale counts: ${String(info.staleCounts.length)}${info.staleCounts.length > 0 ? ` -> ${info.staleCounts.map((s) => `${s.file}:${String(s.line)} (${s.match})`).join(", ")}` : ""}`);
    lines.push(`- Strict direct-probe drift: ${String(info.strictDirectProbes.length)}${info.strictDirectProbes.length > 0 ? ` -> ${info.strictDirectProbes.map((s) => `${s.file}:${String(s.line)} (${s.match})`).join(", ")}` : ""}`);
  }

  lines.push("", "## Doc Parity");
  for (const [doc, info] of Object.entries(report.docs)) {
    const missingTag = info.missingFile ? "missingFile=true, " : "";
    lines.push(`- \`${doc}\`: ${missingTag}missing=${String(info.missingTools.length)}, staleCounts=${String(info.staleCounts.length)}`);
  }

  return lines.join("\n") + "\n";
}

const isEnoent = (err: unknown): boolean =>
  typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";

/**
 * [SIDE-EFFECT]: Creates parent directories and writes the Markdown report.
 * [BOUNDARY]: Rejects ancestor symlinks, target symlinks/non-regular files, and TOCTOU identity swaps (`O_NOFOLLOW` + `dev`/`ino` before `ftruncateSync`).
 */
export function writeReportSafely(resolvedOut: string, content: string): void {
  const dir = path.dirname(resolvedOut);
  const parsed = path.parse(dir);
  let cur = parsed.root;
  const rel = dir.slice(parsed.root.length);
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        throw new Error(`Refusing to write --output beneath symlink directory: ${cur}`);
      }
    } catch (err: unknown) {
      if (isEnoent(err)) break;
      throw err;
    }
  }
  let pre: fs.BigIntStats | undefined;
  try {
    pre = fs.lstatSync(resolvedOut, { bigint: true });
    if (pre.isSymbolicLink() || !pre.isFile()) {
      throw new Error(`Refusing to write --output to symlink or non-regular file: ${resolvedOut}`);
    }
  } catch (err: unknown) {
    if (!isEnoent(err)) throw err;
  }
  fs.mkdirSync(dir, { recursive: true });
  const flags =
    pre === undefined
      ? fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0)
      : fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(resolvedOut, flags, 0o644);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || (pre !== undefined && (st.dev !== pre.dev || st.ino !== pre.ino))) {
      throw new Error(`Refusing to write --output after target identity changed: ${resolvedOut}`);
    }
    fs.ftruncateSync(fd, 0);
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}
