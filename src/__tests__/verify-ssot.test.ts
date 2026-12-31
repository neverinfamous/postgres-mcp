import { describe, it, expect } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  formatSsotMarkdown,
  parseCliArgs,
  toolNameToMethodName,
  verifySsot,
} from "../../scripts/verify-ssot.ts";
import {
  collectWrapperMethodsByGroup,
  scanRegexMatchesInDir,
  scanResources,
  validateAliases,
  validateGroupExamples,
  validateParamMaps,
} from "../../scripts/verify-ssot-io.ts";
import {
  collectTempObjectPrefixDrift,
  collectToolReferenceSectionDrift,
  collectUnresolvedChecklistRefs,
  stripTsComments,
} from "../../scripts/verify-ssot-probes.ts";
import {
  collectDirectToolInvocations,
  collectRelaxedCodeModeProbeDrift,
  collectStaleCounts,
  collectStrictDirectProbeDrift,
  collectTokens,
  collectUnknownToolInvocations,
  extractChecklistGroup,
  sliceChecklistBody,
  verifyWrapperDefinitionsInSource,
} from "../../scripts/verify-ssot-checks.ts";
import { TOOL_GROUPS } from "../filtering/tool-constants.js";

const ALL_CODEMODE_CALLS = Object.entries(TOOL_GROUPS)
  .filter(([g]) => g !== "codemode")
  .flatMap(([g, tools]) =>
    tools.map((t) => `pg.${g}.${toolNameToMethodName(t, g)}()`),
  );

describe("scripts/verify-ssot.ts", () => {
  describe("parseCliArgs", () => {
    it("accepts default, --json, and --output flags", () => {
      expect(parseCliArgs([])).toEqual({
        ok: true,
        json: false,
        outputPath: undefined,
      });
      expect(parseCliArgs(["--json", "--output", "out/ssot.md"])).toEqual({
        ok: true,
        json: true,
        outputPath: "out/ssot.md",
      });
    });

    it("rejects blank, NUL, unknown, missing-value, and positional args", () => {
      expect(parseCliArgs([""]).ok).toBe(false);
      expect(parseCliArgs(["--output", ""]).ok).toBe(false);
      expect(parseCliArgs(["--output"]).ok).toBe(false);
      expect(parseCliArgs(["--output", "bad\0path.md"]).ok).toBe(false);
      expect(parseCliArgs(["--unknown"]).ok).toBe(false);
      expect(parseCliArgs(["--", "extra.md"]).ok).toBe(false);
    });
  });

  describe("toolNameToMethodName", () => {
    it("strips pg_ and group prefix before camelCasing", () => {
      expect(toolNameToMethodName("pg_read_query", "core")).toBe("readQuery");
      expect(toolNameToMethodName("pg_jsonb_extract", "jsonb")).toBe("extract");
      expect(toolNameToMethodName("pg_bouncer_pools", "pgbouncer")).toBe(
        "bouncerPools",
      );
      expect(toolNameToMethodName("pg_backrest_info", "pgbackrest")).toBe(
        "backrestInfo",
      );
      expect(toolNameToMethodName("pg_patroni_status", "patroni")).toBe(
        "status",
      );
    });
  });

  describe("verifySsot (live repo)", () => {
    it("passes with zero broken aliases and zero missing tools across all suites including test-advanced", () => {
      const report = verifySsot();
      expect(report.ok).toBe(true);
      expect(report.totalTools).toBe(320);
      expect(report.groups).toBe(29);
      expect(report.duplicateTools).toEqual([]);
      expect(report.brokenAliases).toEqual([]);
      expect(report.brokenExamples).toEqual([]);
      expect(report.suiteFileCountMismatch).toBe(false);

      for (const suite of [
        "test-server/test-tool-groups",
        "test-server/test-tool-groups-codemode",
        "test-server/test-advanced",
      ]) {
        expect(report.suites[suite]?.missingTools).toEqual([]);
        expect(report.suites[suite]?.unresolvedCalls).toEqual([]);
        expect(report.suites[suite]?.staleCounts).toEqual([]);
        expect(report.suites[suite]?.strictDirectProbes).toEqual([]);
        expect(report.suites[suite]?.relaxedCodeModeProbes).toEqual([]);
        expect(report.suites[suite]?.unresolvedRefs).toEqual([]);
      }

      const md = formatSsotMarkdown(report);
      expect(md).toContain("# postgres-mcp SSoT Inventory");
      expect(md).toContain("- **Status:** PASS");
    });

    it("flags strict unknown-key direct-MCP probes unless stripped-key success is allowed", () => {
      const hits = collectStrictDirectProbeDrift([
        {
          name: "README.md",
          text: 'pg_cron_create_extension({unexpectedKey: true}) -> code: "VALIDATION_ERROR"',
        },
        {
          name: "test-tool-group-sample.md",
          text: [
            '1. 🔴 `pg_cron_create_extension({unexpectedKey: true})` → `{success: false, code: "VALIDATION_ERROR"}` (`.strict()`)',
            '2. 🔴 `pg_system_health({unexpectedKey: true})` → verify handler returns `{success: true}`',
            '3. 🔴 `pg_pgcrypto_create_extension({unexpected: true})` → verify valid defaults or structured `VALIDATION_ERROR`',
            '4. 🔴 `pg_connection_pool_optimize({unknownKey: true})` → verify clean handling',
            '5. 🔴 `pg_connection_pool_optimize({unknownKey: true})` → verify structured `VALIDATION_ERROR`',
          ].join("\n"),
        },
      ]);
      expect(hits).toEqual([
        {
          file: "test-tool-group-sample.md",
          line: 1,
          match: "pg_cron_create_extension({unexpectedKey:",
        },
        {
          file: "test-tool-group-sample.md",
          line: 5,
          match: "pg_connection_pool_optimize({unknownKey:",
        },
      ]);
    });

    it("flags relaxed unknown-key Code Mode probes unless strict validation is expected", () => {
      const hits = collectRelaxedCodeModeProbeDrift([
        {
          name: "README.md",
          text: "pg.admin.reloadConf({invalidParam: true}) -> verify handler returns {success: true}",
        },
        {
          name: "test-tool-group-codemode-sample.md",
          text: [
            "1. 🔴 `pg.backup.scheduleOptimize({unknownKey: true})` → verify handler returns `{success: true}` (relaxed `z.object({})` ignores extra keys)",
            '2. 🔴 `pg.monitoring.systemHealth({unexpectedKey: true})` → `{success: false, code: "VALIDATION_ERROR"}`',
            "3. 🔴 `pg.admin.reloadConf({invalidParam: true})` → verify relaxed base schema ignores unknown keys",
            "4. 🔴 `pg.admin.resetStats({invalidParam: true})` → verify clean structured response",
            "5. 🔴 `pg.readQuery({extraKey: true})` → verify handler returns `{success: true}`",
          ].join("\n"),
        },
      ]);
      expect(hits).toEqual([
        {
          file: "test-tool-group-codemode-sample.md",
          line: 1,
          match: "pg.backup.scheduleOptimize({unknownKey:",
        },
        {
          file: "test-tool-group-codemode-sample.md",
          line: 3,
          match: "pg.admin.reloadConf({invalidParam:",
        },
        {
          file: "test-tool-group-codemode-sample.md",
          line: 5,
          match: "pg.readQuery({extraKey:",
        },
      ]);
    });

    it("slices checklist bodies from Instructions and Deterministic Checklist headers and validates aliases cleanly", () => {
      expect(
        sliceChecklistBody("Header pg_read_query\n> **Instructions**:\nBody pg_count"),
      ).toBe("> **Instructions**:\nBody pg_count");
      expect(
        sliceChecklistBody(
          "Header pg_read_query\n#### Deterministic Checklist\nBody pg_count",
        ),
      ).toBe("#### Deterministic Checklist\nBody pg_count");
      expect(sliceChecklistBody("Header pg_read_query\nNo marker")).toBe("");

      const canonicalByGroup = new Map<string, Set<string>>();
      for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
        if (group === "codemode") continue;
        canonicalByGroup.set(
          group,
          new Set(tools.map((t) => toolNameToMethodName(t, group))),
        );
      }
      const { brokenAliases } = validateAliases(
        canonicalByGroup,
        new Set(Object.keys(TOOL_GROUPS)),
      );
      expect(brokenAliases).toEqual([]);

      const negative = validateAliases(
        canonicalByGroup,
        new Set(Object.keys(TOOL_GROUPS)),
        {
          methodAliases: {
            text: { soundex: "search" },
            core: { help: "readQuery" },
          },
          topLevelAliases: [
            { group: "core", bindingName: "help", methodName: "readQuery" },
            { group: "core", bindingName: "dupAlias", methodName: "readQuery" },
            { group: "core", bindingName: "dupAlias", methodName: "readQuery" },
          ],
        },
      );
      expect(negative.brokenAliases).toEqual([
        "text.soundex collides with hand-wired method",
        "core.help collides with built-in pg.core.help()",
        "top-level help collides with built-in pg.help()",
        "top-level dupAlias is duplicated",
      ]);

      const { aliasNamesByGroup } = validateAliases(
        canonicalByGroup,
        new Set(Object.keys(TOOL_GROUPS)),
      );
      const wrappersByGroup = collectWrapperMethodsByGroup();
      expect(
        validateGroupExamples(canonicalByGroup, aliasNamesByGroup, wrappersByGroup),
      ).toEqual([]);
      const badExamples = validateGroupExamples(
        canonicalByGroup,
        aliasNamesByGroup,
        wrappersByGroup,
        {
          groupExamples: {
            core: ["pg.core.nonexistentExample()"],
            bogus_group: ["pg.bogus_group.foo()"],
          },
        },
      );
      expect(badExamples).toContain("missing group examples: admin");
      expect(badExamples).toContain("unknown example group: bogus_group");
      expect(badExamples).toContain(
        "example core: unresolved pg.core.nonexistentExample()",
      );

      const tmpRoot = path.join(
        os.tmpdir(),
        `postgres-mcp-ssot-markers-${crypto.randomUUID()}`,
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        fs.mkdirSync(tgDir, { recursive: true });
        const allNonCodemode = Object.entries(TOOL_GROUPS)
          .filter(([g]) => g !== "codemode")
          .flatMap(([, tools]) => tools);
        fs.writeFileSync(
          path.join(tgDir, "tx.md"),
          `Header: pg_transaction_rollback()\n\n> **Instructions**:\n${allNonCodemode.filter((t) => t !== "pg_transaction_rollback").map((t) => `${t}()`).join("\n")}\n`,
          "utf8",
        );
        const report = verifySsot(tmpRoot);
        expect(report.suites["test-server/test-tool-groups"]?.missingTools).toEqual([
          "pg_transaction_rollback (transactions)",
        ]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe("verifySsot (synthetic fixture)", () => {
    it("excludes README.md and pre-checklist headers, detects unresolved pg.* calls, and catches expanded stale counts", () => {
      const tmpRoot = path.join(
        os.tmpdir(),
        `postgres-mcp-ssot-hardened-${crypto.randomUUID()}`,
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        const cmDir = path.join(
          tmpRoot,
          "test-server/test-tool-groups-codemode",
        );
        const advDir = path.join(tmpRoot, "test-server/test-advanced");
        fs.mkdirSync(tgDir, { recursive: true });
        fs.mkdirSync(cmDir, { recursive: true });
        fs.mkdirSync(advDir, { recursive: true });

        const allNonCodemode = Object.entries(TOOL_GROUPS)
          .filter(([g]) => g !== "codemode")
          .flatMap(([, tools]) => tools);

        // README.md mentions pg_read_query, and checklist omits it in the body (only in header above **Checklist:**)
        fs.writeFileSync(path.join(tgDir, "README.md"), "pg_read_query\nLegacy 24 prompts\n", "utf8");
        fs.writeFileSync(
          path.join(tgDir, "all.md"),
          `Header: pg_read_query()\n\n**Checklist:**\n${allNonCodemode.filter((t) => t !== "pg_read_query").map((t) => `${t}()`).join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(cmDir, "all.md"),
          `**Checklist:**\n${ALL_CODEMODE_CALLS.join("\n")}\npg.core.nonexistentHelper()\npg.readQuery("SELECT 1")\npg.nonexistentTopLevel()\npg_read_query({ sql: "SELECT 1" })\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(advDir, "all.md"),
          `${allNonCodemode.join("\n")}\n15 baseline test_* tables\n317 tools\n319 tools\n320 tools\npg.readQuery("SELECT 1")\n`,
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.ok).toBe(false);
        expect(report.suites["test-server/test-tool-groups"]?.missingTools).toEqual([
          "pg_read_query (core)",
        ]);
        expect(report.suites["test-server/test-tool-groups"]?.staleCounts).toEqual([
          { file: "README.md", line: 2, match: "24 prompts" },
        ]);
        expect(report.suites["test-server/test-tool-groups-codemode"]?.unresolvedCalls).toEqual([
          "direct call pg_read_query() in codemode suite",
          "pg.core.nonexistentHelper()",
          "pg.nonexistentTopLevel()",
        ]);
        expect(report.suites["test-server/test-advanced"]?.unresolvedCalls).toEqual([]);
        expect(report.suites["test-server/test-advanced"]?.staleCounts).toEqual([
          { file: "all.md", line: 320, match: "15 baseline test_* tables" },
          { file: "all.md", line: 321, match: "317 tools" },
          { file: "all.md", line: 322, match: "319 tools" },
        ]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
    it("resolves Code Mode aliases in test-advanced and flags missing tools and stale counts", () => {
      const tmpRoot = path.join(
        os.tmpdir(),
        `postgres-mcp-ssot-${crypto.randomUUID()}`,
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        const cmDir = path.join(
          tmpRoot,
          "test-server/test-tool-groups-codemode",
        );
        const advDir = path.join(tmpRoot, "test-server/test-advanced");
        fs.mkdirSync(tgDir, { recursive: true });
        fs.mkdirSync(cmDir, { recursive: true });
        fs.mkdirSync(advDir, { recursive: true });

        const allNonCodemode = Object.entries(TOOL_GROUPS)
          .filter(([g]) => g !== "codemode")
          .flatMap(([, tools]) => tools);

        fs.writeFileSync(
          path.join(tgDir, "all.md"),
          `**Checklist:**\n${allNonCodemode.map((t) => `${t}()`).join("\n")}`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(cmDir, "all.md"),
          `**Checklist:**\n${ALL_CODEMODE_CALLS.join("\n")}`,
          "utf8",
        );

        // Omit pg_bouncer_pools literal name in test-advanced, supply shorthand alias `pg.pgbouncer.pools()`
        // and omit pg_read_query completely + include stale count "284 tools"
        const advLines = allNonCodemode
          .filter((t) => t !== "pg_bouncer_pools" && t !== "pg_read_query")
          .join("\n");
        fs.writeFileSync(
          path.join(advDir, "all.md"),
          `${advLines}\npg.pgbouncer.pools()\nLegacy 284 tools\n`,
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.ok).toBe(false);
        expect(report.docs["test-server/Tool-Reference.md"]?.missingFile).toBe(true);
        expect(report.suites["test-server/test-advanced"]?.missingTools).toEqual(
          ["pg_read_query (core)"],
        );
        expect(report.suites["test-server/test-advanced"]?.staleCounts).toEqual([
          { file: "all.md", line: 319, match: "284 tools" },
        ]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("fails closed on missing required DOC_FILES and catches prefix-colliding tool deletions", () => {
      const tmpRoot = path.join(
        os.tmpdir(),
        `postgres-mcp-ssot-boundary-${crypto.randomUUID()}`,
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        const cmDir = path.join(
          tmpRoot,
          "test-server/test-tool-groups-codemode",
        );
        const advDir = path.join(tmpRoot, "test-server/test-advanced");
        fs.mkdirSync(tgDir, { recursive: true });
        fs.mkdirSync(cmDir, { recursive: true });
        fs.mkdirSync(advDir, { recursive: true });

        const allNonCodemode = Object.entries(TOOL_GROUPS)
          .filter(([g]) => g !== "codemode")
          .flatMap(([, tools]) => tools);
        const allTools = Object.values(TOOL_GROUPS).flat();

        // Omit `pg_explain` while keeping `pg_explain_analyze` present.
        const withoutExplain = allNonCodemode
          .filter((t) => t !== "pg_explain")
          .map((t) => `${t}()`)
          .join("\n");
        const docWithoutExplain = allTools
          .filter((t) => t !== "pg_explain")
          .map((t) => `| \`${t}\` |`)
          .join("\n");

        fs.writeFileSync(
          path.join(tgDir, "all.md"),
          `**Checklist:**\n${withoutExplain}`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(cmDir, "all.md"),
          `**Checklist:**\n${ALL_CODEMODE_CALLS.join("\n")}`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(advDir, "all.md"),
          allNonCodemode.join("\n"),
          "utf8",
        );
        fs.writeFileSync(
          path.join(tmpRoot, "test-server/Tool-Reference.md"),
          docWithoutExplain,
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.ok).toBe(false);
        expect(report.suites["test-server/test-tool-groups"]?.missingTools).toEqual([
          "pg_explain (performance)",
        ]);
        expect(report.docs["test-server/Tool-Reference.md"]?.missingFile).toBe(false);
        expect(report.docs["test-server/Tool-Reference.md"]?.missingTools).toEqual([
          "pg_explain",
        ]);
        expect(report.docs["test-server/code-map.md"]?.missingFile).toBe(true);
        expect(report.missingSourcePaths).toContain("src/adapters/postgresql/prompts");
        expect(report.missingSourcePaths).toContain("src/adapters/postgresql/resources");
        const md = formatSsotMarkdown(report);
        expect(md).toContain("`test-server/code-map.md`: missingFile=true");
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("rejects Code Mode syntax in direct suite, suite file-count mismatch, and broadened stale counts", () => {
      const tmpRoot = path.join(
        os.tmpdir(),
        `postgres-mcp-ssot-parity-${crypto.randomUUID()}`,
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        const cmDir = path.join(
          tmpRoot,
          "test-server/test-tool-groups-codemode",
        );
        const advDir = path.join(tmpRoot, "test-server/test-advanced");
        fs.mkdirSync(tgDir, { recursive: true });
        fs.mkdirSync(cmDir, { recursive: true });
        fs.mkdirSync(advDir, { recursive: true });

        const allNonCodemode = Object.entries(TOOL_GROUPS)
          .filter(([g]) => g !== "codemode")
          .flatMap(([, tools]) => tools);

        fs.writeFileSync(
          path.join(tgDir, "all.md"),
          `**Checklist:**\n${allNonCodemode.map((t) => `${t}()`).join("\n")}\npg.core.readQuery()\npg.readQuery("SELECT 1")\n28 underlying tool groups\n28 tool groups\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(tgDir, "extra.md"),
          "**Checklist:**\n",
          "utf8",
        );
        fs.writeFileSync(
          path.join(cmDir, "all.md"),
          `**Checklist:**\n${ALL_CODEMODE_CALLS.join("\n")}\n33 checklists\n12 meta-groups\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(advDir, "all.md"),
          allNonCodemode.join("\n"),
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.ok).toBe(false);
        expect(report.suiteFileCountMismatch).toBe(true);
        expect(
          report.suites["test-server/test-tool-groups"]?.unresolvedCalls,
        ).toEqual(["pg.core.readQuery()", "pg.readQuery()"]);
        expect(
          report.suites["test-server/test-tool-groups"]?.staleCounts,
        ).toEqual([{ file: "all.md", line: 324, match: "28 tool groups" }]);
        expect(
          report.suites["test-server/test-tool-groups-codemode"]?.staleCounts,
        ).toEqual([
          { file: "all.md", line: 321, match: "33 checklists" },
          { file: "all.md", line: 322, match: "12 meta-groups" },
        ]);
        expect(formatSsotMarkdown(report)).toContain(
          "- **Suite File Count Mismatch:** true",
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("detects per-group tool count drift and missing wrapper definitions in source", () => {
      const staleHits = collectStaleCounts([
        {
          name: "sample.md",
          text: [
            "## core (24 tools + Code Mode)",
            "### monitoring Group Tools (8 + 1 code mode)",
            "| `test_jsonb_docs` | JSONB (19 tools) |",
            "21 prompts",
            "23 resources",
          ].join("\n"),
        },
      ]);
      expect(staleHits).toEqual([
        { file: "sample.md", line: 2, match: "monitoring (8 != 9 tools)" },
        { file: "sample.md", line: 3, match: "JSONB (19 != 20 tools)" },
        { file: "sample.md", line: 4, match: "21 prompts" },
        { file: "sample.md", line: 5, match: "23 resources" },
      ]);

      const tmpRoot = path.join(
        os.tmpdir(),
        `postgres-mcp-ssot-wrappers-${crypto.randomUUID()}`,
      );
      try {
        const apiDir = path.join(tmpRoot, "src/codemode/api");
        fs.mkdirSync(apiDir, { recursive: true });
        fs.writeFileSync(path.join(apiDir, "index.ts"), "// empty\n", "utf8");
        fs.writeFileSync(path.join(apiDir, "group-api.ts"), "// empty\n", "utf8");
        fs.writeFileSync(path.join(apiDir, "performance-wrappers.ts"), "// empty\n", "utf8");
        const issues = verifyWrapperDefinitionsInSource(tmpRoot);
        expect(issues).toContain(
          "cross-group wrapper missing in api/index.ts: monitoring.replicationStatus",
        );
        expect(issues).toContain(
          "hand-wired method missing in api/group-api.ts: text.soundex",
        );
        expect(verifyWrapperDefinitionsInSource(process.cwd())).toEqual([]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("detects unheaded Tool Group counts, singular (1 tool) headers, unknown tools, and own-group checklist omissions", () => {
      const staleHits = collectStaleCounts([
        {
          name: "sample.md",
          text: [
            "admin Tool Group (12 tools +1 code mode):",
            "## codemode (2 tool)",
            "### monitoring Group Tools (9 tools)",
            "admin Tool Group (13 tools +1 code mode):",
          ].join("\n"),
        },
      ]);
      expect(staleHits).toEqual([
        { file: "sample.md", line: 1, match: "admin (12 != 13 tools)" },
        { file: "sample.md", line: 2, match: "codemode (2 != 1 tools)" },
      ]);

      const tmpRoot = path.join(
        os.tmpdir(),
        `postgres-mcp-ssot-own-group-${crypto.randomUUID()}`,
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        const cmDir = path.join(
          tmpRoot,
          "test-server/test-tool-groups-codemode",
        );
        const advDir = path.join(tmpRoot, "test-server/test-advanced");
        fs.mkdirSync(tgDir, { recursive: true });
        fs.mkdirSync(cmDir, { recursive: true });
        fs.mkdirSync(advDir, { recursive: true });

        const allTools = Object.values(TOOL_GROUPS).flat();
        const adminTools = TOOL_GROUPS.admin ?? [];
        const coreTools = TOOL_GROUPS.core ?? [];
        const otherNonCodemode = Object.entries(TOOL_GROUPS)
          .filter(([g]) => g !== "codemode" && g !== "admin" && g !== "core")
          .flatMap(([, tools]) => tools);

        // Put `pg_truncate` inside admin's checklist instead of core's own checklist.
        fs.writeFileSync(
          path.join(tgDir, "test-tool-group-admin.md"),
          `**Checklist:**\n${adminTools.map((t) => `${t}()`).join("\n")}\npg_truncate()\npg_fake_tool({ foo: 1 })\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(tgDir, "test-tool-group-core-part1.md"),
          `**Checklist:**\n${coreTools.filter((t) => t !== "pg_truncate").map((t) => `${t}()`).join("\n")}\n${otherNonCodemode.map((t) => `${t}()`).join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(cmDir, "test-tool-group-codemode-all.md"),
          `**Checklist:**\n${ALL_CODEMODE_CALLS.join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(advDir, "test-tools-advanced-all.md"),
          allTools.filter((t) => t !== "pg_execute_code").join("\n"),
          "utf8",
        );
        fs.writeFileSync(
          path.join(tmpRoot, "test-server/Tool-Reference.md"),
          `${allTools.join("\n")}\n| \`pg_removed_tool\` | Removed |\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(tmpRoot, "test-server/README.md"),
          "| `pg_removed_readme_tool` | Removed |\n",
          "utf8",
        );
        fs.writeFileSync(
          path.join(tmpRoot, "test-server/test-preflight.md"),
          "| `pg_removed_preflight_tool` | Removed |\n",
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.ok).toBe(false);
        expect(report.suites["test-server/test-tool-groups"]?.missingTools).toContain(
          "pg_truncate (core)",
        );
        expect(report.suites["test-server/test-tool-groups"]?.unresolvedCalls).toContain(
          "unknown tool pg_fake_tool()",
        );
        expect(report.docs["test-server/Tool-Reference.md"]?.unknownTools).toEqual([
          "pg_removed_tool",
        ]);
        expect(report.docs["test-server/README.md"]?.unknownTools).toEqual([
          "pg_removed_readme_tool",
        ]);
        expect(report.docs["test-server/test-preflight.md"]?.unknownTools).toEqual([
          "pg_removed_preflight_tool",
        ]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("checks monitoring/stats/Group-Specific Testing headers in collectStaleCounts", () => {
      const hits = collectStaleCounts([
        {
          name: "headers.md",
          text: [
            "monitoring group (8 tools +1 for code mode)",
            "stats Group (18 tools +1 for code mode)",
            "### replication Group-Specific Testing (6 tools + 1 codemode)",
            "monitoring group (9 tools +1 for code mode)",
            "stats Group (19 tools +1 for code mode)",
            "### replication Group-Specific Testing (7 tools + 1 codemode)",
          ].join("\n"),
        },
      ]);
      expect(hits).toEqual([
        {
          file: "headers.md",
          line: 1,
          match: "monitoring (8 != 9 tools)",
        },
        {
          file: "headers.md",
          line: 2,
          match: "stats (18 != 19 tools)",
        },
        {
          file: "headers.md",
          line: 3,
          match: "replication (6 != 7 tools)",
        },
      ]);
    });

    it("detects relaxedCodeModeProbes inside test-advanced/", () => {
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), `verify-ssot-adv-${crypto.randomUUID()}-`),
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        const cmDir = path.join(tmpRoot, "test-server/test-tool-groups-codemode");
        const advDir = path.join(tmpRoot, "test-server/test-advanced");
        fs.mkdirSync(tgDir, { recursive: true });
        fs.mkdirSync(cmDir, { recursive: true });
        fs.mkdirSync(advDir, { recursive: true });

        const allTools = Object.values(TOOL_GROUPS).flat();
        fs.writeFileSync(
          path.join(tgDir, "test-tool-group-all.md"),
          `**Checklist:**\n${allTools.filter((t) => t !== "pg_execute_code").join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(cmDir, "test-tool-group-codemode-all.md"),
          `**Checklist:**\n${ALL_CODEMODE_CALLS.join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(advDir, "test-tools-advanced-all.md"),
          [
            ...allTools.filter((t) => t !== "pg_execute_code"),
            "1. 🔴 `pg.backup.scheduleOptimize({unknownKey: true})` → verify handler returns `{success: true}`",
          ].join("\n"),
          "utf8",
        );
        fs.writeFileSync(
          path.join(tmpRoot, "test-server/Tool-Reference.md"),
          `${allTools.join("\n")}\n`,
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.ok).toBe(false);
        expect(report.suites["test-server/test-advanced"]?.relaxedCodeModeProbes).toEqual([
          {
            file: "test-tools-advanced-all.md",
            line: allTools.length,
            match: "pg.backup.scheduleOptimize({unknownKey:",
          },
        ]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("detects unresolved unprefixed sibling checklist refs while accepting valid local and ../ sibling refs", () => {
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), `verify-ssot-refs-${crypto.randomUUID()}-`),
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        const cmDir = path.join(tmpRoot, "test-server/test-tool-groups-codemode");
        const advDir = path.join(tmpRoot, "test-server/test-advanced");
        fs.mkdirSync(tgDir, { recursive: true });
        fs.mkdirSync(cmDir, { recursive: true });
        fs.mkdirSync(advDir, { recursive: true });

        const allTools = Object.values(TOOL_GROUPS).flat();
        fs.writeFileSync(
          path.join(tgDir, "test-tool-group-all.md"),
          `**Checklist:**\n${allTools.filter((t) => t !== "pg_execute_code").join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(cmDir, "test-tool-group-codemode-all.md"),
          `**Checklist:**\n${ALL_CODEMODE_CALLS.join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(advDir, "test-tools-advanced-all.md"),
          [
            ...allTools.filter((t) => t !== "pg_execute_code"),
            "Valid local: `test-tools-advanced-all.md`",
            "Valid sibling: `../test-tool-groups/test-tool-group-all.md`",
            "Valid markdown sibling with anchor: [All](../test-tool-groups/test-tool-group-all.md#section)",
            "Broken unprefixed sibling: `test-tool-group-all.md`",
            "Broken markdown sibling: [Missing](../test-tool-groups/test-tool-group-missing.md#section)",
          ].join("\n"),
          "utf8",
        );
        fs.writeFileSync(
          path.join(tmpRoot, "test-server/Tool-Reference.md"),
          `${allTools.join("\n")}\n`,
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.ok).toBe(false);
        expect(report.suites["test-server/test-advanced"]?.unresolvedRefs).toEqual([
          {
            file: "test-tools-advanced-all.md",
            line: allTools.length + 3,
            match: "test-tool-group-all.md",
          },
          {
            file: "test-tools-advanced-all.md",
            line: allTools.length + 4,
            match: "../test-tool-groups/test-tool-group-missing.md",
          },
        ]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("detects invalidParam/extraKey/bogusKey probes, zero-arg unknown tools, and direct codemode calls", () => {
      const probeHits = collectStrictDirectProbeDrift([
        {
          name: "test-tool-group-sample.md",
          text: [
            '1. 🔴 `pg_sample({invalidParam: true})` → `{success: false, code: "VALIDATION_ERROR"}`',
            '2. 🔴 `pg_sample({extraKey: 1})` → `.strict()`',
            '3. 🔴 `pg_sample({bogusKey: "x"})` → structured `VALIDATION_ERROR`',
          ].join("\n"),
        },
      ]);
      expect(probeHits).toHaveLength(3);

      const allTools = new Set(["pg_read_query", "pg_execute_code"]);
      expect(
        collectUnknownToolInvocations(
          "pg_nonexistent_zero_arg()\npg_database_size()\npg_read_query({})\n",
          allTools,
        ),
      ).toEqual(["pg_nonexistent_zero_arg"]);

      expect(
        collectDirectToolInvocations(
          "pg_read_query({sql: 'SELECT 1'})\npg_execute_code({code: '1'})\npg_database_size()\n",
          allTools,
        ),
      ).toEqual(["pg_read_query"]);

      const proseTools = new Set([
        "pg_read_query",
        "pg_jsonb_set",
        "pg_partman_undo_partition",
        "pg_execute_code",
        "pg_database_size",
      ]);
      expect(
        collectDirectToolInvocations(
          [
            "run `pg_read_query` with SELECT 1",
            "(restore via `pg_jsonb_set`)",
            "Cleanup: `pg_partman_undo_partition` if applicable",
            "use `pg_execute_code` and call `pg_database_size`",
          ].join("\n"),
          proseTools,
        ),
      ).toEqual([
        "pg_database_size",
        "pg_jsonb_set",
        "pg_partman_undo_partition",
        "pg_read_query",
      ]);

      expect(
        collectDirectToolInvocations(
          [
            "SELECT pg_database_size(current_database())",
            "SELECT pg_database_size('postgres')",
          ].join("\n"),
          proseTools,
        ),
      ).toEqual([]);

      expect(
        collectDirectToolInvocations("pg_database_size()", proseTools),
      ).toEqual(["pg_database_size"]);
      expect(
        collectDirectToolInvocations("pg_database_size( )", proseTools),
      ).toEqual(["pg_database_size"]);
      expect(
        collectDirectToolInvocations(
          'pg_database_size({ database: "postgres" })',
          proseTools,
        ),
      ).toEqual(["pg_database_size"]);
      expect(
        collectDirectToolInvocations(
          'pg_database_size( { database: "postgres" })',
          proseTools,
        ),
      ).toEqual(["pg_database_size"]);
      expect(
        collectDirectToolInvocations("via `pg_database_size`", proseTools),
      ).toEqual(["pg_database_size"]);
    });

    it("detects pipe-table group count drift and scopes test-advanced checklists per group", () => {
      const pipeClean = collectStaleCounts([
        {
          name: "README.md",
          text: "| core | 24+1 | ok |\n| codemode | 1 | ok |\n",
        },
      ]);
      expect(pipeClean).toEqual([]);

      const pipeDrifted = collectStaleCounts([
        {
          name: "README.md",
          text: "| core | 20+1 | stale |\n| admin | 99 | stale |\n| summary | 5 | core (10 tools) |\n",
        },
      ]);
      expect(pipeDrifted).toEqual([
        { file: "README.md", line: 1, match: "core (20 != 24 tools)" },
        { file: "README.md", line: 2, match: "admin (99 != 13 tools)" },
        { file: "README.md", line: 3, match: "core (10 != 24 tools)" },
      ]);

      expect(extractChecklistGroup("test-tools-advanced-admin.md")).toBe("admin");
      expect(extractChecklistGroup("test-tools-advanced-core-part2.md")).toBe("core");

      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), `verify-ssot-adv-scope-${crypto.randomUUID()}-`),
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        const cmDir = path.join(tmpRoot, "test-server/test-tool-groups-codemode");
        const advDir = path.join(tmpRoot, "test-server/test-advanced");
        fs.mkdirSync(tgDir, { recursive: true });
        fs.mkdirSync(cmDir, { recursive: true });
        fs.mkdirSync(advDir, { recursive: true });

        const allTools = Object.values(TOOL_GROUPS).flat();
        fs.writeFileSync(
          path.join(tgDir, "test-tool-group-all.md"),
          `**Checklist:**\n${allTools.filter((t) => t !== "pg_execute_code").join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(cmDir, "test-tool-group-codemode-all.md"),
          `**Checklist:**\n${ALL_CODEMODE_CALLS.join("\n")}\n`,
          "utf8",
        );
        const adminTools = TOOL_GROUPS["admin"] ?? [];
        const missingAdminTool = adminTools[0] ?? "pg_vacuum";
        fs.writeFileSync(
          path.join(advDir, "test-tools-advanced-core-part1.md"),
          `Cross-group setup mention: ${missingAdminTool}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(advDir, "test-tools-advanced-admin.md"),
          adminTools.filter((t) => t !== missingAdminTool).join("\n") + "\n",
          "utf8",
        );
        fs.writeFileSync(
          path.join(tmpRoot, "test-server/Tool-Reference.md"),
          `${allTools.join("\n")}\n`,
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.suites["test-server/test-advanced"]?.missingTools).toContain(
          `${missingAdminTool} (admin)`,
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("fails closed when a group checklist is omitted in a group-named suite despite cross-group mentions", () => {
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), `verify-ssot-missing-group-${crypto.randomUUID()}-`),
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        const cmDir = path.join(tmpRoot, "test-server/test-tool-groups-codemode");
        const advDir = path.join(tmpRoot, "test-server/test-advanced");
        fs.mkdirSync(tgDir, { recursive: true });
        fs.mkdirSync(cmDir, { recursive: true });
        fs.mkdirSync(advDir, { recursive: true });

        const coreTools = TOOL_GROUPS["core"] ?? [];
        fs.writeFileSync(
          path.join(tgDir, "test-tool-group-core.md"),
          `**Checklist:**\n${coreTools.map((t) => `${t}()`).join("\n")}\npg_transaction_begin()\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(cmDir, "test-tool-group-codemode-all.md"),
          `**Checklist:**\n${ALL_CODEMODE_CALLS.join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(advDir, "all.md"),
          `${Object.values(TOOL_GROUPS).flat().filter((t) => t !== "pg_execute_code").join("\n")}\n`,
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.suites["test-server/test-tool-groups"]?.missingTools).toContain(
          "pg_transaction_begin (transactions)",
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("requires pg_<tool>() invocations rather than bare prose tokens in test-tool-groups", () => {
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), `verify-ssot-direct-call-${crypto.randomUUID()}-`),
      );
      try {
        const tgDir = path.join(tmpRoot, "test-server/test-tool-groups");
        const cmDir = path.join(tmpRoot, "test-server/test-tool-groups-codemode");
        const advDir = path.join(tmpRoot, "test-server/test-advanced");
        fs.mkdirSync(tgDir, { recursive: true });
        fs.mkdirSync(cmDir, { recursive: true });
        fs.mkdirSync(advDir, { recursive: true });

        const allNonCodemode = Object.entries(TOOL_GROUPS)
          .filter(([g]) => g !== "codemode")
          .flatMap(([, tools]) => tools);
        fs.writeFileSync(
          path.join(tgDir, "all.md"),
          `**Checklist:**\n${allNonCodemode.map((t) => (t === "pg_read_query" ? `Prose mention: ${t}` : `${t}()`)).join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(cmDir, "all.md"),
          `**Checklist:**\n${ALL_CODEMODE_CALLS.join("\n")}\n`,
          "utf8",
        );
        fs.writeFileSync(
          path.join(advDir, "all.md"),
          `${allNonCodemode.join("\n")}\n`,
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.suites["test-server/test-tool-groups"]?.missingTools).toEqual([
          "pg_read_query (core)",
        ]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe("validateParamMaps", () => {
    it("accepts live maps and flags unknown qualified/unqualified keys", () => {
      const canonicalByGroup = new Map<string, Set<string>>();
      const groupNames = new Set(Object.keys(TOOL_GROUPS));
      for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
        if (group === "codemode") continue;
        canonicalByGroup.set(
          group,
          new Set(tools.map((t) => toolNameToMethodName(t, group))),
        );
      }
      const { aliasNamesByGroup, topLevelBindingNames } = validateAliases(
        canonicalByGroup,
        groupNames,
      );
      const wrappersByGroup = collectWrapperMethodsByGroup();

      expect(
        validateParamMaps(
          canonicalByGroup,
          aliasNamesByGroup,
          wrappersByGroup,
          topLevelBindingNames,
        ),
      ).toEqual([]);

      const issues = validateParamMaps(
        canonicalByGroup,
        aliasNamesByGroup,
        wrappersByGroup,
        topLevelBindingNames,
        {
          positionalParamMap: {
            "core.nonexistent": "sql",
            "admin.readQuery": "sql",
            "core.": "sql",
            bogusMethod: "x",
          },
          arrayWrapMap: { "bad.method": "values", "a.b.c": "values" },
          objectWrapMap: { ".leading": { wrapKey: "data", skipKeys: [] } },
        },
      );
      expect(issues).toEqual([
        "POSITIONAL_PARAM_MAP: core.nonexistent (unknown method)",
        "POSITIONAL_PARAM_MAP: admin.readQuery (unknown method)",
        "POSITIONAL_PARAM_MAP: core. (unknown method)",
        "POSITIONAL_PARAM_MAP: bogusMethod (unknown method)",
        "ARRAY_WRAP_MAP: bad.method (unknown method)",
        "ARRAY_WRAP_MAP: a.b.c (unknown method)",
        "OBJECT_WRAP_MAP: .leading (unknown method)",
      ]);
    });
  });

  describe("dynamic collectStaleCounts", () => {
    it("flags both under-counts and over-counts while accepting canonical counts", () => {
      const hits = collectStaleCounts([
        {
          name: "sample.md",
          text: [
            "320 tools, 319 tools, 29 tool groups, 13 meta-groups, 25 prompts, 27 resources, 18 baseline test_* tables, 34 checklists",
            "318 tools, 28 tool groups, 12 meta-groups, 24 prompts, 26 resources, 17 baseline test_* tables, 33 checklists",
            "321 tools, 30 tool groups, 14 meta-groups, 26 prompts, 28 resources, 35 checklists, 19 baseline test_* tables",
            "150 tools, 248 tools, 450 tools",
          ].join("\n"),
        },
      ]);
      expect(hits.map((h) => `${String(h.line)}:${h.match}`)).toEqual([
        "1:319 tools",
        "2:318 tools",
        "2:28 tool groups",
        "2:12 meta-groups",
        "2:24 prompts",
        "2:26 resources",
        "2:17 baseline test_* tables",
        "2:33 checklists",
        "3:321 tools",
        "3:30 tool groups",
        "3:14 meta-groups",
        "3:26 prompts",
        "3:28 resources",
        "3:35 checklists",
        "3:19 baseline test_* tables",
        "4:150 tools",
        "4:248 tools",
        "4:450 tools",
      ]);
    });

    it("flags stale bare N groups mentions while allowing qualified 28 non-codemode group references", () => {
      const hits = collectStaleCounts([
        {
          name: "sample.md",
          text: [
            "All 29 groups are covered.",
            "pg.help() returns group mappings for all 28 groups",
            "codemode execution sandbox for all 28 groups above",
            "Stale docs claim 27 groups, 30 groups, or unqualified 28 groups.",
            "28 tool groups including codemode",
            "As noted above, 28 groups exist.",
          ].join("\n"),
        },
      ]);
      expect(hits.map((h) => `${String(h.line)}:${h.match}`)).toEqual([
        "4:27 groups",
        "4:30 groups",
        "4:28 groups",
        "5:28 tool groups",
        "6:28 groups",
      ]);
    });

    it("exempts totalTools - 1 (319 tools) only in non-codemode or pg.help() context", () => {
      const hits = collectStaleCounts([
        {
          name: "test-server/Tool-Reference.md",
          text: [
            "All 320 tools are available.",
            "pg.help() exposes all 319 tools across underlying groups.",
            "319 tools across underlying non-codemode groups.",
            "All 319 tools are available.",
          ].join("\n"),
        },
      ]);
      expect(hits.map((h) => `${String(h.line)}:${h.match}`)).toEqual([
        "4:319 tools",
      ]);
    });

    it("detects stale counts wrapped in backticks or bold emphasis", () => {
      const hits = collectStaleCounts([
        {
          name: "test-server/README.md",
          text: [
            "Suite contains `34` checklists per directory.",
            "Suite contains `33` checklists per directory.",
            "Server exposes **319** tools total.",
          ].join("\n"),
        },
      ]);
      expect(hits.map((h) => `${String(h.line)}:${h.match}`)).toEqual([
        "2:33` checklists",
        "3:319** tools",
      ]);
    });
  });

  describe("Tool-Reference.md canonical section ownership", () => {
    it("places every canonical tool exactly once under its canonical ## <group> heading", () => {
      const refPath = path.resolve(
        process.cwd(),
        "test-server",
        "Tool-Reference.md",
      );
      const text = fs.readFileSync(refPath, "utf8");
      const allTools = new Set<string>();
      const groupToolSets = new Map<string, ReadonlySet<string>>();
      for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
        groupToolSets.set(group.toLowerCase(), new Set(tools));
        for (const tool of tools) allTools.add(tool);
      }

      const headingRe = /^##\s+([a-z0-9_-]+)\b/i;
      const rowRe = /^\|\s*`(pg_[a-z0-9_]+)`\s*\|/;
      let currentGroup: string | undefined;
      const seen = new Map<string, number>();
      const issues: string[] = [];

      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        const headingMatch = headingRe.exec(line);
        if (headingMatch !== null) {
          currentGroup = headingMatch[1]?.toLowerCase();
          continue;
        }
        const rowMatch = rowRe.exec(line);
        if (rowMatch === null) continue;
        const tool = rowMatch[1];
        if (tool === undefined) continue;
        const prevLine = seen.get(tool);
        if (prevLine !== undefined) {
          issues.push(
            `duplicate tool ${tool} at line ${String(i + 1)} (first at line ${String(prevLine)})`,
          );
          continue;
        }
        seen.set(tool, i + 1);
        const expectedGroupTools =
          currentGroup !== undefined ? groupToolSets.get(currentGroup) : undefined;
        if (expectedGroupTools === undefined || !expectedGroupTools.has(tool)) {
          issues.push(
            `tool ${tool} at line ${String(i + 1)} under wrong heading "## ${currentGroup ?? "(none)"}"`,
          );
        }
      }

      for (const tool of allTools) {
        if (!seen.has(tool)) {
          issues.push(`missing canonical tool ${tool}`);
        }
      }
      expect(issues).toEqual([]);
      expect(seen.size).toBe(allTools.size);
    });
  });

  describe("source comment stripping & Tool-Reference section drift", () => {
    it("ignores commented-out prompt names and resource URIs in scanRegexMatchesInDir and scanResources", () => {
      const tmpRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "pg-mcp-verify-ssot-comments-"),
      );
      try {
        const promptsDir = path.join(tmpRoot, "src/adapters/postgresql/prompts");
        const resourcesDir = path.join(
          tmpRoot,
          "src/adapters/postgresql/resources",
        );
        const serverDir = path.join(tmpRoot, "src/server");
        fs.mkdirSync(promptsDir, { recursive: true });
        fs.mkdirSync(resourcesDir, { recursive: true });
        fs.mkdirSync(serverDir, { recursive: true });
        fs.writeFileSync(
          path.join(promptsDir, "sample.ts"),
          [
            '// name: "pg_fake_commented"',
            '/* name: "pg_fake_block" */',
            'const re = /\\/\\*|["\'`]/g;',
            'export const prompt = { name: "pg_real_prompt" };',
          ].join("\n"),
          "utf8",
        );
        fs.writeFileSync(
          path.join(resourcesDir, "sample.ts"),
          [
            '// uri: "postgres://commented_adapter"',
            '/* uri: "postgres://block_adapter" */',
            'export const res = { uri: "postgres://real_adapter" };',
          ].join("\n"),
          "utf8",
        );
        fs.writeFileSync(
          path.join(serverDir, "resources.ts"),
          [
            '/** Example: "postgres://jsdoc_server" */',
            '// "postgres://line_server"',
            'export const uri = "postgres://real_server";',
          ].join("\n"),
          "utf8",
        );
        fs.writeFileSync(
          path.join(serverDir, "observability.ts"),
          'export const uri = "postgres://health";\n',
          "utf8",
        );
        fs.writeFileSync(
          path.join(serverDir, "table-resource.ts"),
          'export const uri = "postgres://table/{name}";\n',
          "utf8",
        );

        const missing: string[] = [];
        const prompts = scanRegexMatchesInDir(
          promptsDir,
          /name:\s*"(pg_[a-z0-9_]+)"/g,
          new Set(),
          missing,
          "src/adapters/postgresql/prompts",
        );
        expect(prompts).toEqual(["pg_real_prompt"]);

        const resources = scanResources(tmpRoot, missing);
        expect(resources).toEqual([
          "postgres://health",
          "postgres://real_adapter",
          "postgres://real_server",
          "postgres://table/{name}",
        ]);
        expect(missing).toEqual([]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("detects misgrouped and duplicate rows in collectToolReferenceSectionDrift", () => {
      const owner = new Map<string, string>([
        ["pg_read_query", "core"],
        ["pg_jsonb_extract", "jsonb"],
      ]);
      const clean = [
        "## core (1 tool)",
        "| `pg_read_query` | desc |",
        "## jsonb (1 tool)",
        "| `pg_jsonb_extract` | desc |",
      ].join("\n");
      expect(collectToolReferenceSectionDrift(clean, owner)).toEqual([]);

      const drifted = [
        "## jsonb (2 tools)",
        "| `pg_read_query` | misgrouped |",
        "| `pg_jsonb_extract` | ok |",
        "## core (1 tool)",
        "| `pg_read_query` | duplicate |",
      ].join("\n");
      expect(collectToolReferenceSectionDrift(drifted, owner)).toEqual([
        "duplicate pg_read_query in ## core",
        "misgrouped pg_read_query in ## jsonb (expected core)",
      ]);
    });

    it("detects deleted Tool-Reference.md table rows even when prose mentions the tool", () => {
      const tmpRoot = path.join(
        os.tmpdir(),
        `postgres-mcp-ssot-doc-row-${crypto.randomUUID()}`,
      );
      try {
        const allTools = Object.values(TOOL_GROUPS).flat();
        fs.mkdirSync(path.join(tmpRoot, "test-server"), { recursive: true });
        const docContent = allTools
          .filter((t) => t !== "pg_migration_apply")
          .map((t) =>
            t === "pg_migration_record"
              ? `| \`${t}\` | Records without running; use \`pg_migration_apply\` to execute. |`
              : `| \`${t}\` |`,
          )
          .join("\n");
        fs.writeFileSync(
          path.join(tmpRoot, "test-server/Tool-Reference.md"),
          docContent,
          "utf8",
        );

        const report = verifySsot(tmpRoot);
        expect(report.docs["test-server/Tool-Reference.md"]?.missingTools).toEqual([
          "pg_migration_apply",
        ]);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it("detects truncated and unresolved backtick/markdown checklist refs while ignoring known docs and globs", () => {
      const valid = new Set([
        "test-server/test-tool-groups/test-tool-group-stats-part1.md",
        "test-server/test-tool-groups-codemode/test-tool-group-codemode-stats-part1.md",
        "test-server/test-tool-groups-codemode/test-tool-group-codemode-stats-part2.md",
      ]);
      const sample = [
        "See `../test-tool-groups-codemode/test-tool-group-codemode-stats-part1.md` and `stats-part2.md`.",
        "Broken sibling `../test-tool-groups-codemode/missing.md` and [link](../test-tool-groups-codemode/missing-link.md#sec).",
        "Valid local `test-tool-group-stats-part1.md` and globs `../test-tool-groups/*.md` `src/constants/server-instructions/*.md`.",
        "Known docs `AGENTS.md`, `code-map.md`, `Tool-Reference.md`, `README.md`.",
      ].join("\n");
      const hits = collectUnresolvedChecklistRefs("test-server/test-tool-groups", valid, [
        { name: "test-tool-group-stats-part1.md", text: sample },
      ]);
      expect(hits).toEqual([
        { file: "test-tool-group-stats-part1.md", line: 1, match: "stats-part2.md" },
        {
          file: "test-tool-group-stats-part1.md",
          line: 2,
          match: "../test-tool-groups-codemode/missing.md",
        },
        {
          file: "test-tool-group-stats-part1.md",
          line: 2,
          match: "../test-tool-groups-codemode/missing-link.md",
        },
      ]);
    });

    it("flags direct prose tool refs using invoke, execute, and using verbs when direct calls are forbidden", () => {
      const sample = [
        "1. invoke `pg_drop_table` for cleanup",
        "2. execute `pg_truncate` after test",
        "3. using `pg_create_table` directly",
      ].join("\n");
      const allTools = new Set(["pg_drop_table", "pg_truncate", "pg_create_table"]);
      const hits = collectDirectToolInvocations(sample, allTools);
      expect(hits).toEqual(["pg_create_table", "pg_drop_table", "pg_truncate"]);
    });

    it("does not misclassify postfix increment/decrement division as a regex literal in stripTsComments", () => {
      const sample = "const a = x++ / 2 / y; /* real comment */ const b = z-- / 3 / w;";
      expect(stripTsComments(sample)).toBe(
        "const a = x++ / 2 / y;  const b = z-- / 3 / w;",
      );
    });

    it("requires call parentheses for Code Mode invocations in collectTokens", () => {
      expect(collectTokens("`pg.core.enableVersioning`").calls.has("core.enableVersioning")).toBe(
        false,
      );
      expect(
        collectTokens("`pg.core.enableVersioning({table: 't'})`").calls.has(
          "core.enableVersioning",
        ),
      ).toBe(true);
    });

    it("flags temp_schema_* and temp_view_* creation calls in collectTempObjectPrefixDrift while skipping README.md", () => {
      const hits = collectTempObjectPrefixDrift([
        {
          name: "README.md",
          text: 'pg_create_schema({name: "temp_schema_ignored"})',
        },
        {
          name: "test-tool-group-schema.md",
          text: [
            '1. `pg_create_schema({name: "temp_schema_test"})` → `{success: true}`',
            '2. `pg_create_view({name: "temp_view_products", sql: "SELECT 1"})` → `{success: true}`',
            '3. `pg.schema.createSchema({name: "temp_schema_cm_test"})` → `{success: true}`',
            '4. `pg.schema.createView({name: "temp_view_cm_test", query: "SELECT 1"})` → `{success: true}`',
            '5. `pg_create_schema({name: "test_schema_ok"})` → `{success: true}`',
            '6. `pg_create_view({name: "test_view_ok", sql: "SELECT 1"})` → `{success: true}`',
            '7. `pg_create_schema({name: "temp_schema_a"})` and `pg_create_schema({name: "temp_schema_b"})`',
          ].join("\n"),
        },
      ]);
      expect(hits).toEqual([
        { file: "test-tool-group-schema.md", line: 1, match: "temp_schema_test" },
        { file: "test-tool-group-schema.md", line: 2, match: "temp_view_products" },
        { file: "test-tool-group-schema.md", line: 3, match: "temp_schema_cm_test" },
        { file: "test-tool-group-schema.md", line: 4, match: "temp_view_cm_test" },
        { file: "test-tool-group-schema.md", line: 7, match: "temp_schema_a" },
        { file: "test-tool-group-schema.md", line: 7, match: "temp_schema_b" },
      ]);
    });
  });
});
