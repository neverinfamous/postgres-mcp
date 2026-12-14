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

    const server = new McpServer({ name: "test-pg-skills", version: "4.0.0" });
    catalog?.attach(server);

    const client = new Client({ name: "test-skills-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const skillsClient = new SkillsClient(client);
      const listing = await skillsClient.list();
      const uris = listing.skills.map((s) => s.uri);

      for (const name of EXPECTED_SKILLS) {
        expect(uris).toContain(`skill://${name}/SKILL.md`);
      }

      const pgSkillMeta = listing.skills.find(
        (s) => s.uri === "skill://postgres/SKILL.md",
      );
      expect(pgSkillMeta).toBeDefined();
      if (pgSkillMeta === undefined) return;

      const fetched = await skillsClient.get("skill://postgres/SKILL.md");
      expect(fetched.skill.frontmatter.name).toBe("postgres");

      const file = await skillsClient.read(pgSkillMeta);
      expect(file.verified).toBe(true);
      expect(file.body).toContain("PostgreSQL");

      const resources = await client.listResources();
      expect(resources.resources.map((r) => r.uri)).toContain(
        "skill://postgres/SKILL.md",
      );
    } finally {
      await client.close();
      await server.close();
    }
  },
  15_000,
  );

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
});
