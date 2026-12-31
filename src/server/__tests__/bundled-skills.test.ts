/**
 * Unit & structural invariant tests for SEP-2640 bundled skills (`src/server/bundled-skills.ts`).
 */

import { readFile, readdir } from "node:fs/promises";
import * as path from "node:path";
import { describe, it, expect } from "vitest";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import {
  loadBundledSkillCatalog,
  resolveBundledSkillsDir,
} from "../bundled-skills.js";

const EXPECTED_SKILLS = ["postgres", "opentelemetry", "datadog"] as const;

describe("SEP-2640 Bundled Agent Skills", () => {
  it("returns undefined without throwing when skills directory does not exist", async () => {
    const catalog = await loadBundledSkillCatalog(
      path.join(import.meta.dirname, "__nonexistent_skills_dir__"),
    );
    expect(catalog).toBeUndefined();
  });

  it("returns undefined when resolveBundledSkillsDir exhausts ancestor depth without finding skills", async () => {
    const resolved = await resolveBundledSkillsDir(path.parse(process.cwd()).root);
    expect(resolved).toBeUndefined();
  });

  it(
    "resolves bundled skills directory and loads all expected skills",
    async () => {
      const skillsDir = await resolveBundledSkillsDir();
      expect(skillsDir).toBeDefined();

      const catalog = await loadBundledSkillCatalog();
      expect(catalog).toBeDefined();
    },
    15_000,
  );

  it(
    "serves skills/list, skills/get, and skill:// resource reads over MCP",
    async () => {
    const catalog = await loadBundledSkillCatalog();
    expect(catalog).toBeDefined();

    const server = new McpServer(
      { name: "test-pg-skills", version: "4.0.0" },
      catalog !== undefined ? { extensions: [catalog] } : undefined,
    );

    const client = new Client({ name: "test-skills-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const skillsClient = new SkillsClient(client);
      const listing = await skillsClient.list();
      const uris = listing.skills.map((s) => s.uri);

      const resources = await client.listResources();
      const resourceUris = resources.resources.map((r) => r.uri);
      const localPathRe = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/|\/mnt\/[a-z]\/)/;

      for (const name of EXPECTED_SKILLS) {
        const uri = `skill://${name}/SKILL.md`;
        expect(uris).toContain(uri);
        expect(resourceUris).toContain(uri);

        const skillMeta = listing.skills.find((s) => s.uri === uri);
        expect(skillMeta).toBeDefined();
        if (skillMeta === undefined) continue;

        const fetched = await skillsClient.get(uri);
        expect(fetched.skill.frontmatter.name).toBe(name);
        expect(fetched.skill.frontmatter.description.trim().length).toBeGreaterThan(0);

        const file = await skillsClient.read(skillMeta);
        expect(file.verified).toBe(true);
        expect(file.body.length).toBeGreaterThan(0);
        expect(file.body).not.toMatch(localPathRe);
      }
    } finally {
      await client.close();
      await server.close();
    }
  },
  15_000,
  );

  it("keeps skills/README.md and owned SKILL.md files path-neutral and aligned with src/cli/ flags", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
    const localPathRe = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/|\/mnt\/[a-z]\/)/;

    const cliDir = path.join(repoRoot, "src", "cli");
    const cliFiles = (await readdir(cliDir)).filter((f) => f.endsWith(".ts"));
    const cliSources = await Promise.all(
      cliFiles.map((f) => readFile(path.join(cliDir, f), "utf8")),
    );
    const cliCombined = cliSources.join("\n");
    const knownFlags = new Set(
      [...cliCombined.matchAll(/--([a-z][a-z0-9-]*)/g)].map((m) => `--${m[1]}`),
    );

    const skillDocRelPaths = [
      path.join("skills", "README.md"),
      path.join("skills", "postgres", "SKILL.md"),
      path.join("skills", "opentelemetry", "SKILL.md"),
    ] as const;

    for (const relPath of skillDocRelPaths) {
      const content = await readFile(path.join(repoRoot, relPath), "utf8");
      expect(content, relPath).not.toMatch(localPathRe);

      const docFlags = [...content.matchAll(/`(--[a-z][a-z0-9-]*)`/g)].map(
        (m) => m[1] ?? "",
      );
      for (const flag of docFlags) {
        expect(knownFlags, `${relPath}: ${flag}`).toContain(flag);
      }
    }
  });

  it("explicitly lists every top-level bundled skill in package.json files (no blanket skills/)", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
    const pkgRaw = await readFile(path.join(repoRoot, "package.json"), "utf8");
    const pkg = JSON.parse(pkgRaw) as { files?: string[] };
    const files = pkg.files ?? [];

    expect(files).not.toContain("skills");
    expect(files).not.toContain("skills/");

    const entries = await readdir(path.join(repoRoot, "skills"), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        expect(files).toContain(`skills/${entry.name}/`);
      }
    }
    expect(files).toContain("skills/README.md");
  });

  it("includes non-empty MIT attribution LICENSE for vendored skills/datadog", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
    const license = await readFile(
      path.join(repoRoot, "skills", "datadog", "LICENSE"),
      "utf8",
    );
    expect(license.trim().length).toBeGreaterThan(0);
    expect(license).toContain("MIT License");
    expect(license).toContain("Datadog");
  });
});
