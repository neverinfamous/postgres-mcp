/**
 * E2E Tests: Expanded Prompt Argument Variants
 *
 * Replaces the manual test-server/test-prompts.md checklist by exercising
 * optional and required argument combinations across all parameterized
 * PostgreSQL prompts via the MCP SDK client.
 */

import { test, expect } from "./fixtures.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

test.describe.configure({ mode: "serial" });

interface PromptVariantCase {
  label: string;
  name: string;
  args: Record<string, string>;
  expectContains?: readonly string[];
}

const PROMPT_VARIANTS: readonly PromptVariantCase[] = [
  // pg_database_health_check
  {
    label: "pg_database_health_check focus=indexes",
    name: "pg_database_health_check",
    args: { focus: "indexes" },
    expectContains: ["index"],
  },
  {
    label: "pg_database_health_check focus=connections",
    name: "pg_database_health_check",
    args: { focus: "connections" },
    expectContains: ["connection"],
  },
  {
    label: "pg_database_health_check focus=vacuum",
    name: "pg_database_health_check",
    args: { focus: "vacuum" },
    expectContains: ["vacuum"],
  },
  {
    label: "pg_database_health_check focus=replication",
    name: "pg_database_health_check",
    args: { focus: "replication" },
    expectContains: ["replication"],
  },
  {
    label: "pg_database_health_check focus=buffer",
    name: "pg_database_health_check",
    args: { focus: "buffer" },
    expectContains: ["buffer"],
  },

  // pg_backup_strategy
  {
    label: "pg_backup_strategy backupType=physical",
    name: "pg_backup_strategy",
    args: { backupType: "physical" },
    expectContains: ["physical"],
  },
  {
    label: "pg_backup_strategy backupType=continuous",
    name: "pg_backup_strategy",
    args: { backupType: "continuous" },
    expectContains: ["continuous"],
  },
  {
    label: "pg_backup_strategy backupType=logical retentionDays=90",
    name: "pg_backup_strategy",
    args: { backupType: "logical", retentionDays: "90" },
    expectContains: ["logical", "90"],
  },

  // pg_index_tuning
  {
    label: "pg_index_tuning focus=unused",
    name: "pg_index_tuning",
    args: { focus: "unused" },
    expectContains: ["unused"],
  },
  {
    label: "pg_index_tuning focus=missing",
    name: "pg_index_tuning",
    args: { focus: "missing" },
    expectContains: ["missing"],
  },
  {
    label: "pg_index_tuning focus=duplicate",
    name: "pg_index_tuning",
    args: { focus: "duplicate" },
    expectContains: ["duplicate"],
  },
  {
    label: "pg_index_tuning schema=test_schema",
    name: "pg_index_tuning",
    args: { schema: "test_schema" },
    expectContains: ["test_schema"],
  },

  // pg_setup_pgvector
  {
    label: "pg_setup_pgvector contentType=products",
    name: "pg_setup_pgvector",
    args: { contentType: "products" },
  },
  {
    label: "pg_setup_pgvector contentType=images",
    name: "pg_setup_pgvector",
    args: { contentType: "images" },
  },
  {
    label: "pg_setup_pgvector distanceMetric=l2",
    name: "pg_setup_pgvector",
    args: { distanceMetric: "l2" },
    expectContains: ["l2"],
  },
  {
    label: "pg_setup_pgvector distanceMetric=inner_product",
    name: "pg_setup_pgvector",
    args: { distanceMetric: "inner_product" },
    expectContains: ["inner"],
  },
  {
    label:
      "pg_setup_pgvector contentType=documents dimensions=768 distanceMetric=cosine",
    name: "pg_setup_pgvector",
    args: {
      contentType: "documents",
      dimensions: "768",
      distanceMetric: "cosine",
    },
    expectContains: ["768", "cosine"],
  },

  // pg_setup_postgis
  {
    label: "pg_setup_postgis useCase=distance_calc",
    name: "pg_setup_postgis",
    args: { useCase: "distance_calc" },
  },
  {
    label: "pg_setup_postgis useCase=spatial_analysis",
    name: "pg_setup_postgis",
    args: { useCase: "spatial_analysis" },
  },
  {
    label: "pg_setup_postgis useCase=routing",
    name: "pg_setup_postgis",
    args: { useCase: "routing" },
  },

  // pg_setup_pgcron
  {
    label: "pg_setup_pgcron useCase=cleanup",
    name: "pg_setup_pgcron",
    args: { useCase: "cleanup" },
    expectContains: ["cleanup"],
  },
  {
    label: "pg_setup_pgcron useCase=reporting",
    name: "pg_setup_pgcron",
    args: { useCase: "reporting" },
    expectContains: ["reporting"],
  },
  {
    label: "pg_setup_pgcron useCase=etl",
    name: "pg_setup_pgcron",
    args: { useCase: "etl" },
    expectContains: ["etl"],
  },
  {
    label: "pg_setup_pgcron useCase=backup",
    name: "pg_setup_pgcron",
    args: { useCase: "backup" },
    expectContains: ["backup"],
  },

  // pg_setup_partman
  {
    label: "pg_setup_partman partitionType=serial",
    name: "pg_setup_partman",
    args: { partitionType: "serial" },
  },
  {
    label: "pg_setup_partman partitionType=id",
    name: "pg_setup_partman",
    args: { partitionType: "id" },
  },
  {
    label: "pg_setup_partman partitionType=time interval=weekly",
    name: "pg_setup_partman",
    args: { partitionType: "time", interval: "weekly" },
    expectContains: ["weekly"],
  },
  {
    label: "pg_setup_partman partitionType=time interval=monthly",
    name: "pg_setup_partman",
    args: { partitionType: "time", interval: "monthly" },
    expectContains: ["monthly"],
  },
  {
    label: "pg_setup_partman partitionType=time interval=yearly",
    name: "pg_setup_partman",
    args: { partitionType: "time", interval: "yearly" },
    expectContains: ["yearly"],
  },

  // pg_setup_kcache
  {
    label: "pg_setup_kcache focus=cpu",
    name: "pg_setup_kcache",
    args: { focus: "cpu" },
    expectContains: ["cpu"],
  },
  {
    label: "pg_setup_kcache focus=io",
    name: "pg_setup_kcache",
    args: { focus: "io" },
    expectContains: ["i/o"],
  },
  {
    label: "pg_setup_kcache focus=memory",
    name: "pg_setup_kcache",
    args: { focus: "memory" },
    expectContains: ["memory"],
  },

  // pg_setup_citext
  {
    label: "pg_setup_citext useCase=username",
    name: "pg_setup_citext",
    args: { useCase: "username" },
  },
  {
    label: "pg_setup_citext useCase=tags",
    name: "pg_setup_citext",
    args: { useCase: "tags" },
  },
  {
    label: "pg_setup_citext useCase=domains",
    name: "pg_setup_citext",
    args: { useCase: "domains" },
  },

  // pg_setup_ltree
  {
    label: "pg_setup_ltree useCase=org_chart",
    name: "pg_setup_ltree",
    args: { useCase: "org_chart" },
  },
  {
    label: "pg_setup_ltree useCase=file_paths",
    name: "pg_setup_ltree",
    args: { useCase: "file_paths" },
  },
  {
    label: "pg_setup_ltree useCase=taxonomy",
    name: "pg_setup_ltree",
    args: { useCase: "taxonomy" },
  },

  // pg_setup_pgcrypto
  {
    label: "pg_setup_pgcrypto useCase=encryption",
    name: "pg_setup_pgcrypto",
    args: { useCase: "encryption" },
    expectContains: ["encrypt"],
  },
  {
    label: "pg_setup_pgcrypto useCase=uuid",
    name: "pg_setup_pgcrypto",
    args: { useCase: "uuid" },
    expectContains: ["uuid"],
  },
  {
    label: "pg_setup_pgcrypto useCase=hmac",
    name: "pg_setup_pgcrypto",
    args: { useCase: "hmac" },
    expectContains: ["hmac"],
  },

  // pg_query_builder
  {
    label: "pg_query_builder JOIN",
    name: "pg_query_builder",
    args: { tables: "test_products,test_orders", operation: "JOIN" },
    expectContains: ["join"],
  },
  {
    label: "pg_query_builder CTE",
    name: "pg_query_builder",
    args: { tables: "test_orders", operation: "CTE" },
    expectContains: ["cte"],
  },

  // pg_extension_setup
  {
    label: "pg_extension_setup pgvector",
    name: "pg_extension_setup",
    args: { extensionName: "pgvector" },
    expectContains: ["pgvector"],
  },
  {
    label: "pg_extension_setup postgis",
    name: "pg_extension_setup",
    args: { extensionName: "postgis" },
    expectContains: ["postgis"],
  },
];

test.describe("E2E Prompt Argument Variants", () => {
  let client: Client;

  test.beforeAll(async () => {
    const transport = new StreamableHTTPClientTransport(
      new URL(
        `${process.env.MCP_TEST_URL || "http://127.0.0.1:3000"}/mcp`,
      ),
    );
    client = new Client(
      { name: "playwright-prompt-expanded-test", version: "1.0.0" },
      { capabilities: {} },
    );
    await client.connect(transport);
  });

  test.afterAll(async () => {
    await client.close();
  });

  for (const tc of PROMPT_VARIANTS) {
    test(`variant: ${tc.label}`, async () => {
      const response = await client.getPrompt({
        name: tc.name,
        arguments: tc.args,
      });

      expect(response.messages.length).toBeGreaterThan(0);
      const first = response.messages[0]!;
      expect(first.role).toBe("user");
      expect(first.content.type).toBe("text");
      const text = (first.content as { type: "text"; text: string }).text;
      expect(text.length).toBeGreaterThan(0);

      if (tc.expectContains) {
        const lower = text.toLowerCase();
        for (const needle of tc.expectContains) {
          expect(lower).toContain(needle.toLowerCase());
        }
      }
    });
  }
});
