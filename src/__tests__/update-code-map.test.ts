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
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
});
