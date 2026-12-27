/**
 * postgres-mcp - SSoT Parity Verifier
 *
 * [INTENT]: Native-Node TypeScript verifier (non-mutating unless `--output`
 * is passed) comparing live tool, alias, prompt, and resource registries against hand-maintained checklists in
 * `test-server/test-{tool-groups,tool-groups-codemode,advanced}/` and reference
 * docs (`README.md`, `Tool-Reference.md`, `test-preflight.md`, `code-map.md`).
 * Resolves `pg.<group>.<canonical|alias>()` (plus intentional `PgApi` cross-group
 * delegation wrappers) in both `test-tool-groups-codemode/` and `test-advanced/`
 * so shorthand Code Mode calls never trigger false-positive missing-tool counts.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_GROUPS, META_GROUPS } from "../src/filtering/tool-constants.ts";
import { METHOD_ALIASES } from "../src/codemode/api/maps-aliases.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, "..");

const PG_PREFIX_RE = /^pg_/;
const HYPHEN_RE = /-/g;
const SNAKE_CAMEL_RE = /_([a-z])/g;
const STALE_COUNT_RE =
  /\b(278|284|290|300|305|310|311|312|315|318)\s+(?:tools|specialized)/gi;
const PG_TOOL_TOKEN_RE = /\bpg_[a-z0-9_]+\b/g;
const PG_CODEMODE_CALL_RE = /\bpg\.([a-z0-9_-]+)\.([a-zA-Z0-9_]+)\b/g;
const PROMPT_NAME_RE = /name:\s*"(pg_[a-z0-9_]+)"/g;
const RESOURCE_URI_RE = /uri:\s*"(postgres:\/\/[^"]+)"/g;
const SERVER_RESOURCE_URI_RE = /"(postgres:\/\/[^"]+)"/g;
const LINE_SPLIT_RE = /\r?\n/;

const SUITE_DIRS: readonly { relDir: string; allowCodeModeSyntax: boolean }[] = [
  { relDir: "test-server/test-tool-groups", allowCodeModeSyntax: false },
  { relDir: "test-server/test-tool-groups-codemode", allowCodeModeSyntax: true },
  { relDir: "test-server/test-advanced", allowCodeModeSyntax: true },
];

const DOC_FILES: readonly { relPath: string; requireAllTools: boolean }[] = [
  { relPath: "test-server/README.md", requireAllTools: false },
  { relPath: "test-server/Tool-Reference.md", requireAllTools: true },
  { relPath: "test-server/test-preflight.md", requireAllTools: false },
  { relPath: "test-server/code-map.md", requireAllTools: true },
];

const SERVER_RESOURCE_FILES: readonly string[] = [
  "src/server/resources.ts",
  "src/server/observability.ts",
  "src/server/table-resource.ts",
];

// [INVARIANT]: Intentional cross-group delegation wrappers exposed on `PgApi` in `src/codemode/api/index.ts`.
const CROSS_GROUP_WRAPPERS: Readonly<Record<string, readonly { group: string; method: string }[]>> = {
  pg_replication_status: [{ group: "monitoring", method: "replicationStatus" }],
  pg_recovery_status: [{ group: "monitoring", method: "recoveryStatus" }],
};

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
  staleCounts: StaleCountHit[];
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
  brokenAliases: string[];
  missingSourcePaths: string[];
  suites: Record<string, SuiteParityReport>;
  docs: Record<string, DocParityReport>;
}

function collectTokens(text: string): { tools: Set<string>; calls: Set<string> } {
  const tools = new Set<string>();
  PG_TOOL_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PG_TOOL_TOKEN_RE.exec(text)) !== null) tools.add(m[0]);
  const calls = new Set<string>();
  PG_CODEMODE_CALL_RE.lastIndex = 0;
  while ((m = PG_CODEMODE_CALL_RE.exec(text)) !== null) {
    calls.add(`${m[1]}.${m[2]}`);
  }
  return { tools, calls };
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

function collectStaleCounts(files: readonly { name: string; text: string }[]): StaleCountHit[] {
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
    }
  }
  return hits;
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

function scanRegexMatchesInDir(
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

function scanResources(rootDir: string, missingSourcePaths: string[]): string[] {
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

/**
 * [INVARIANT]: Never mutates repository state; returns `ok: false` on any
 * broken alias, missing source path, missing doc file (`missingFile: true`),
 * missing tool reference, or stale tool count across suites/docs.
 */
export function verifySsot(rootDir = DEFAULT_ROOT): VerifySsotReport {
  const groupEntries = Object.entries(TOOL_GROUPS);
  const allTools = new Set<string>();
  const canonicalByGroup = new Map<string, Set<string>>();

  for (const [group, tools] of groupEntries) {
    const methods = new Set<string>();
    for (const tool of tools) {
      allTools.add(tool);
      if (group !== "codemode") methods.add(toolNameToMethodName(tool, group));
    }
    if (group !== "codemode") canonicalByGroup.set(group, methods);
  }

  const brokenAliases: string[] = [];
  const aliasesByGroupAndTarget = new Map<string, Map<string, string[]>>();
  for (const [group, aliasMap] of Object.entries(METHOD_ALIASES)) {
    const canonical = canonicalByGroup.get(group);
    const byTarget = new Map<string, string[]>();
    for (const [alias, target] of Object.entries(aliasMap)) {
      if (!canonical?.has(target)) {
        brokenAliases.push(`${group}.${alias} -> ${target} (missing in ${group})`);
        continue;
      }
      const list = byTarget.get(target) ?? [];
      list.push(alias);
      byTarget.set(target, list);
    }
    aliasesByGroupAndTarget.set(group, byTarget);
  }

  const suites: Record<string, SuiteParityReport> = {};
  for (const { relDir, allowCodeModeSyntax } of SUITE_DIRS) {
    const files = readMarkdownDir(path.join(rootDir, relDir));
    const { tools: foundTools, calls: foundCalls } = collectTokens(files.map((f) => f.text).join("\n"));
    const missingTools: string[] = [];

    for (const [group, tools] of groupEntries) {
      const byTarget = aliasesByGroupAndTarget.get(group) ?? new Map<string, string[]>();
      for (const tool of tools) {
        if (tool === "pg_execute_code") continue;
        if (foundTools.has(tool)) continue;
        if (allowCodeModeSyntax && hasCodeModeCall(tool, group, toolNameToMethodName(tool, group), byTarget, foundCalls)) {
          continue;
        }
        missingTools.push(`${tool} (${group})`);
      }
    }

    suites[relDir] = {
      fileCount: files.length,
      missingTools,
      staleCounts: collectStaleCounts(files),
    };
  }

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
          const { tools: foundTools } = collectTokens(text);
          return [...allTools].filter((tool) => !foundTools.has(tool));
        })()
      : [];
    docs[relPath] = {
      missingFile: false,
      missingTools,
      staleCounts: collectStaleCounts([{ name: relPath, text }]),
    };
  }

  const missingSourcePaths: string[] = [];
  const promptNames = scanRegexMatchesInDir(
    path.join(rootDir, "src/adapters/postgresql/prompts"),
    PROMPT_NAME_RE,
    new Set(),
    missingSourcePaths,
    "src/adapters/postgresql/prompts",
  );
  const resourceUris = scanResources(rootDir, missingSourcePaths);

  const hasSuiteDrift = Object.values(suites).some((s) => s.missingTools.length > 0 || s.staleCounts.length > 0);
  const hasDocDrift = Object.values(docs).some((d) => d.missingFile || d.missingTools.length > 0 || d.staleCounts.length > 0);
  const ok = brokenAliases.length === 0 && missingSourcePaths.length === 0 && !hasSuiteDrift && !hasDocDrift;

  return {
    ok, totalTools: allTools.size, groups: groupEntries.length, metaGroups: Object.keys(META_GROUPS).length,
    prompts: promptNames.length, resources: resourceUris.length, promptNames, resourceUris,
    brokenAliases, missingSourcePaths, suites, docs,
  };
}

export function formatSsotMarkdown(report: VerifySsotReport): string {
  const lines: string[] = [
    "# postgres-mcp SSoT Inventory", "",
    `- **Status:** ${report.ok ? "PASS" : "DRIFT"}`,
    `- **Canonical Tools:** ${String(report.totalTools)} across ${String(report.groups)} groups (${String(report.groups - 1)} non-codemode / ${String(report.totalTools - 1)} in \`pg.help()\`)`,
    `- **Meta Groups:** ${String(report.metaGroups)}`,
    `- **Prompts:** ${String(report.prompts)}`,
    `- **Resource URIs Scanned:** ${String(report.resources)}`,
    `- **Broken METHOD_ALIASES:** ${String(report.brokenAliases.length)}`, "",
    "## Tool Groups",
    ...Object.entries(TOOL_GROUPS).map(([group, tools]) => `- **${group}** (${String(tools.length)}): ${tools.map((t) => `\`${t}\``).join(", ")}`), "",
    "## Prompts", ...report.promptNames.map((p) => `- \`${p}\``), "",
    "## Resources", ...report.resourceUris.map((r) => `- \`${r}\``), "",
    "## Broken METHOD_ALIASES",
    ...(report.brokenAliases.length === 0 ? ["- None"] : report.brokenAliases.map((b) => `- ${b}`)), "",
    "## Suite Parity",
  ];

  for (const [suite, info] of Object.entries(report.suites)) {
    lines.push(`### \`${suite}\` (${String(info.fileCount)} files)`);
    lines.push(`- Missing tools: ${String(info.missingTools.length)}${info.missingTools.length > 0 ? ` -> ${info.missingTools.join(", ")}` : ""}`);
    lines.push(`- Stale counts: ${String(info.staleCounts.length)}${info.staleCounts.length > 0 ? ` -> ${info.staleCounts.map((s) => `${s.file}:${String(s.line)} (${s.match})`).join(", ")}` : ""}`);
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

function writeReportSafely(resolvedOut: string, content: string): void {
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
    fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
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
    if (report.brokenAliases.length > 0) {
      console.error(`  Broken aliases: ${report.brokenAliases.join(", ")}`);
    }
    if (report.missingSourcePaths.length > 0) {
      console.error(`  Missing source paths: ${report.missingSourcePaths.join(", ")}`);
    }
    for (const [suite, info] of Object.entries(report.suites)) {
      if (info.missingTools.length > 0 || info.staleCounts.length > 0) {
        console.error(
          `  Suite ${suite}: missing=${String(info.missingTools.length)} staleCounts=${String(info.staleCounts.length)}`,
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
