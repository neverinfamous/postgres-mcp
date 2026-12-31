/**
 * postgres-mcp - Badge Metrics Loader & Playwright Filter Detection
 *
 * [INTENT]: Reads coverage-summary.json and playwright-results.json to compute
 * Shields.io badge updates for README.md and DOCKER_README.md.
 * [BOUNDARY]: Enforces O_NOFOLLOW (with pre-open lstatSync + fstatSync dev/ino
 * identity pairing on Windows where O_NOFOLLOW === 0), MAX_BADGE_JSON_BYTES
 * (5 MiB), UTF-8 BOM stripping, and ENOENT (null) vs ELOOP (throw) semantics.
 * [INVARIANT]: Skips E2E badge updates whenever stats.unexpected > 0 or a
 * partial Playwright run is detected without --allow-partial; fails in
 * GITHUB_ACTIONS or --strict mode when neither metric source is produced.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const COVERAGE_BADGE_RE =
  /!\[Coverage\]\(https:\/\/img\.shields\.io\/badge\/Coverage-[0-9.]+[^)]*\.svg\)/g;
export const E2E_BADGE_RE =
  /!\[E2E\]\(https:\/\/img\.shields\.io\/badge\/E2E-[^)]+\)/g;
const SPEC_FILE_EXT_RE = /\.(spec|test)\.(?:[cm]?[jt]sx?)$/i;
const REGEX_LITERAL_RE = /^\/(.+)\/([a-z]*)$/;
const MAX_BADGE_JSON_BYTES = 5 * 1024 * 1024;
const MAX_TEST_IGNORE_REGEX_LENGTH = 256;
const UNSAFE_REGEX_PATTERN_RE = /\([^)]*[+*][^)]*\)[+*{]|\\[1-9]/;

export interface LoadBadgeMetricsOptions {
  rootDir?: string | undefined;
  argv?: readonly string[] | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  coverageOnly?: boolean | undefined;
  e2eOnly?: boolean | undefined;
  allowPartial?: boolean | undefined;
  strict?: boolean | undefined;
}

function hasCliFlag(argv: readonly string[], flag: string): boolean {
  for (const arg of argv) {
    if (arg === "--") return false;
    if (arg === flag) return true;
  }
  return false;
}

export interface BadgeMetrics {
  linesPct: number;
  coverageColor: string;
  hasCoverage: boolean;
  e2ePassing: number;
  e2eSkipped: number;
  hasE2e: boolean;
  covRegex: RegExp;
  newCovBadge: string;
  e2eRegex: RegExp;
  newE2eBadge: string;
}

const CoverageSummarySchema = z.object({
  total: z.object({
    lines: z.object({
      pct: z.number().min(0).max(100),
    }),
  }),
});

const PlaywrightProjectSchema = z.object({
  testIgnore: z.array(z.string()).optional(),
});

const PlaywrightResultsSchema = z.object({
  suites: z.array(z.unknown()).optional(),
  config: z
    .object({
      projects: z.array(PlaywrightProjectSchema).optional(),
      filteredProjects: z.array(z.unknown()).optional(),
      shard: z.unknown().nullable().optional(),
      grepInvert: z.unknown().nullable().optional(),
      grep: z.unknown().optional(),
    })
    .optional(),
  stats: z.object({
    expected: z.number().int().nonnegative().optional().default(0),
    skipped: z.number().int().nonnegative().optional().default(0),
    unexpected: z.number().int().nonnegative().optional().default(0),
  }),
});

export function getBadgeColor(percentage: number): string {
  if (percentage >= 95) return "brightgreen";
  if (percentage >= 85) return "green";
  if (percentage >= 75) return "yellowgreen";
  if (percentage >= 65) return "yellow";
  if (percentage >= 50) return "orange";
  return "red";
}

function compileTestIgnoreMatcher(
  pattern: string,
): (relPosixPath: string) => boolean {
  const literalMatch = REGEX_LITERAL_RE.exec(pattern);
  if (literalMatch !== null) {
    const body = literalMatch[1] ?? "";
    const flags = (literalMatch[2] ?? "").replace(/[gy]/g, "");
    if (
      body.length > MAX_TEST_IGNORE_REGEX_LENGTH ||
      UNSAFE_REGEX_PATTERN_RE.test(body)
    ) {
      return () => false;
    }
    try {
      const re = new RegExp(body, flags);
      return (relPosixPath: string) => re.test(relPosixPath);
    } catch {
      return () => false;
    }
  }
  return (relPosixPath: string) =>
    relPosixPath === pattern ||
    relPosixPath.endsWith(`/${pattern}`) ||
    path.posix.matchesGlob(relPosixPath, pattern);
}

export function countE2eSpecFiles(
  e2eDir: string,
  projects?: readonly { testIgnore?: readonly string[] | undefined }[],
): number {
  const rootStat = fs.lstatSync(e2eDir, { throwIfNoEntry: false });
  if (
    rootStat === undefined ||
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory()
  ) {
    return 0;
  }

  const relPaths: string[] = [];
  const stack: string[] = [e2eDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && SPEC_FILE_EXT_RE.test(entry.name)) {
        relPaths.push(path.relative(e2eDir, fullPath).replaceAll("\\", "/"));
      }
    }
  }

  if (projects === undefined || projects.length === 0) {
    return relPaths.length;
  }

  const projectMatchers = projects.map((proj) =>
    (proj.testIgnore ?? []).map((pat) => compileTestIgnoreMatcher(pat)),
  );
  return relPaths.filter((relPath) =>
    projectMatchers.some((matchers) => !matchers.some((fn) => fn(relPath))),
  ).length;
}

function hasActivePlaywrightFilter(
  config:
    | {
        projects?:
          | readonly { testIgnore?: readonly string[] | undefined }[]
          | undefined;
        filteredProjects?: readonly unknown[] | undefined;
        shard?: unknown;
        grepInvert?: unknown;
        grep?: unknown;
      }
    | undefined,
): boolean {
  if (config === undefined) return false;
  if (config.shard != null || config.grepInvert != null) return true;
  if (typeof config.grep === "string" && config.grep.length > 0) return true;
  if (Array.isArray(config.grep) && config.grep.length > 0) return true;
  if (
    typeof config.grep === "object" &&
    config.grep !== null &&
    !Array.isArray(config.grep) &&
    Object.keys(config.grep).length > 0
  ) {
    return true;
  }
  return (
    config.projects !== undefined &&
    config.filteredProjects !== undefined &&
    config.filteredProjects.length < config.projects.length
  );
}

export function isPartialPlaywrightRun(
  pw: {
    suites?: readonly unknown[] | undefined;
    config?:
      | {
          projects?:
            | readonly { testIgnore?: readonly string[] | undefined }[]
            | undefined;
          filteredProjects?: readonly unknown[] | undefined;
          shard?: unknown;
          grepInvert?: unknown;
          grep?: unknown;
        }
      | undefined;
  },
  rootDir: string,
  argv: readonly string[] = process.argv,
  totalSpecsOverride?: number,
): boolean {
  if (hasCliFlag(argv, "--allow-partial")) return false;
  if (pw.suites === undefined) return false;
  if (hasActivePlaywrightFilter(pw.config)) return true;
  const totalSpecs =
    totalSpecsOverride ??
    countE2eSpecFiles(path.join(rootDir, "tests", "e2e"), pw.config?.projects);
  return totalSpecs > 0 && pw.suites.length < totalSpecs;
}

function readOptionalJsonFile(filePath: string): string | null {
  const hasONoFollow = Boolean(fs.constants.O_NOFOLLOW);
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    const preOpenLinkStat = hasONoFollow
      ? null
      : fs.lstatSync(filePath, { bigint: true });
    if (
      preOpenLinkStat !== null &&
      (preOpenLinkStat.isSymbolicLink() || !preOpenLinkStat.isFile())
    ) {
      throw new Error(
        `Refusing to read symlink or non-regular JSON file: ${filePath}`,
      );
    }
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw new Error(
        `Refusing to read symlink or non-regular JSON file: ${filePath}`,
      );
    }
    if (
      preOpenLinkStat !== null &&
      (preOpenLinkStat.dev !== st.dev || preOpenLinkStat.ino !== st.ino)
    ) {
      throw new Error(
        `Refusing to read symlink or non-regular JSON file: ${filePath}`,
      );
    }
    if (st.size > BigInt(MAX_BADGE_JSON_BYTES)) {
      throw new Error(
        `Refusing to read oversized JSON file (${String(st.size)} bytes): ${filePath}`,
      );
    }
    const raw = fs.readFileSync(fd, "utf-8");
    return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  } catch (err: unknown) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? err.code
        : undefined;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new Error(
        `Refusing to read symlink or non-regular JSON file: ${filePath}`,
        { cause: err },
      );
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function loadPlaywrightBadgeMetrics(
  rootDir: string,
  playwrightPath: string,
  argv: readonly string[],
  allowPartial: boolean,
): { e2ePassing: number; e2eSkipped: number; hasE2e: boolean } {
  const rawPw = readOptionalJsonFile(playwrightPath);
  if (rawPw === null) {
    console.warn(`Playwright results not found at ${playwrightPath}`);
    return { e2ePassing: 0, e2eSkipped: 0, hasE2e: false };
  }
  const pw = PlaywrightResultsSchema.parse(JSON.parse(rawPw));
  if (pw.stats.unexpected > 0) {
    console.warn(
      `Skipping E2E badge update: ${String(pw.stats.unexpected)} unexpected failure(s) in Playwright results.`,
    );
    return { e2ePassing: 0, e2eSkipped: 0, hasE2e: false };
  }
  const hasFilter = hasActivePlaywrightFilter(pw.config);
  const totalSpecs =
    !allowPartial && pw.suites !== undefined && !hasFilter
      ? countE2eSpecFiles(
          path.join(rootDir, "tests", "e2e"),
          pw.config?.projects,
        )
      : 0;
  if (!allowPartial && isPartialPlaywrightRun(pw, rootDir, argv, totalSpecs)) {
    const executedSpecs = pw.suites?.length ?? 0;
    const detail = hasFilter
      ? `active Playwright filter detected; ${String(executedSpecs)} spec(s) executed`
      : `${String(executedSpecs)}/${String(totalSpecs)} specs`;
    console.warn(
      `Skipping E2E badge update: partial Playwright run (${detail}). Pass --allow-partial to override.`,
    );
    return { e2ePassing: 0, e2eSkipped: 0, hasE2e: false };
  }
  console.log(
    `Playwright E2E summary: ${String(pw.stats.expected)} passing, ${String(pw.stats.skipped)} skipped`,
  );
  return {
    e2ePassing: pw.stats.expected,
    e2eSkipped: pw.stats.skipped,
    hasE2e: true,
  };
}

export function loadBadgeMetrics(
  defaultRootDir: string,
  options: LoadBadgeMetricsOptions = {},
): BadgeMetrics {
  const rootDir = options.rootDir ?? defaultRootDir;
  const argv = options.argv ?? process.argv;
  const env = options.env ?? process.env;
  const coverageOnly =
    options.coverageOnly ?? hasCliFlag(argv, "--coverage-only");
  const e2eOnly = options.e2eOnly ?? hasCliFlag(argv, "--e2e-only");
  const allowPartial =
    options.allowPartial ?? hasCliFlag(argv, "--allow-partial");
  const includeCoverage = !e2eOnly || coverageOnly;
  const includeE2e = !coverageOnly || e2eOnly;

  const summaryPath = path.join(rootDir, "coverage", "coverage-summary.json");
  const playwrightPath = path.join(
    rootDir,
    ".test-output",
    "playwright-results.json",
  );

  let linesPct = 0;
  let coverageColor = "red";
  let hasCoverage = false;
  if (includeCoverage) {
    const rawSummary = readOptionalJsonFile(summaryPath);
    if (rawSummary !== null) {
      const summary = CoverageSummarySchema.parse(JSON.parse(rawSummary));
      linesPct = summary.total.lines.pct;
      coverageColor = getBadgeColor(linesPct);
      hasCoverage = true;
      console.log(`Coverage summary: ${String(linesPct)}% (${coverageColor})`);
    } else {
      console.warn(`Coverage summary not found at ${summaryPath}`);
    }
  }

  const { e2ePassing, e2eSkipped, hasE2e } = includeE2e
    ? loadPlaywrightBadgeMetrics(rootDir, playwrightPath, argv, allowPartial)
    : { e2ePassing: 0, e2eSkipped: 0, hasE2e: false };

  if (
    !hasCoverage &&
    !hasE2e &&
    (Boolean(env["GITHUB_ACTIONS"]) ||
      (options.strict ?? hasCliFlag(argv, "--strict")))
  ) {
    throw new Error(
      "Strict mode active: Failing because neither coverage nor E2E results were found.",
    );
  }

  return {
    linesPct,
    coverageColor,
    hasCoverage,
    e2ePassing,
    e2eSkipped,
    hasE2e,
    covRegex: COVERAGE_BADGE_RE,
    newCovBadge: `![Coverage](https://img.shields.io/badge/Coverage-${String(linesPct)}%25-${coverageColor}.svg)`,
    e2eRegex: E2E_BADGE_RE,
    newE2eBadge: `![E2E](https://img.shields.io/badge/E2E-${String(e2ePassing)}%20passing%20%C2%B7%20${String(e2eSkipped)}%20skipped-blue.svg)`,
  };
}
