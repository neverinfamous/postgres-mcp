/**
 * Verify stock PostgreSQL 18 `postgres_exporter` custom queries (`queries.yaml`)
 * execute cleanly and return every declared metric column.
 *
 * Usage: POSTGRES_URL=postgresql://... node scripts/verify-pg18-exporter-queries.ts
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { parse as parseYaml } from "yaml";

const { Client } = pg;

interface QueryBlock {
  query: string;
  metrics: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseQueryBlocks(rawYaml: string): [string, QueryBlock][] {
  const parsed: unknown = parseYaml(rawYaml);
  if (!isRecord(parsed)) {
    throw new Error("queries.yaml root must be a YAML mapping");
  }

  const blocks: [string, QueryBlock][] = [];
  for (const [name, entry] of Object.entries(parsed)) {
    if (!isRecord(entry) || typeof entry["query"] !== "string" || entry["query"].trim() === "") {
      throw new Error(`Query block "${name}" must define a non-empty string "query"`);
    }
    const rawMetrics = entry["metrics"];
    if (!Array.isArray(rawMetrics) || rawMetrics.length === 0) {
      throw new Error(`Query block "${name}" must define a non-empty "metrics" array`);
    }
    const metrics: string[] = [];
    for (const metricEntry of rawMetrics) {
      if (!isRecord(metricEntry)) {
        throw new Error(`Query block "${name}" has non-object entry in "metrics"`);
      }
      const keys = Object.keys(metricEntry);
      if (keys.length !== 1 || keys[0] === undefined) {
        throw new Error(`Query block "${name}" metric entry must have exactly 1 key`);
      }
      metrics.push(keys[0]);
    }
    blocks.push([name, { query: entry["query"], metrics }]);
  }

  if (blocks.length === 0) {
    throw new Error("queries.yaml contains no query blocks");
  }
  return blocks;
}

async function main(): Promise<void> {
  const connectionString = process.env["POSTGRES_URL"]?.trim();
  if (!connectionString) {
    console.error("POSTGRES_URL is required");
    process.exitCode = 1;
    return;
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const queriesPath = path.resolve(
    scriptDir,
    "..",
    "examples",
    "full-observability-ecosystem",
    "config",
    "postgres-exporter",
    "queries.yaml",
  );
  const blocks = parseQueryBlocks(readFileSync(queriesPath, "utf8"));

  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    let totalMetrics = 0;
    for (const [name, block] of blocks) {
      const result = await client.query(block.query);
      const returnedFields = new Set(result.fields.map((field) => field.name));
      const missing = block.metrics.filter((metric) => !returnedFields.has(metric));
      if (missing.length > 0) {
        throw new Error(
          `Query block "${name}" missing column(s): ${missing.join(", ")} (returned: ${[...returnedFields].join(", ")})`,
        );
      }
      totalMetrics += block.metrics.length;
      console.log(`OK ${name} (${String(block.metrics.length)} metric columns, ${String(result.rows.length)} row(s))`);
    }
    await client.query("COMMIT");
    console.log(`Verified ${String(blocks.length)} query blocks and ${String(totalMetrics)} metric columns.`);
  } finally {
    await client.end();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
