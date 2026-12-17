/**
 * E2E Tests: Help Resources
 *
 * Validates the postgres://help resource system that agents use
 * for on-demand tool reference documentation.
 *
 * Tests:
 * - postgres://help (root gotchas + code mode)
 * - postgres://help/{group} for all 29 tool groups
 * - Content structure and non-empty responses
 *
 * The test server runs with --tool-filter +all, so all 29 help
 * resources should be registered.
 *
 * Ported from db-mcp/tests/e2e/help-resources.spec.ts — adapted for postgres-mcp.
 */

import { test, expect } from "./fixtures.js";
import { createClient, getBaseURL } from "./helpers.js";

test.describe.configure({ mode: "serial" });

const HELP_GROUPS = [
  "admin",
  "backup",
  "citext",
  "codemode",
  "core",
  "cron",
  "docstore",
  "introspection",
  "jsonb",
  "kcache",
  "ltree",
  "migration",
  "monitoring",
  "partitioning",
  "partman",
  "patroni",
  "performance",
  "pgbackrest",
  "pgbouncer",
  "pgcrypto",
  "postgis",
  "replication",
  "roles",
  "schema",
  "security",
  "stats",
  "text",
  "transactions",
  "vector",
];

test.describe("Help Resources", () => {
  test("postgres://help is listed in resources", async ({}, testInfo) => {
    const client = await createClient(getBaseURL(testInfo));
    try {
      const list = await client.listResources();
      const uris = list.resources.map((r) => r.uri);
      expect(uris).toContain("postgres://help");
    } finally {
      await client.close();
    }
  });

  test("postgres://help/{group} and postgres://table/{name} templates are listed in resource templates", async ({}, testInfo) => {
    const client = await createClient(getBaseURL(testInfo));
    try {
      const list = await client.listResourceTemplates();
      const uris = list.resourceTemplates.map((r) => r.uriTemplate);
      expect(uris).toContain("postgres://help/{group}");
      expect(uris).toContain("postgres://table/{name}");
    } finally {
      await client.close();
    }
  });

  test("postgres://help returns non-empty application/json directory", async ({}, testInfo) => {
    const client = await createClient(getBaseURL(testInfo));
    try {
      const response = await client.readResource({ uri: "postgres://help" });

      expect(response.contents).toBeDefined();
      expect(response.contents.length).toBe(1);
      expect(response.contents[0].uri).toBe("postgres://help");
      expect(response.contents[0].mimeType).toBe("application/json");

      const text = response.contents[0].text as string;
      const parsed = JSON.parse(text) as { groups: { name: string }[] };
      expect(Array.isArray(parsed.groups)).toBe(true);
      expect(parsed.groups.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });

  test("postgres://help JSON contains critical group keys and postgres://help/gotchas resolves", async ({}, testInfo) => {
    const client = await createClient(getBaseURL(testInfo));
    try {
      const response = await client.readResource({ uri: "postgres://help" });
      const parsed = JSON.parse(response.contents[0].text as string) as {
        groups: { name: string }[];
      };
      const groupNames = parsed.groups.map((g) => g.name);
      expect(groupNames).toContain("gotchas");
      expect(groupNames).toContain("core");

      const gotchasRes = await client.readResource({
        uri: "postgres://help/gotchas",
      });
      const gotchasJson = JSON.parse(gotchasRes.contents[0].text as string) as {
        group: string;
        helpContent: string;
      };
      expect(gotchasJson.group).toBe("gotchas");
      expect(gotchasJson.helpContent.toLowerCase()).toContain("code mode");
    } finally {
      await client.close();
    }
  });

  for (const group of HELP_GROUPS) {
    test(`postgres://help/${group} returns non-empty application/json`, async ({}, testInfo) => {
      const client = await createClient(getBaseURL(testInfo));
      try {
        const response = await client.readResource({
          uri: `postgres://help/${group}`,
        });

        expect(response.contents).toBeDefined();
        expect(response.contents.length).toBe(1);
        expect(response.contents[0].uri).toBe(`postgres://help/${group}`);
        expect(response.contents[0].mimeType).toBe("application/json");

        const parsed = JSON.parse(response.contents[0].text as string) as {
          group: string;
          helpContent: string;
        };
        expect(parsed.group).toBe(group);
        expect(
          parsed.helpContent.length,
          `${group} help content too short`,
        ).toBeGreaterThan(50);
      } finally {
        await client.close();
      }
    });
  }
});
