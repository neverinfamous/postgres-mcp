import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  callToolAndParse,
  createClient,
  expectSuccess,
  startServer,
  stopServer,
} from "./helpers.js";

const PORT = 3194;
const BASE_URL = `http://127.0.0.1:${String(PORT)}`;

test.describe.configure({ mode: "serial" });

test.describe("Fleet Capability Harmonization E2E (Observability, Config, Streaming, FTS Facets & OCC)", () => {
  const ioDir = join(tmpdir(), `pg-mcp-e2e-harm-${randomUUID()}`);
  const auditPath = join(ioDir, "audit.jsonl");

  test.beforeAll(async () => {
    await startServer(
      PORT,
      [
        "--audit-log",
        auditPath,
        "--audit-reads",
        "--metrics-export",
        "prometheus",
      ],
      "fleet-harmonization",
      { ALLOWED_IO_ROOTS: [ioDir, process.cwd()].join(",") },
    );
  });

  test.afterAll(async () => {
    stopServer(PORT);
    await rm(ioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  });

  test("serves postgres://metrics, Prometheus /metrics, pg_server_config, and pg_audit_search", async () => {
    const client = await createClient(BASE_URL);
    try {
      const cfg = await callToolAndParse(client, "pg_server_config", {
        action: "get",
      });
      expectSuccess(cfg);
      expect(cfg.config).toBeDefined();

      // Trigger an audited read query
      const readOut = await callToolAndParse(client, "pg_read_query", {
        sql: "SELECT generate_series(1, 5) AS n",
        limit: 2,
      });
      expect(readOut.rowCount).toBe(2);
      expect(typeof readOut.nextCursor).toBe("string");

      // Paginate second page via cursor
      const page2 = await callToolAndParse(client, "pg_read_query", {
        sql: "SELECT generate_series(1, 5) AS n",
        limit: 2,
        cursor: readOut.nextCursor,
      });
      expect(page2.rowCount).toBe(2);
      expect(page2.rows).toEqual([{ n: 3 }, { n: 4 }]);

      // Read postgres://metrics resource
      const metricsRes = await client.readResource({
        uri: "postgres://metrics",
      });
      const metricsText =
        "text" in (metricsRes.contents[0] ?? {})
          ? String((metricsRes.contents[0] as { text: string }).text)
          : "";
      const parsedMetrics = JSON.parse(metricsText) as {
        tools: Record<string, { calls: number }>;
      };
      expect(parsedMetrics.tools.pg_read_query?.calls).toBeGreaterThanOrEqual(
        2,
      );

      // Scrape Prometheus /metrics HTTP endpoint
      const promResp = await fetch(`${BASE_URL}/metrics`);
      expect(promResp.status).toBe(200);
      expect(promResp.headers.get("content-type")).toContain(
        "text/plain; version=0.0.4",
      );
      const promBody = await promResp.text();
      expect(promBody).toContain('postgres_mcp_tool_calls_total{tool="pg_read_query"}');
      expect(promBody).toContain("postgres_mcp_server_info{");

      // Search audit trail via pg_audit_search
      const auditRes = await callToolAndParse(client, "pg_audit_search", {
        tool: "pg_read_query",
        limit: 10,
      });
      expectSuccess(auditRes);
      expect(Number(auditRes.totalCount)).toBeGreaterThanOrEqual(2);
    } finally {
      await client.close();
    }
  });

  test("streams pg_read_query chunks via progress notifications, computes FTS facets, and enforces OCC VERSION_CONFLICT", async () => {
    const client = await createClient(BASE_URL);
    const tbl = `e2e_occ_${randomUUID().slice(0, 8).replace(/-/g, "")}`;
    try {
      // 1. Streaming pg_read_query with onprogress callback
      const progressEvents: number[] = [];
      const streamRaw = await client.callTool(
        {
          name: "pg_read_query",
          arguments: {
            sql: "SELECT generate_series(1, 5) AS id",
            stream: true,
            chunkSize: 2,
          },
        },
        {
          onprogress: (p) => {
            progressEvents.push(p.progress);
          },
        },
      );
      const streamText = (
        streamRaw.content as Array<{ type: string; text: string }>
      )[0]?.text;
      const streamParsed = JSON.parse(streamText ?? "{}") as {
        streamed?: boolean;
        chunksEmitted?: number;
        rowCount?: number;
      };
      expect(streamParsed).toMatchObject({
        streamed: true,
        chunksEmitted: 3,
        rowCount: 5,
      });
      expect(progressEvents).toEqual([2, 4, 5]);

      // 2. Temporary table for FTS facets + OCC lifecycle
      const created = await callToolAndParse(client, "pg_create_table", {
        table: tbl,
        columns: [
          { name: "id", type: "SERIAL", primaryKey: true },
          { name: "title", type: "TEXT", notNull: true },
          { name: "body", type: "TEXT", notNull: true },
        ],
      });
      expectSuccess(created);

      await callToolAndParse(client, "pg_batch_insert", {
        table: tbl,
        rows: [
          {
            title: "PostgreSQL concurrency guide",
            body: "Optimistic locking with version triggers",
          },
          {
            title: "SQLite sidecar telemetry",
            body: "PostgreSQL metrics and audit logs",
          },
        ],
      });

      const ftsOut = await callToolAndParse(client, "pg_text_search", {
        table: tbl,
        columns: ["title", "body"],
        query: "AND postgresql OR",
        includeFacets: true,
      });
      expectSuccess(ftsOut);
      expect(ftsOut.count).toBe(2);
      expect(ftsOut.facets).toEqual({ title: 1, body: 1, total: 2 });

      // 3. OCC lifecycle: enable -> check -> conditional update -> conflict -> disable
      const enabled = await callToolAndParse(client, "pg_enable_versioning", {
        table: tbl,
      });
      expectSuccess(enabled);

      const checked = await callToolAndParse(client, "pg_check_version", {
        table: tbl,
        filter: { id: 1 },
      });
      expectSuccess(checked);
      expect(checked.version).toBe(1);

      const updated = await callToolAndParse(client, "pg_conditional_update", {
        table: tbl,
        filter: { id: 1 },
        data: { title: "PostgreSQL OCC v2" },
        expectedVersion: 1,
      });
      expectSuccess(updated);
      expect(updated.updated).toBe(true);
      expect(updated.newVersion).toBe(2);

      // Stale expectedVersion: 1 must return recoverable VERSION_CONFLICT with currentVersion: 2
      const conflict = await callToolAndParse(client, "pg_conditional_update", {
        table: tbl,
        filter: { id: 1 },
        data: { title: "Stale write" },
        expectedVersion: 1,
      });
      expect(conflict.success).toBe(false);
      expect(conflict.code).toBe("VERSION_CONFLICT");
      expect(conflict.category).toBe("conflict");
      expect(conflict.recoverable).toBe(true);
      expect(conflict.currentVersion).toBe(2);

      const disabled = await callToolAndParse(client, "pg_disable_versioning", {
        table: tbl,
        dropColumn: true,
      });
      expectSuccess(disabled);
    } finally {
      await callToolAndParse(client, "pg_drop_table", {
        table: tbl,
        ifExists: true,
      }).catch(() => undefined);
      await client.close();
    }
  });
});
