import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  applyBadgesToContent,
  buildCommitInvocation,
  countE2eSpecFiles,
  getBadgeColor,
  isPartialPlaywrightRun,
  isReleaseBranch,
  loadBadgeMetrics,
  parseCliArgs,
  updateBadges,
  updateBadgeTargetFile,
} from "../../scripts/update-badges.ts";

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data), "utf-8");
}

function createSpecFiles(
  rootDir: string,
  relativePaths: readonly string[],
): void {
  for (const rel of relativePaths) {
    const fullPath = path.join(rootDir, "tests", "e2e", rel);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, "// spec\n", "utf-8");
  }
}

describe("update-badges script helpers", () => {
  let parentDir = "";
  let tempDir = "";

  beforeEach(() => {
    parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "update-badges-parent-"));
    tempDir = path.join(parentDir, "postgres-mcp");
    fs.mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    if (parentDir.length > 0 && fs.existsSync(parentDir)) {
      fs.rmSync(parentDir, { recursive: true, force: true });
    }
  });

  describe("buildCommitInvocation", () => {
    it("uses local scripts/commit.ts with tsx when both exist", () => {
      const tsxCli = path.join(tempDir, "node_modules", "tsx", "dist", "cli.mjs");
      const commitScript = path.join(tempDir, "scripts", "commit.ts");
      fs.mkdirSync(path.dirname(tsxCli), { recursive: true });
      fs.mkdirSync(path.dirname(commitScript), { recursive: true });
      fs.writeFileSync(tsxCli, "export {};\n", "utf-8");
      fs.writeFileSync(commitScript, "export {};\n", "utf-8");

      const inv = buildCommitInvocation(tempDir, [
        "README.md",
        "DOCKER_README.md",
      ]);
      expect(inv.command).toBe(process.execPath);
      expect(inv.args[0]).toBe(tsxCli);
      expect(inv.args[1]).toBe(commitScript);
      expect(inv.args).toContain("--cwd");
      expect(inv.args).toContain(tempDir);
      expect(inv.args).toContain("--msg");
      expect(inv.args).toContain("chore(docs): update test badges");
      expect(inv.args).toContain("--add");
      expect(inv.args).toContain("README.md");
      expect(inv.args).toContain("DOCKER_README.md");
    });

    it("falls back to git commit even when local or sibling .agents/scripts/commit.ts exists", () => {
      const localCommit = path.join(tempDir, ".agents", "scripts", "commit.ts");
      const siblingCommit = path.join(
        parentDir,
        "a-helper",
        ".agents",
        "scripts",
        "commit.ts",
      );
      fs.mkdirSync(path.dirname(localCommit), { recursive: true });
      fs.mkdirSync(path.dirname(siblingCommit), { recursive: true });
      fs.writeFileSync(localCommit, "export {};\n", "utf-8");
      fs.writeFileSync(siblingCommit, "export {};\n", "utf-8");

      const inv = buildCommitInvocation(tempDir, ["README.md"]);
      expect(inv.command).toBe("git");
      expect(inv.args).toEqual([
        "commit",
        "-m",
        "chore(docs): update test badges",
        "--",
        "README.md",
      ]);
    });

    it("falls back to git commit when no commit.ts runner exists", () => {
      const inv = buildCommitInvocation(tempDir, [
        "README.md",
        "DOCKER_README.md",
      ]);
      expect(inv.command).toBe("git");
      expect(inv.args).toEqual([
        "commit",
        "-m",
        "chore(docs): update test badges",
        "--",
        "README.md",
        "DOCKER_README.md",
      ]);
    });

    it("ignores symlinked local scripts/commit.ts", () => {
      const outside = path.join(parentDir, "outside-commit.ts");
      const tsxCli = path.join(tempDir, "node_modules", "tsx", "dist", "cli.mjs");
      const localCommit = path.join(tempDir, "scripts", "commit.ts");
      fs.writeFileSync(outside, "export {};\n", "utf-8");
      fs.mkdirSync(path.dirname(tsxCli), { recursive: true });
      fs.mkdirSync(path.dirname(localCommit), { recursive: true });
      fs.writeFileSync(tsxCli, "export {};\n", "utf-8");
      let linked = false;
      try {
        fs.symlinkSync(outside, localCommit, "file");
        linked = true;
      } catch {
        // Developer Mode disabled
      }
      if (linked) {
        const inv = buildCommitInvocation(tempDir, ["README.md"]);
        expect(inv.command).toBe("git");
      }
    });
  });

  describe("isReleaseBranch", () => {
    it("detects release branches from GITHUB_HEAD_REF and GITHUB_REF", () => {
      expect(
        isReleaseBranch(tempDir, { GITHUB_HEAD_REF: "release/v3.2.0" }),
      ).toBe(true);
      expect(
        isReleaseBranch(tempDir, { GITHUB_REF: "refs/heads/release/v3.2.0" }),
      ).toBe(true);
      expect(
        isReleaseBranch(tempDir, {
          GITHUB_HEAD_REF: "feat/badges",
          GITHUB_REF: "refs/heads/main",
        }),
      ).toBe(false);
    });
  });

  describe("countE2eSpecFiles & isPartialPlaywrightRun", () => {
    it("counts spec and test files recursively under tests/e2e", () => {
      createSpecFiles(tempDir, [
        "a.spec.ts",
        "nested/b.test.ts",
        "nested/helpers.ts",
        "c.spec.mts",
      ]);
      expect(countE2eSpecFiles(path.join(tempDir, "tests", "e2e"))).toBe(3);
    });

    it("detects partial Playwright runs, excludes regex/glob ignored specs, and honors filters", () => {
      createSpecFiles(tempDir, ["a.spec.ts", "b.spec.ts", "auth.spec.ts"]);
      expect(isPartialPlaywrightRun({ suites: [{}, {}] }, tempDir, [])).toBe(
        true,
      );
      expect(
        isPartialPlaywrightRun({ suites: [{}, {}, {}] }, tempDir, []),
      ).toBe(false);

      const regexProjects = [{ testIgnore: ["/auth\\./"] }];
      expect(
        countE2eSpecFiles(path.join(tempDir, "tests", "e2e"), regexProjects),
      ).toBe(2);

      const globProjects = [{ testIgnore: ["auth*.ts"] }];
      expect(
        countE2eSpecFiles(path.join(tempDir, "tests", "e2e"), globProjects),
      ).toBe(2);

      expect(
        isPartialPlaywrightRun(
          {
            suites: [{}, {}],
            config: { projects: regexProjects, filteredProjects: [{}] },
          },
          tempDir,
          [],
        ),
      ).toBe(false);
      expect(
        isPartialPlaywrightRun(
          {
            suites: [{}, {}],
            config: {
              projects: regexProjects,
              shard: { current: 1, total: 2 },
            },
          },
          tempDir,
          [],
        ),
      ).toBe(true);
    });

    it("allows partial runs when --allow-partial is passed", () => {
      createSpecFiles(tempDir, ["a.spec.ts", "b.spec.ts", "c.spec.ts"]);
      expect(
        isPartialPlaywrightRun({ suites: [{}] }, tempDir, ["--allow-partial"]),
      ).toBe(false);
    });
  });

  describe("loadBadgeMetrics", () => {
    beforeEach(() => {
      createSpecFiles(tempDir, ["a.spec.ts", "b.spec.ts", "c.spec.ts"]);
      writeJson(path.join(tempDir, "coverage", "coverage-summary.json"), {
        total: { lines: { pct: 85.26 } },
      });
      writeJson(
        path.join(tempDir, ".test-output", "playwright-results.json"),
        {
        suites: [{}, {}, {}],
        stats: { expected: 464, skipped: 0 },
      });
    });

    it("loads only coverage metrics when --coverage-only is passed", () => {
      const metrics = loadBadgeMetrics({
        rootDir: tempDir,
        argv: ["--coverage-only"],
      });
      expect(metrics.hasCoverage).toBe(true);
      expect(metrics.linesPct).toBe(85.26);
      expect(metrics.coverageColor).toBe("green");
      expect(metrics.hasE2e).toBe(false);
    });

    it("loads only E2E metrics when --e2e-only is passed", () => {
      const metrics = loadBadgeMetrics({
        rootDir: tempDir,
        argv: ["--e2e-only"],
      });
      expect(metrics.hasCoverage).toBe(false);
      expect(metrics.hasE2e).toBe(true);
      expect(metrics.e2ePassing).toBe(464);
      expect(metrics.e2eSkipped).toBe(0);
    });

    it("skips E2E metrics on partial runs unless --allow-partial is passed", () => {
      writeJson(
        path.join(tempDir, ".test-output", "playwright-results.json"),
        {
        suites: [{}],
        stats: { expected: 15, skipped: 1 },
      });
      const skipped = loadBadgeMetrics({ rootDir: tempDir, argv: [] });
      expect(skipped.hasCoverage).toBe(true);
      expect(skipped.hasE2e).toBe(false);

      const allowed = loadBadgeMetrics({
        rootDir: tempDir,
        argv: ["--allow-partial"],
      });
      expect(allowed.hasE2e).toBe(true);
      expect(allowed.e2ePassing).toBe(15);
      expect(allowed.e2eSkipped).toBe(1);
    });

    it("honors programmatic allowPartial: true even when playwright config has a filter", () => {
      writeJson(
        path.join(tempDir, ".test-output", "playwright-results.json"),
        {
          config: { grep: "smoke" },
          suites: [{}],
          stats: { expected: 12, skipped: 0, unexpected: 0 },
        },
      );
      const allowed = loadBadgeMetrics({
        rootDir: tempDir,
        argv: [],
        allowPartial: true,
      });
      expect(allowed.hasE2e).toBe(true);
      expect(allowed.e2ePassing).toBe(12);
    });

    it("throws in strict mode when neither coverage nor E2E results exist", () => {
      const emptyDir = path.join(parentDir, "empty-repo");
      fs.mkdirSync(emptyDir, { recursive: true });
      expect(() =>
        loadBadgeMetrics({ rootDir: emptyDir, argv: ["--strict"], env: {} }),
      ).toThrow(/Strict mode active/);
    });

    it("rejects symlinked JSON metrics files", () => {
      const extJson = path.join(parentDir, "outside-summary.json");
      fs.writeFileSync(
        extJson,
        JSON.stringify({ total: { lines: { pct: 80 } } }),
        "utf-8",
      );
      const covFile = path.join(tempDir, "coverage", "coverage-summary.json");
      fs.rmSync(covFile, { force: true });
      let linked = false;
      try {
        fs.symlinkSync(extJson, covFile, "file");
        linked = true;
      } catch {
        // Developer Mode disabled
      }
      if (linked) {
        expect(() =>
          loadBadgeMetrics({ rootDir: tempDir, argv: ["--coverage-only"] }),
        ).toThrow(/symlink or non-regular JSON file/);
      }
    });
  });

  describe("updateBadgeTargetFile", () => {
    it("skips missing files, preserves CRLF line endings, and rejects symlinks", () => {
      writeJson(path.join(tempDir, "coverage", "coverage-summary.json"), {
        total: { lines: { pct: 90 } },
      });
      const metrics = loadBadgeMetrics({
        rootDir: tempDir,
        argv: ["--coverage-only"],
      });
      expect(updateBadgeTargetFile("MISSING.md", metrics, tempDir)).toBe(false);

      const crlfFile = path.join(tempDir, "CRLF.md");
      fs.writeFileSync(
        crlfFile,
        "# Repo\r\n[![Coverage](https://img.shields.io/badge/Coverage-80%25-yellowgreen.svg)](https://github.com/neverinfamous/postgres-mcp)\r\n",
        "utf-8",
      );
      expect(updateBadgeTargetFile("CRLF.md", metrics, tempDir)).toBe(true);
      const updated = fs.readFileSync(crlfFile, "utf-8");
      expect(updated).toContain("\r\n");
      expect(updated).toContain("Coverage-90%25-green.svg");

      const externalTarget = path.join(parentDir, "outside.md");
      const symlinkPath = path.join(tempDir, "README.md");
      fs.writeFileSync(
        externalTarget,
        "![Coverage](https://img.shields.io/badge/Coverage-10%25-red.svg)\n",
        "utf-8",
      );
      let linked = false;
      try {
        fs.symlinkSync(externalTarget, symlinkPath, "file");
        linked = true;
      } catch {
        // Developer Mode disabled
      }
      if (linked) {
        const prevCode = process.exitCode;
        try {
          expect(updateBadgeTargetFile("README.md", metrics, tempDir)).toBe(
            false,
          );
          expect(process.exitCode).toBe(1);
          expect(fs.readFileSync(externalTarget, "utf-8")).toContain(
            "Coverage-10%25",
          );
        } finally {
          process.exitCode = prevCode;
        }
      }
    });

    it("sets process.exitCode = 1 on missing anchor in strict mode", () => {
      writeJson(path.join(tempDir, "coverage", "coverage-summary.json"), {
        total: { lines: { pct: 90 } },
      });
      const metrics = loadBadgeMetrics({
        rootDir: tempDir,
        argv: ["--coverage-only"],
      });
      fs.writeFileSync(
        path.join(tempDir, "NO_ANCHOR.md"),
        "# No badges here\n",
        "utf-8",
      );
      const prevCode = process.exitCode;
      try {
        expect(
          updateBadgeTargetFile("NO_ANCHOR.md", metrics, tempDir, true),
        ).toBe(false);
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = prevCode;
      }
    });
  });

  describe("parseCliArgs, getBadgeColor, applyBadgesToContent & updateBadges", () => {
    it("parses valid flags and rejects blank or unknown flags", () => {
      expect(parseCliArgs([])).toEqual({
        ok: true,
        strict: false,
        noCommit: false,
        coverageOnly: false,
        e2eOnly: false,
        allowPartial: false,
      });
      expect(
        parseCliArgs([
          "--strict",
          "--no-commit",
          "--coverage-only",
          "--e2e-only",
          "--allow-partial",
        ]),
      ).toEqual({
        ok: true,
        strict: true,
        noCommit: true,
        coverageOnly: true,
        e2eOnly: true,
        allowPartial: true,
      });
      expect(parseCliArgs([""])).toMatchObject({ ok: false });
      expect(parseCliArgs(["--bad"])).toMatchObject({ ok: false });
    });

    it("maps badge color thresholds and applies badges idempotently", () => {
      expect([95, 85, 75, 65, 50, 49].map((n) => getBadgeColor(n))).toEqual([
        "brightgreen",
        "green",
        "yellowgreen",
        "yellow",
        "orange",
        "red",
      ]);

      const anchor =
        "[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)";
      const cov =
        "![Coverage](https://img.shields.io/badge/Coverage-96%25-brightgreen.svg)";
      const e2e =
        "![E2E](https://img.shields.io/badge/E2E-10%20passing%20%C2%B7%200%20skipped-blue.svg)";
      const inserted = applyBadgesToContent(`# Repo\n${anchor}\n`, {
        coverageBadge: cov,
        e2eBadge: e2e,
      });
      expect(inserted.changed).toBe(true);
      expect(inserted.missingCoverageAnchor).toBe(false);
      expect(inserted.missingE2eAnchor).toBe(false);
      expect(inserted.content).toContain(cov);
      expect(inserted.content).toContain(e2e);
      expect(
        applyBadgesToContent(inserted.content, {
          coverageBadge: cov,
          e2eBadge: e2e,
        }).changed,
      ).toBe(false);

      const linkedCov =
        "[![Coverage](https://img.shields.io/badge/Coverage-85.26%25-green.svg)](https://github.com/neverinfamous/postgres-mcp)";
      const updatedCov =
        "![Coverage](https://img.shields.io/badge/Coverage-88.1%25-green.svg)";
      expect(
        applyBadgesToContent(linkedCov, { coverageBadge: updatedCov }).content,
      ).toContain(updatedCov);

      const noAnchor = applyBadgesToContent("# No Anchor\n", {
        coverageBadge: cov,
        e2eBadge: e2e,
      });
      expect(noAnchor.missingCoverageAnchor).toBe(true);
      expect(noAnchor.missingE2eAnchor).toBe(true);
    });

    it("handles --no-commit, auto-commit via git fallback, idempotency, release branch skip, and bad flags", () => {
      const prevExitCode = process.exitCode;
      const errSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const logSpy = vi
        .spyOn(console, "log")
        .mockImplementation(() => undefined);
      try {
        const readmePath = path.join(tempDir, "README.md");
        fs.writeFileSync(
          readmePath,
          "# Repo\n[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)\n",
          "utf-8",
        );
        writeJson(path.join(tempDir, "coverage", "coverage-summary.json"), {
          total: { lines: { pct: 96 } },
        });
        const execFn = vi.fn();

        // Release branch skips everything
        expect(
          updateBadges({
            rootDir: tempDir,
            argv: ["--coverage-only"],
            env: { GITHUB_HEAD_REF: "release/v3.2.0" },
            execFn,
          }),
        ).toBe(0);
        expect(execFn).not.toHaveBeenCalled();

        // --no-commit updates file without committing
        expect(
          updateBadges({
            rootDir: tempDir,
            argv: ["--coverage-only", "--no-commit"],
            env: {},
            execFn,
          }),
        ).toBe(0);
        expect(execFn).not.toHaveBeenCalled();
        expect(fs.readFileSync(readmePath, "utf-8")).toContain(
          "Coverage-96%25-brightgreen.svg",
        );

        // Idempotent re-run skips commit
        expect(
          updateBadges({
            rootDir: tempDir,
            argv: ["--coverage-only"],
            env: {},
            execFn,
          }),
        ).toBe(0);
        expect(execFn).not.toHaveBeenCalled();

        // Changed metric auto-commits (git add + git commit fallback)
        writeJson(path.join(tempDir, "coverage", "coverage-summary.json"), {
          total: { lines: { pct: 97.5 } },
        });
        expect(
          updateBadges({
            rootDir: tempDir,
            argv: ["--coverage-only"],
            env: {},
            execFn,
          }),
        ).toBe(0);
        expect(execFn).toHaveBeenCalledTimes(2);
        expect(execFn).toHaveBeenNthCalledWith(
          1,
          "git",
          ["add", "--", "README.md"],
          tempDir,
        );
        expect(execFn).toHaveBeenNthCalledWith(
          2,
          "git",
          [
            "commit",
            "-m",
            "chore(docs): update test badges",
            "--",
            "README.md",
          ],
          tempDir,
        );

        // Unknown flag returns 1
        expect(
          updateBadges({ rootDir: tempDir, argv: ["--bad"], env: {} }),
        ).toBe(1);
        expect(process.exitCode).toBe(1);

        // Playwright results with unexpected failures must not update E2E badge
        writeJson(
          path.join(tempDir, ".test-output", "playwright-results.json"),
          {
            stats: { expected: 716, skipped: 0, unexpected: 1 },
          },
        );
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const metrics = loadBadgeMetrics({
            rootDir: tempDir,
            argv: ["--e2e-only", "--allow-partial"],
            env: {},
          });
          expect(metrics.hasE2e).toBe(false);
          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining("1 unexpected failure(s)"),
          );
        } finally {
          warnSpy.mockRestore();
        }
      } finally {
        process.exitCode = prevExitCode;
        errSpy.mockRestore();
        logSpy.mockRestore();
      }
    });

    it("stops scanning flags at '--' and honors options.strict in loadBadgeMetrics", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(() =>
          loadBadgeMetrics({
            rootDir: tempDir,
            argv: ["--", "--strict"],
            env: {},
          }),
        ).not.toThrow();
        expect(() =>
          loadBadgeMetrics({
            rootDir: tempDir,
            argv: [],
            env: {},
            strict: true,
          }),
        ).toThrow("Strict mode active");
        writeJson(
          path.join(tempDir, ".test-output", "playwright-results.json"),
          {
            suites: [],
            stats: { expected: 1, skipped: 0, unexpected: 0 },
          },
        );
        createSpecFiles(tempDir, ["a.spec.ts"]);
        expect(
          isPartialPlaywrightRun(
            { suites: [] },
            tempDir,
            ["--", "--allow-partial"],
            1,
          ),
        ).toBe(true);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});
