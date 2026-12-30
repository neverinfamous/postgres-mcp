import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyCodeMapSections,
  buildPromptsMarkdownTable,
  buildResourcesMarkdownTable,
  buildToolsMarkdownTable,
  escapeInlineCodeCell,
  escapeTableCell,
  parseCliArgs,
  updateCodeMap,
} from "../../scripts/update-code-map.ts";
import {
  MAX_CODE_MAP_BYTES,
  ensureSrcTsResolutionHook,
  readRegularFileBounded,
  writeCodeMapAtomically,
} from "../../scripts/code-map-ts-hook.ts";

const SAMPLE_CODE_MAP = [
  "# postgres-mcp Code Map",
  "",
  "## Blast-Radius & Change-Trigger Matrix",
  "",
  "<!-- BEGIN: BLAST_RADIUS -->",
  "| Trigger | Surface |",
  "| --- | --- |",
  "| tools | scope-map |",
  "<!-- END: BLAST_RADIUS -->",
  "",
  "<!-- BEGIN: TOOL_MAPPING -->",
  "stale tools",
  "<!-- END: TOOL_MAPPING -->",
  "",
  "<!-- BEGIN: PROMPTS -->",
  "stale prompts",
  "<!-- END: PROMPTS -->",
  "",
  "<!-- BEGIN: RESOURCES -->",
  "stale resources",
  "<!-- END: RESOURCES -->",
  "",
].join("\n");

describe("scripts/update-code-map", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `postgres-mcp-codemap-${crypto.randomUUID()}-`),
    );
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    vi.restoreAllMocks();
  });

  it("parses --check, honors --, and rejects blank or unknown flags fail-closed", async () => {
    expect(parseCliArgs([])).toEqual({ ok: true, check: false });
    expect(parseCliArgs(["--"])).toEqual({ ok: true, check: false });
    expect(parseCliArgs(["--check", "--"])).toEqual({ ok: true, check: true });
    expect(parseCliArgs(["--", "--check"])).toMatchObject({ ok: false });
    expect(parseCliArgs([""])).toMatchObject({ ok: false });
    expect(parseCliArgs(["   "])).toMatchObject({ ok: false });
    expect(parseCliArgs(["--bad"])).toMatchObject({ ok: false });
    expect(await updateCodeMap({ rootDir: "   ", argv: [] })).toBe(1);
  });

  it("escapes unsafe Markdown table cell, HTML comment, and inline-code characters", () => {
    expect(escapeTableCell("a | b\nc\\d <!-- x -->")).toBe(
      "a \\| b c\\\\d &lt;!-- x --&gt;",
    );
    expect(escapeInlineCodeCell("tool`name")).toBe("tool'name");
  });

  it("builds live tool, prompt, and resource tables without throwing on stub adapter", async () => {
    const toolsMd = buildToolsMarkdownTable();
    const [promptsMd, resourcesMd] = await Promise.all([
      buildPromptsMarkdownTable(),
      buildResourcesMarkdownTable(),
    ]);

    expect(toolsMd).toContain("| **core** |");
    expect(promptsMd).toContain("`pg_query_builder`");
    expect(promptsMd).toContain("`pg_tool_index`");
    expect(resourcesMd).toContain("`postgres://schema`");
    expect(resourcesMd).toContain("`postgres://insights`");
    expect(resourcesMd).toContain("`postgres://table/{name}`");
  }, 15_000);

  it("preserves BLAST_RADIUS block, rejects malformed markers, and updates idempotently", async () => {
    const testServerDir = path.join(tmpDir, "test-server");
    fs.mkdirSync(testServerDir, { recursive: true });
    const codeMapPath = path.join(testServerDir, "code-map.md");
    fs.writeFileSync(codeMapPath, SAMPLE_CODE_MAP, "utf-8");

    expect(await updateCodeMap({ rootDir: tmpDir, argv: ["--check"] })).toBe(1);
    expect(await updateCodeMap({ rootDir: tmpDir, argv: [] })).toBe(0);
    expect(await updateCodeMap({ rootDir: tmpDir, argv: ["--check"] })).toBe(0);

    const updated = fs.readFileSync(codeMapPath, "utf-8");
    expect(updated).toContain("<!-- BEGIN: BLAST_RADIUS -->");
    expect(updated).toContain("| tools | scope-map |");
    expect(updated).toContain("`pg_query_builder`");
    expect(updated).toContain("`postgres://table/{name}`");

    const duplicate = applyCodeMapSections(
      `${SAMPLE_CODE_MAP}\n<!-- BEGIN: PROMPTS -->\n<!-- END: PROMPTS -->`,
      { toolsMd: "t\n", promptsMd: "p\n", resourcesMd: "r\n" },
    );
    expect(duplicate.ok).toBe(false);
  }, 15_000);

  it("lazy-loads esbuild idempotently and hardens bounded file reads and atomic writes", async () => {
    const hookSource = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../scripts/code-map-ts-hook.ts"),
      "utf-8",
    );
    expect(hookSource).not.toMatch(/^\s*import\s+.*from\s+["']esbuild["']/m);
    expect(hookSource).toContain('await import("esbuild")');
    expect(hookSource).toContain("fs.fchmodSync(fd, existingMode & 0o777)");

    await Promise.all([ensureSrcTsResolutionHook(), ensureSrcTsResolutionHook()]);

    const missingPath = path.join(tmpDir, "missing.md");
    expect(() => readRegularFileBounded(missingPath)).toThrow(/File not found/);
    expect(() => readRegularFileBounded(tmpDir)).toThrow(/non-regular file/);

    const oversizedPath = path.join(tmpDir, "oversized.md");
    fs.writeFileSync(oversizedPath, Buffer.alloc(MAX_CODE_MAP_BYTES + 1, 0x61));
    expect(() => readRegularFileBounded(oversizedPath)).toThrow(/safety cap/);

    const targetPath = path.join(tmpDir, "code-map.md");
    writeCodeMapAtomically(targetPath, "hello\n", 0o640);
    expect(fs.readFileSync(targetPath, "utf-8")).toBe("hello\n");
    if (process.platform !== "win32") {
      expect(fs.statSync(targetPath).mode & 0o777).toBe(0o640);
    }
    expect(fs.readdirSync(tmpDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(() =>
      writeCodeMapAtomically(path.join(tmpDir, "no-such-dir", "code-map.md"), "x", 0o644),
    ).toThrow(/non-directory parent/);
  });
});
