/**
 * [INTENT]: Updates test and coverage badges in `README.md` and `DOCKER_README.md`.
 * [SIDE-EFFECT]: Modifies badge Markdown files in place and auto-commits unless `--no-commit`, `GITHUB_ACTIONS` is set, or on a release branch.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  autoCommitDirtyBadgeFiles,
  buildCommitInvocation,
  isReleaseBranch,
} from "./update-badges-commit.ts";
import type { CommitInvocation, ExecRunner } from "./update-badges-commit.ts";
import {
  COVERAGE_BADGE_RE,
  countE2eSpecFiles,
  E2E_BADGE_RE,
  getBadgeColor,
  isPartialPlaywrightRun,
  loadBadgeMetrics as loadBadgeMetricsFromRoot,
} from "./update-badges-metrics.ts";
import type {
  BadgeMetrics,
  LoadBadgeMetricsOptions,
} from "./update-badges-metrics.ts";

export {
  buildCommitInvocation,
  countE2eSpecFiles,
  getBadgeColor,
  isPartialPlaywrightRun,
  isReleaseBranch,
};
export type {
  BadgeMetrics,
  CommitInvocation,
  ExecRunner,
  LoadBadgeMetricsOptions,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, "..");

const TARGET_DOC_FILES = ["README.md", "DOCKER_README.md"] as const;
const LICENSE_ANCHOR_RE = /(\[!\[License: MIT\]\([^)]+\)\]\([^)]+\))/;
const CRLF_RE = /\r\n/g;

export type ParsedBadgeArgs =
  | {
      ok: true;
      strict: boolean;
      noCommit: boolean;
      coverageOnly: boolean;
      e2eOnly: boolean;
      allowPartial: boolean;
    }
  | { ok: false; error: string };

export interface BadgeApplyOptions {
  coverageBadge?: string | undefined;
  e2eBadge?: string | undefined;
}

export interface BadgeApplyResult {
  content: string;
  changed: boolean;
  missingCoverageAnchor: boolean;
  missingE2eAnchor: boolean;
}

export interface UpdateBadgesOptions {
  rootDir?: string | undefined;
  argv?: readonly string[] | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  execFn?: ExecRunner | undefined;
}

export function parseCliArgs(argv: readonly string[]): ParsedBadgeArgs {
  let strict = false;
  let noCommit = false;
  let coverageOnly = false;
  let e2eOnly = false;
  let allowPartial = false;

  let endOfOptions = false;
  for (const arg of argv) {
    if (arg.trim() === "") {
      return {
        ok: false,
        error:
          'Blank argument is not allowed. Supported flags: "--strict", "--no-commit", "--coverage-only", "--e2e-only", "--allow-partial".',
      };
    }
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg === "--strict") strict = true;
    else if (!endOfOptions && arg === "--no-commit") noCommit = true;
    else if (!endOfOptions && arg === "--coverage-only") coverageOnly = true;
    else if (!endOfOptions && arg === "--e2e-only") e2eOnly = true;
    else if (!endOfOptions && arg === "--allow-partial") allowPartial = true;
    else {
      return {
        ok: false,
        error: `Unknown argument "${arg}". Supported flags: "--strict", "--no-commit", "--coverage-only", "--e2e-only", "--allow-partial".`,
      };
    }
  }

  return { ok: true, strict, noCommit, coverageOnly, e2eOnly, allowPartial };
}

function replaceAllRegexSinglePass(
  content: string,
  re: RegExp,
  replacement: string,
): { content: string; matched: boolean; changed: boolean } {
  re.lastIndex = 0;
  let matched = false;
  let out = "";
  let lastPos = 0;
  let match = re.exec(content);
  while (match !== null) {
    matched = true;
    if (match[0] !== replacement) {
      out += content.slice(lastPos, match.index) + replacement;
      lastPos = match.index + match[0].length;
    }
    if (match[0].length === 0) re.lastIndex += 1;
    match = re.exec(content);
  }
  if (lastPos === 0) return { content, matched, changed: false };
  return { content: out + content.slice(lastPos), matched, changed: true };
}

function insertAfterIndex(
  content: string,
  insertAt: number,
  badge: string,
): string {
  return `${content.slice(0, insertAt)} ${badge}${content.slice(insertAt)}`;
}

function applySingleBadge(
  content: string,
  re: RegExp,
  badge: string,
  afterBadge?: string,
): { content: string; missingAnchor: boolean } {
  const existing = replaceAllRegexSinglePass(content, re, badge);
  if (existing.matched) {
    return { content: existing.content, missingAnchor: false };
  }
  if (afterBadge !== undefined && afterBadge.length > 0) {
    const idx = content.indexOf(afterBadge);
    if (idx !== -1) {
      return {
        content: insertAfterIndex(content, idx + afterBadge.length, badge),
        missingAnchor: false,
      };
    }
  }
  const anchorMatch = LICENSE_ANCHOR_RE.exec(content);
  if (anchorMatch !== null) {
    return {
      content: insertAfterIndex(
        content,
        anchorMatch.index + anchorMatch[0].length,
        badge,
      ),
      missingAnchor: false,
    };
  }
  return { content, missingAnchor: true };
}

export function applyBadgesToContent(
  rawContent: string,
  options: BadgeApplyOptions,
): BadgeApplyResult {
  const originalNormalized = rawContent.includes("\r")
    ? rawContent.replace(CRLF_RE, "\n")
    : rawContent;
  let updated = originalNormalized;
  let missingCoverageAnchor = false;
  let missingE2eAnchor = false;

  if (options.coverageBadge) {
    const covRes = applySingleBadge(
      updated,
      COVERAGE_BADGE_RE,
      options.coverageBadge,
    );
    updated = covRes.content;
    missingCoverageAnchor = covRes.missingAnchor;
  }

  if (options.e2eBadge) {
    const e2eRes = applySingleBadge(
      updated,
      E2E_BADGE_RE,
      options.e2eBadge,
      options.coverageBadge,
    );
    updated = e2eRes.content;
    missingE2eAnchor = e2eRes.missingAnchor;
  }

  return {
    content: updated,
    changed: updated !== originalNormalized,
    missingCoverageAnchor,
    missingE2eAnchor,
  };
}

export function loadBadgeMetrics(
  options: LoadBadgeMetricsOptions = {},
): BadgeMetrics {
  return loadBadgeMetricsFromRoot(DEFAULT_ROOT_DIR, options);
}

interface TargetUpdateResult {
  updated: boolean;
  failed: boolean;
}

/**
 * [BOUNDARY]: Updates a badge target file using O_NOFOLLOW + lstat/fstat dev/ino symlink guards.
 * [SIDE-EFFECT]: Writes in-place via ftruncateSync (EOL-preserving) and sets process.exitCode = 1 on failure.
 */
function updateBadgeTargetFileWithStatus(
  file: string,
  metrics: BadgeMetrics,
  rootDir: string,
  isStrict: boolean,
): TargetUpdateResult {
  const filePath = path.join(rootDir, file);
  const openFlags = fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    if (!fs.constants.O_NOFOLLOW) {
      const preStat = fs.lstatSync(filePath, { bigint: true });
      if (preStat.isSymbolicLink() || !preStat.isFile()) {
        console.error(
          `Failed updating ${file}: target is a symlink or non-regular file.`,
        );
        process.exitCode = 1;
        return { updated: false, failed: true };
      }
      fd = fs.openSync(filePath, openFlags);
      const fileStat = fs.fstatSync(fd, { bigint: true });
      if (
        !fileStat.isFile() ||
        (preStat.ino !== 0n &&
          (fileStat.dev !== preStat.dev || fileStat.ino !== preStat.ino))
      ) {
        console.error(
          `Failed updating ${file}: target is a symlink or non-regular file.`,
        );
        process.exitCode = 1;
        return { updated: false, failed: true };
      }
    } else {
      fd = fs.openSync(filePath, openFlags);
      const fileStat = fs.fstatSync(fd, { bigint: true });
      if (!fileStat.isFile()) {
        console.error(
          `Failed updating ${file}: target is a symlink or non-regular file.`,
        );
        process.exitCode = 1;
        return { updated: false, failed: true };
      }
    }
    if (!metrics.hasCoverage && !metrics.hasE2e) {
      console.log(`Badges in ${file} are already up-to-date.`);
      return { updated: false, failed: false };
    }
    const rawContent = fs.readFileSync(fd, "utf-8");
    const applied = applyBadgesToContent(rawContent, {
      coverageBadge: metrics.hasCoverage ? metrics.newCovBadge : undefined,
      e2eBadge: metrics.hasE2e ? metrics.newE2eBadge : undefined,
    });
    if (applied.missingCoverageAnchor || applied.missingE2eAnchor) {
      const missingKind = applied.missingCoverageAnchor ? "coverage" : "E2E";
      console.warn(
        `Could not find anchor to insert ${missingKind} badge in ${file}`,
      );
      if (isStrict) {
        console.error(
          `Strict mode active: could not find anchor to insert ${missingKind} badge in ${file}.`,
        );
        process.exitCode = 1;
        return { updated: false, failed: true };
      }
    }
    if (!applied.changed) {
      console.log(`Badges in ${file} are already up-to-date.`);
      return { updated: false, failed: false };
    }
    const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
    const eolRestored =
      eol === "\r\n" ? applied.content.replace(/\n/g, eol) : applied.content;
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, eolRestored, 0, "utf-8");
    console.log(`Updated badges in ${file}`);
    return { updated: true, failed: false };
  } catch (err: unknown) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? err.code
        : undefined;
    if (code === "ENOENT") {
      console.warn(`Skipped updating ${file}: File not found.`);
      return { updated: false, failed: false };
    }
    if (code === "ELOOP") {
      console.error(
        `Failed updating ${file}: target is a symlink or non-regular file.`,
      );
      process.exitCode = 1;
      return { updated: false, failed: true };
    }
    console.error(
      `Failed updating ${file}: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
    return { updated: false, failed: true };
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

export function updateBadgeTargetFile(
  file: string,
  metrics: BadgeMetrics,
  rootDir: string = DEFAULT_ROOT_DIR,
  strictOverride = false,
): boolean {
  return updateBadgeTargetFileWithStatus(file, metrics, rootDir, strictOverride)
    .updated;
}

export function updateBadges(options: UpdateBadgesOptions = {}): number {
  if (options.rootDir !== undefined && options.rootDir.trim() === "") {
    console.error("❌ Invalid rootDir: path must not be blank");
    process.exitCode = 1;
    return 1;
  }
  const rootDir = options.rootDir ?? DEFAULT_ROOT_DIR;
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    console.error(`❌ ${parsed.error}`);
    process.exitCode = 1;
    return 1;
  }

  if (isReleaseBranch(rootDir, env)) {
    console.log("Release branch detected. Skipping badge updates entirely.");
    return 0;
  }

  const isStrict = Boolean(env["GITHUB_ACTIONS"]) || parsed.strict;
  let metrics: BadgeMetrics;
  try {
    metrics = loadBadgeMetrics({
      rootDir,
      argv,
      env,
      coverageOnly: parsed.coverageOnly,
      e2eOnly: parsed.e2eOnly,
      allowPartial: parsed.allowPartial,
      strict: parsed.strict,
    });
  } catch (err: unknown) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return 1;
  }

  const updatedFiles: string[] = [];
  let hasTargetFailure = false;
  for (const file of TARGET_DOC_FILES) {
    const res = updateBadgeTargetFileWithStatus(
      file,
      metrics,
      rootDir,
      isStrict,
    );
    if (res.updated) updatedFiles.push(file);
    if (res.failed) hasTargetFailure = true;
  }
  if (hasTargetFailure) return 1;

  if (!parsed.noCommit) {
    const committed = autoCommitDirtyBadgeFiles(
      TARGET_DOC_FILES,
      updatedFiles,
      rootDir,
      env,
      options.execFn,
    );
    if (!committed) {
      process.exitCode = 1;
      return 1;
    }
  }
  return 0;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) return false;
  const norm = (p: string): string =>
    process.platform === "win32"
      ? path.resolve(p).toLowerCase()
      : path.resolve(p);
  return norm(entry) === norm(__filename);
}

if (isMainModule()) {
  process.exitCode = updateBadges();
}
