/**
 * postgres-mcp - Observability, Token Estimation & SystemDb Benchmarks
 *
 * Measures per-request telemetry, content-type-aware token estimation,
 * 35-family Prometheus exposition, and in-memory SystemDb audit queries.
 *
 * Run: pnpm run bench
 */

import { afterAll, beforeAll, describe, test, vi } from "vitest";
import { MetricsRegistry } from "../../observability/metrics.js";
import { formatPrometheus } from "../../observability/prometheus.js";
import { SystemDb } from "../../observability/system-db.js";
import { estimateJsonTokens, estimateTokens } from "../../utils/tokens.js";
import type { AuditEntry } from "../../audit/types.js";

// Suppress logger output
vi.mock("../../utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    notice: vi.fn(),
    critical: vi.fn(),
    alert: vi.fn(),
    emergency: vi.fn(),
    setLevel: vi.fn(),
    setMcpServer: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// 1. MetricsRegistry & Prometheus Exposition
// ---------------------------------------------------------------------------
describe("MetricsRegistry & Prometheus", () => {
  const registry = new MetricsRegistry();
  for (let i = 0; i < 20; i++) {
    registry.recordToolCall(`pg_tool_${String(i)}`, 12, i % 5 !== 0, 120, 450);
  }
  registry.recordResourceRead("postgres://schema", 4096);

  test("MetricsRegistry.recordToolCall()", async ({ bench }) => {
    await bench("MetricsRegistry.recordToolCall()", () => {
      registry.recordToolCall("pg_read_query", 8, true, 64, 256);
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("formatPrometheus(35 metric families)", async ({ bench }) => {
    await bench("formatPrometheus(35 metric families)", () => {
      formatPrometheus(registry);
    }).run({ iterations: 1000, warmupIterations: 20 });
  });
});

// ---------------------------------------------------------------------------
// 2. Token Estimation
// ---------------------------------------------------------------------------
describe("Token Estimation", () => {
  const sampleSql =
    "SELECT u.id, u.email, COUNT(o.id) AS orders FROM users u LEFT JOIN orders o ON o.user_id = u.id GROUP BY u.id LIMIT 50";
  const smallPayload = { rows: [{ id: 1, name: "alice" }], rowCount: 1 };
  const rows100Payload = {
    rows: Array.from({ length: 100 }, (_, i) => ({
      id: i,
      name: `user_${String(i)}`,
      active: true,
    })),
    rowCount: 100,
  };

  test("estimateTokens(sql)", async ({ bench }) => {
    await bench("estimateTokens(sql)", () => {
      estimateTokens(sampleSql, "sql");
    }).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("estimateJsonTokens(small payload)", async ({ bench }) => {
    await bench("estimateJsonTokens(small payload)", () => {
      estimateJsonTokens(smallPayload);
    }).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("estimateJsonTokens(100-row payload)", async ({ bench }) => {
    await bench("estimateJsonTokens(100-row payload)", () => {
      estimateJsonTokens(rows100Payload);
    }).run({ iterations: 2000, warmupIterations: 20 });
  });
});

// ---------------------------------------------------------------------------
// 3. SystemDb (:memory: SQLite Sidecar)
// ---------------------------------------------------------------------------
describe("SystemDb (:memory: Audit Sidecar)", () => {
  let readDb: SystemDb;
  let writeDb: SystemDb;
  const sampleEntry: AuditEntry = {
    timestamp: "2026-12-17T12:00:00.000Z",
    requestId: "req-bench-1",
    tool: "pg_read_query",
    category: "read",
    scope: "read",
    durationMs: 4,
    success: true,
    inputTokens: 32,
    tokenEstimate: 128,
  };

  beforeAll(async () => {
    // [BOUNDARY]: :memory: SQLite isolates prepared-statement/query overhead from disk I/O variance.
    readDb = new SystemDb({ dbPath: ":memory:" });
    writeDb = new SystemDb({ dbPath: ":memory:" });
    await Promise.all([readDb.init(), writeDb.init()]);
    const seedBatch = Array.from({ length: 200 }, (_, i) => ({
      ...sampleEntry,
      requestId: `req-seed-${String(i)}`,
      tool: i % 2 === 0 ? "pg_read_query" : "pg_write_query",
      category: (i % 2 === 0 ? "read" : "write") as AuditEntry["category"],
      scope: i % 2 === 0 ? "read" : "write",
    }));
    readDb.insertAuditBatch(seedBatch);
  });

  afterAll(() => {
    readDb.close();
    writeDb.close();
  });

  test("SystemDb.insertAuditBatch(1 entry)", async ({ bench }) => {
    await bench("SystemDb.insertAuditBatch(1 entry)", () => {
      writeDb.insertAuditBatch([sampleEntry]);
    }).run({ iterations: 500, warmupIterations: 10 });
  });

  test("SystemDb.searchAuditLogs(filtered paginated)", async ({ bench }) => {
    await bench("SystemDb.searchAuditLogs(filtered paginated)", () => {
      return readDb.searchAuditLogs({
        tool: "pg_read_query",
        limit: 25,
        offset: 0,
      });
    }).run({ iterations: 500, warmupIterations: 10 });
  });
});
