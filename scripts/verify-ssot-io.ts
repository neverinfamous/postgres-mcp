/**
 * postgres-mcp - SSoT Verifier Markdown Formatter & Safe Report Writer
 *
 * [INTENT]: Cohesive formatting, alias validation (`METHOD_ALIASES` / `TOP_LEVEL_ALIASES`),
 * param-map validation (`validateParamMaps`), `GROUP_EXAMPLES` callable-method validation
 * (`validateGroupExamples`), prompt/resource source scanning (`scanRegexMatchesInDir` /
 * `scanResources`), and symlink/TOCTOU-safe read/write helpers (`readRegularFileNoFollow`,
 * `writeReportSafely`) for `scripts/verify-ssot.ts`.
 * [BOUNDARY]: Native-Node TypeScript type-stripping compatible (no enums/param props).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { TOOL_GROUPS } from "../src/filtering/tool-constants.ts";
import { METHOD_ALIASES } from "../src/codemode/api/maps-aliases.ts";
import { GROUP_EXAMPLES } from "../src/codemode/api/maps-examples.ts";
import {
  ARRAY_WRAP_MAP,
  OBJECT_WRAP_MAP,
  POSITIONAL_PARAM_MAP,
} from "../src/codemode/api/maps-params.ts";
import { TOP_LEVEL_ALIASES_PART_1 } from "../src/codemode/api/aliases-part1.ts";
import { TOP_LEVEL_ALIASES_PART_2 } from "../src/codemode/api/aliases-part2.ts";
import {
  CROSS_GROUP_WRAPPERS,
  HAND_WIRED_GROUP_METHODS,
} from "./verify-ssot-wrappers.ts";
import { stripTsComments } from "./verify-ssot-probes.ts";
import type { VerifySsotReport } from "./verify-ssot-types.ts";

const TOP_LEVEL_ALIASES = [...TOP_LEVEL_ALIASES_PART_1, ...TOP_LEVEL_ALIASES_PART_2];
const EXAMPLE_CALL_RE = /\bpg\.([a-z0-9_-]+)\.([a-zA-Z0-9_]+)\b/g;
const RESOURCE_URI_RE = /uri:\s*"(postgres:\/\/[^"]+)"/g;
const SERVER_RESOURCE_URI_RE = /"(postgres:\/\/[^"]+)"/g;
const SERVER_RESOURCE_FILES: readonly string[] = [
  "src/server/resources.ts",
  "src/server/observability.ts",
  "src/server/table-resource.ts",
];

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
 * no group-name collision, target resolves to a canonical method, same-group alias,
 * or hand-wired/cross-group wrapper via `wrappersByGroup`).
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
      if (alias === "help") {
        brokenAliases.push(`${group}.${alias} collides with built-in pg.${group}.help()`);
        continue;
      }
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
    if (entry.bindingName === "help") {
      brokenAliases.push(`top-level ${entry.bindingName} collides with built-in pg.help()`);
    }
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
      aliasNamesByGroup.get(entry.group)?.has(entry.methodName) === true ||
      wrappersByGroup.get(entry.group)?.has(entry.methodName) === true;
    if (!validTarget) {
      brokenAliases.push(`top-level ${entry.bindingName} -> ${entry.group}.${entry.methodName} (missing target)`);
    }
  }

  return { brokenAliases, aliasesByGroupAndTarget, aliasNamesByGroup, topLevelBindingNames: seenTopLevelBindings };
}

/**
 * Validate `POSITIONAL_PARAM_MAP`, `ARRAY_WRAP_MAP`, and `OBJECT_WRAP_MAP` keys
 * resolve to a canonical method, `METHOD_ALIASES` entry, hand-wired/cross-group wrapper,
 * or `TOP_LEVEL_ALIASES` binding. Qualified `group.method` keys must belong to `group`.
 */
export function validateParamMaps(
  canonicalByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  aliasNamesByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  wrappersByGroup: ReadonlyMap<string, ReadonlySet<string>>,
  topLevelBindingNames: ReadonlySet<string>,
  overrides?: {
    positionalParamMap?: Readonly<Record<string, unknown>>;
    arrayWrapMap?: Readonly<Record<string, unknown>>;
    objectWrapMap?: Readonly<Record<string, unknown>>;
  },
): string[] {
  const allCallableMethods = new Set<string>(topLevelBindingNames);
  for (const map of [canonicalByGroup, aliasNamesByGroup, wrappersByGroup]) {
    for (const methods of map.values()) {
      for (const method of methods) allCallableMethods.add(method);
    }
  }
  const issues: string[] = [];
  const entries: readonly [string, Readonly<Record<string, unknown>>][] = [
    ["POSITIONAL_PARAM_MAP", overrides?.positionalParamMap ?? POSITIONAL_PARAM_MAP],
    ["ARRAY_WRAP_MAP", overrides?.arrayWrapMap ?? ARRAY_WRAP_MAP],
    ["OBJECT_WRAP_MAP", overrides?.objectWrapMap ?? OBJECT_WRAP_MAP],
  ];
  for (const [mapName, map] of entries) {
    for (const key of Object.keys(map)) {
      const dot = key.indexOf(".");
      if (dot === -1) {
        if (!allCallableMethods.has(key)) {
          issues.push(`${mapName}: ${key} (unknown method)`);
        }
        continue;
      }
      if (dot === 0 || dot === key.length - 1 || key.indexOf(".", dot + 1) !== -1) {
        issues.push(`${mapName}: ${key} (unknown method)`);
        continue;
      }
      const group = key.slice(0, dot);
      const method = key.slice(dot + 1);
      const valid =
        canonicalByGroup.has(group) &&
        (canonicalByGroup.get(group)?.has(method) === true ||
          aliasNamesByGroup.get(group)?.has(method) === true ||
          wrappersByGroup.get(group)?.has(method) === true);
      if (!valid) issues.push(`${mapName}: ${key} (unknown method)`);
    }
  }
  return issues;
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
  assertNoSymlinkAncestors(path.dirname(path.resolve(dirPath)), "read source directory");
  let entries: string[];
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing non-directory or symlinked source path: ${dirPath}`);
    }
    entries = fs.readdirSync(dirPath);
  } catch (err: unknown) {
    if (isMissingPathErr(err)) {
      missingSourcePaths.push(relLabel);
      return [];
    }
    throw err;
  }
  const found = new Set<string>();
  for (const entry of entries) {
    if (!entry.endsWith(".ts") || entry.includes(".test.") || excludeNames.has(entry)) {
      continue;
    }
    const content = readRegularFileNoFollow(path.join(dirPath, entry));
    if (content === undefined) continue;
    const stripped = stripTsComments(content);
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(stripped)) !== null) {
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
    const content = readRegularFileNoFollow(path.join(rootDir, relPath));
    if (content === undefined) {
      missingSourcePaths.push(relPath);
      continue;
    }
    const stripped = stripTsComments(content);
    SERVER_RESOURCE_URI_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SERVER_RESOURCE_URI_RE.exec(stripped)) !== null) {
      const captured = match[1];
      if (captured !== undefined) uris.add(captured);
    }
  }
  return [...uris].sort();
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
    lines.push(`- Relaxed Code Mode probe drift: ${String(info.relaxedCodeModeProbes.length)}${info.relaxedCodeModeProbes.length > 0 ? ` -> ${info.relaxedCodeModeProbes.map((s) => `${s.file}:${String(s.line)} (${s.match})`).join(", ")}` : ""}`);
    lines.push(`- Unresolved checklist refs: ${String(info.unresolvedRefs.length)}${info.unresolvedRefs.length > 0 ? ` -> ${info.unresolvedRefs.map((s) => `${s.file}:${String(s.line)} (${s.match})`).join(", ")}` : ""}`);
    lines.push(`- Temp object prefix drift: ${String(info.tempObjectPrefixDrift.length)}${info.tempObjectPrefixDrift.length > 0 ? ` -> ${info.tempObjectPrefixDrift.map((s) => `${s.file}:${String(s.line)} (${s.match})`).join(", ")}` : ""}`);
  }

  lines.push("", "## Doc Parity");
  for (const [doc, info] of Object.entries(report.docs)) {
    const missingTag = info.missingFile ? "missingFile=true, " : "";
    const unknownTag = info.unknownTools.length > 0 ? `, unknownTools=${String(info.unknownTools.length)} (${info.unknownTools.join(", ")})` : "";
    lines.push(`- \`${doc}\`: ${missingTag}missing=${String(info.missingTools.length)}, staleCounts=${String(info.staleCounts.length)}${unknownTag}`);
  }

  return lines.join("\n") + "\n";
}

const isEnoent = (err: unknown): boolean =>
  typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";

export const isMissingPathErr = (err: unknown): boolean =>
  typeof err === "object" &&
  err !== null &&
  "code" in err &&
  (err.code === "ENOENT" || err.code === "ENOTDIR");

export function assertNoSymlinkAncestors(dir: string, action = "write --output"): void {
  const parsed = path.parse(dir);
  let cur = parsed.root;
  const rel = dir.slice(parsed.root.length);
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        throw new Error(`Refusing to ${action} beneath symlink directory: ${cur}`);
      }
    } catch (err: unknown) {
      if (isEnoent(err)) break;
      throw err;
    }
  }
}

/**
 * [BOUNDARY]: Reads a regular non-symlink UTF-8 file without `existsSync` TOCTOU
 * (`O_NOFOLLOW` + `fstatSync` + post-open `lstatSync` `dev`/`ino` pairing). Returns `undefined`
 * on `ENOENT` or `ENOTDIR`; throws on symlinks, non-regular files, or identity swaps.
 */
export function readRegularFileNoFollow(filePath: string): string | undefined {
  const resolvedParent = path.dirname(path.resolve(filePath));
  assertNoSymlinkAncestors(resolvedParent, "read file");
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (err: unknown) {
    if (isMissingPathErr(err)) return undefined;
    throw err;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw new Error(`Refusing to read symlink or non-regular file: ${filePath}`);
    }
    assertNoSymlinkAncestors(resolvedParent, "read file");
    const post = fs.lstatSync(filePath, { bigint: true });
    if (
      post.isSymbolicLink() ||
      !post.isFile() ||
      st.dev !== post.dev ||
      st.ino !== post.ino
    ) {
      throw new Error(`Refusing to read symlink or file after identity changed: ${filePath}`);
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * [SIDE-EFFECT]: Creates parent directories and writes the Markdown report.
 * [BOUNDARY]: Rejects ancestor symlinks, target symlinks/non-regular files, and TOCTOU identity swaps (`O_NOFOLLOW` + `dev`/`ino` before `ftruncateSync`).
 */
export function writeReportSafely(resolvedOut: string, content: string): void {
  const dir = path.dirname(resolvedOut);
  assertNoSymlinkAncestors(dir);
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
  assertNoSymlinkAncestors(dir);
  const flags =
    pre === undefined
      ? fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0)
      : fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(resolvedOut, flags, 0o644);
  try {
    assertNoSymlinkAncestors(dir);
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
