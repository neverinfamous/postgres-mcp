/**
 * E2E Tests: MCP Resource Reads via SDK Client
 *
 * Uses the official @modelcontextprotocol/client to connect
 * via Streamable HTTP transport and read resources end-to-end.
 */

import { test, expect } from "./fixtures.js";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";

test.describe.configure({ mode: "serial" });

test.describe("E2E Resource Reads (via MCP SDK Client)", () => {
  let client: Client;

  test.beforeAll(async () => {
    const transport = new StreamableHTTPClientTransport(
      new URL(
        `${process.env.MCP_TEST_URL || "http://127.0.0.1:3000"}/mcp`,
      ),
    );
    client = new Client(
      { name: "playwright-resource-test", version: "1.0.0" },
      { capabilities: {} },
    );
    await client.connect(transport);
  });

  test.afterAll(async () => {
    await client.close();
  });

  test("should list available resources", async () => {
    const listResponse = await client.listResources();

    expect(listResponse.resources).toBeDefined();
    expect(Array.isArray(listResponse.resources)).toBe(true);
    expect(listResponse.resources.length).toBeGreaterThan(0);

    const uris = listResponse.resources.map((r) => r.uri);
    expect(uris).toContain("postgres://schema");
    expect(uris).toContain("postgres://tables");
    expect(uris).toContain("postgres://health");
  });

  test("should read postgres://schema resource", async () => {
    const response = await client.readResource({ uri: "postgres://schema" });

    expect(response.contents).toBeDefined();
    expect(response.contents.length).toBeGreaterThan(0);

    const text = response.contents[0]!.text as string;
    const schema = JSON.parse(text);
    expect(schema).toHaveProperty("tables");
    expect(Array.isArray(schema.tables)).toBe(true);
  });

  test("should read postgres://tables resource", async () => {
    const response = await client.readResource({ uri: "postgres://tables" });

    expect(response.contents).toBeDefined();
    expect(response.contents.length).toBeGreaterThan(0);

    const text = response.contents[0]!.text as string;
    const tables = JSON.parse(text);
    expect(tables).toHaveProperty("tables");
    expect(Array.isArray(tables.tables)).toBe(true);
  });

  test("should read postgres://health resource", async () => {
    const response = await client.readResource({ uri: "postgres://health" });

    expect(response.contents).toBeDefined();
    expect(response.contents.length).toBeGreaterThan(0);

    const text = response.contents[0]!.text as string;
    const health = JSON.parse(text);
    expect(health).toHaveProperty("overallStatus");
    expect(health).toHaveProperty("checks");
  });

  test("should read postgres://extensions resource", async () => {
    const response = await client.readResource({
      uri: "postgres://extensions",
    });

    expect(response.contents).toBeDefined();
    expect(response.contents.length).toBeGreaterThan(0);

    const text = response.contents[0]!.text as string;
    const extensions = JSON.parse(text);
    expect(extensions).toBeDefined();
  });

  test("should read postgres://settings resource", async () => {
    const response = await client.readResource({ uri: "postgres://settings" });

    expect(response.contents).toBeDefined();
    expect(response.contents.length).toBeGreaterThan(0);

    const text = response.contents[0]!.text as string;
    const settings = JSON.parse(text);
    expect(settings).toBeDefined();
  });

  test("should read dynamic postgres://table/{name} template resource", async () => {
    const response = await client.readResource({
      uri: "postgres://table/test_products",
    });

    expect(response.contents).toBeDefined();
    expect(response.contents.length).toBe(1);
    const parsed = JSON.parse(response.contents[0]!.text as string);
    expect(parsed.name).toBe("test_products");
    expect(parsed._security_advisory).toContain("UNTRUSTED");
  });

  test("should subscribe and unsubscribe to postgres://health and postgres://schema", async () => {
    await client.subscribeResource({ uri: "postgres://health" });
    await client.subscribeResource({ uri: "postgres://schema" });
    await client.unsubscribeResource({ uri: "postgres://health" });
    await client.unsubscribeResource({ uri: "postgres://schema" });
  });

  test("should receive notifications/resources/updated for postgres://insights over Streamable HTTP", async () => {
    const updatedPromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for postgres://insights update"));
      }, 10_000);
      client.setNotificationHandler(
        "notifications/resources/updated",
        (notification) => {
          if (notification.params.uri === "postgres://insights") {
            clearTimeout(timer);
            resolve(notification.params.uri);
          }
        },
      );
    });

    await client.subscribeResource({ uri: "postgres://insights" });
    try {
      await client.callTool({
        name: "pg_append_insight",
        arguments: { insight: "E2E subscription notification check" },
      });
      const updatedUri = await updatedPromise;
      expect(updatedUri).toBe("postgres://insights");
    } finally {
      await client.unsubscribeResource({ uri: "postgres://insights" });
    }
  });

  test("should serve SEP-2640 bundled skills via skills/list, skills/get, and skill:// URIs", async () => {
    const skillsClient = new SkillsClient(client);
    const listing = await skillsClient.list();
    const uris = listing.skills.map((s) => s.uri);

    expect(uris).toContain("skill://postgres/SKILL.md");
    expect(uris).toContain("skill://opentelemetry/SKILL.md");
    expect(uris).toContain("skill://datadog/SKILL.md");

    const pgSkill = await skillsClient.get("skill://postgres/SKILL.md");
    expect(pgSkill.skill.frontmatter.name).toBe("postgres");

    const skillEntry = listing.skills.find(
      (s) => s.uri === "skill://postgres/SKILL.md",
    );
    expect(skillEntry).toBeDefined();
    const verifiedFile = await skillsClient.read(skillEntry!);
    expect(verifiedFile.verified).toBe(true);
    expect(verifiedFile.body).toContain("PostgreSQL");
  });
});
