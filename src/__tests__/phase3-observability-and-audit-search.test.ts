import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PostgresAdapter } from "../adapters/postgresql/postgres-adapter.js";
import { createAuditSearchTool } from "../adapters/postgresql/tools/admin/audit-search.js";
import { AuditLogger } from "../audit/logger.js";
import type { AuditEntry } from "../audit/types.js";
import { runWithAuthContext } from "../auth/auth-context.js";
import { MetricsRegistry } from "../observability/metrics.js";
import { SystemDb } from "../observability/system-db.js";
import { startStdioMetricsServer } from "../transports/http/metrics-endpoint.js";
import { IoPathError } from "../utils/security-utils.js";
import {
  estimateJsonTokens,
  estimatePayloadTokens,
  estimateTokens,
  estimateToolErrorTokens,
  estimateToolResultTokens,
} from "../utils/tokens.js";
import { serializeWithTokenEstimate } from "../adapters/mcp-registry.js";
import { executeWithToolMetrics } from "../adapters/mcp-metrics-helpers.js";
import { metrics } from "../observability/index.js";

function httpGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: { Host: `127.0.0.1:${String(port)}`, ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("Phase 3: Observability, SystemDb Sidecar, Token Estimator & pg_audit_search", () => {
  describe("O5: Content-type-aware token estimation", () => {
    it("applies calibrated divisors for json (/3), sql (/3.5), and text (/4)", () => {
      const sample = "a".repeat(21);
      expect(estimateTokens("", "json")).toBe(0);
      expect(estimateTokens(sample, "json")).toBe(7);
      expect(estimateTokens(sample, "sql")).toBe(6);
      expect(estimateTokens(sample, "text")).toBe(6);
      expect(estimateTokens("héllo🎉", "json")).toBe(
        Math.ceil(Buffer.byteLength("héllo🎉", "utf8") / 3),
      );
    });

    it("handles cyclic objects and large arrays without throwing", () => {
      const cyclic: Record<string, unknown> = { name: "node" };
      cyclic["self"] = cyclic;
      expect(estimateJsonTokens(cyclic)).toBeGreaterThan(0);

      const bigArray = Array.from({ length: 120 }, (_, i) => ({
        id: i,
        label: "item",
      }));
      expect(estimateJsonTokens(bigArray)).toBeGreaterThan(200);
    });

    it("infers json, sql, and prose content types in estimatePayloadTokens", () => {
      const sql = "SELECT id, email FROM users WHERE active = true ORDER BY id";
      const jsonStr = JSON.stringify({ rows: [1, 2, 3], count: 3 });
      expect(estimatePayloadTokens(sql)).toBe(estimateTokens(sql, "sql"));
      expect(estimatePayloadTokens(jsonStr)).toBe(
        estimateTokens(jsonStr, "json"),
      );
      expect(estimatePayloadTokens("plain prose message")).toBe(
        estimateTokens("plain prose message", "text"),
      );
    });

    it("aligns estimateToolResultTokens with serializeWithTokenEstimate across all mod-3 lengths and aligns unaudited executeWithToolMetrics", async () => {
      for (const payload of [
        {},
        { ok: true, pad: "a" },
        { ok: true, pad: "ab" },
        { ok: true, pad: "abc" },
        { ok: true, _meta: { tokenEstimate: 999 } },
      ]) {
        const serialized = JSON.parse(serializeWithTokenEstimate(payload)) as {
          _meta: { tokenEstimate: number };
        };
        expect(estimateToolResultTokens(payload)).toBe(
          serialized._meta.tokenEstimate,
        );
      }
      expect(estimateToolResultTokens(undefined)).toBeUndefined();
      expect(estimateToolResultTokens(Buffer.from("hello"))).toBeGreaterThan(0);
      expect(estimateToolResultTokens(new Date("2026-01-01T00:00:00Z"))).toBeGreaterThan(0);
      expect(estimateToolErrorTokens("boom")).toBeGreaterThan(40);

      const toolName = `test_unaudited_${randomUUID().slice(0, 8)}`;
      const samplePayload = { rows: [{ id: 1 }], count: 1 };
      const expectedTokens = (
        JSON.parse(serializeWithTokenEstimate(samplePayload)) as {
          _meta: { tokenEstimate: number };
        }
      )._meta.tokenEstimate;

      await executeWithToolMetrics(toolName, {}, async () => samplePayload);
      const afterOk = metrics.getSummary().tools[toolName];
      expect(afterOk?.outputTokens).toBe(expectedTokens);

      await expect(
        executeWithToolMetrics(toolName, {}, async () => {
          throw new Error("simulated failure");
        }),
      ).rejects.toThrow("simulated failure");
      const afterErr = metrics.getSummary().tools[toolName];
      expect(afterErr?.outputTokens).toBe(
        expectedTokens + estimateToolErrorTokens("simulated failure"),
      );
    });
  });

  describe("O1 & O6: MetricsRegistry percentiles, resource byte volumes & Prometheus formatting", () => {
    it("tracks tool latencies, error categories, resource bytes, and renders Prometheus text", () => {
      const registry = new MetricsRegistry();
      registry.preRegisterTools(["pg_read_query", "pg_write_query"]);
      registry.preRegisterResources(["postgres://help"]);

      for (const ms of [10, 20, 30, 40, 100]) {
        registry.recordToolCall("pg_read_query", ms, true, 12, 48);
      }
      registry.recordToolCall(
        "pg_write_query",
        25,
        false,
        15,
        5,
        "conflict",
      );
      registry.recordToolCall(
        "pg_write_query",
        15,
        false,
        10,
        5,
        "unexpected_custom_cat",
      );
      registry.recordResourceRead("postgres://help", 2048);
      registry.recordHttpTraffic(512, 4096);
      registry.recordHttpError(401);

      const summary = registry.getSummary();
      const readStats = summary.tools["pg_read_query"];
      expect(readStats?.calls).toBe(5);
      expect(readStats?.p50).toBe(30);
      expect(readStats?.p95).toBeGreaterThanOrEqual(80);
      expect(readStats?.inputTokens).toBe(60);
      expect(readStats?.outputTokens).toBe(240);

      const writeStats = summary.tools["pg_write_query"];
      expect(writeStats?.errors).toBe(2);
      expect(writeStats?.errorCategories["conflict"]).toBe(1);
      expect(writeStats?.errorCategories["internal"]).toBe(1);
      expect(summary.resources["postgres://help"]).toEqual({
        reads: 1,
        readBytes: 2048,
      });

      const prom = registry.toPrometheus();
      expect(prom).toContain('postgres_mcp_tool_calls_total{tool="pg_read_query"} 5');
      expect(prom).toContain(
        'postgres_mcp_tool_errors_by_category_total{tool="pg_write_query",category="conflict"} 1',
      );
      expect(prom).toContain(
        'gen_ai_usage_prompt_tokens_total{tool="pg_read_query"} 60',
      );
      expect(prom).toContain(
        'postgres_mcp_resource_read_bytes_total{resource="postgres://help"} 2048',
      );
      expect(prom).toContain("postgres_mcp_http_rx_bytes_total 512");
      expect(prom).toContain('postgres_mcp_http_errors_total{status_code="401"} 1');
      expect(prom).toContain("postgres_mcp_server_info{");
      expect(prom).toContain("nodejs_heap_size_used_bytes ");
    });
  });

  describe("O2 & O4: SystemDb sidecar, EXPLAIN QUERY PLAN, snapshot hydration & pg_audit_search", () => {
    it("enforces PRAGMA hardening, indexed audit search, wildcard escaping, and snapshot hydration", async () => {
      const dir = join(tmpdir(), `pg-mcp-phase3-${randomUUID()}`);
      const dbPath = join(dir, "audit.sqlite");
      const outsideRoot = join(tmpdir(), `pg-mcp-other-${randomUUID()}`);

      expect(
        () => new SystemDb({ dbPath, allowedIoRoots: [outsideRoot] }),
      ).toThrow(IoPathError);

      const sysDb = new SystemDb({ dbPath, allowedIoRoots: [dir] });
      try {
        await sysDb.init();
        const rawDb = sysDb.getDb();
        expect(rawDb.pragma("trusted_schema", { simple: true })).toBe(0);
        expect(rawDb.pragma("journal_mode", { simple: true })).toBe("wal");

        const planRows = rawDb
          .prepare(
            `EXPLAIN QUERY PLAN
             WITH top_ids AS (
               SELECT id FROM audit_logs WHERE 1=1 AND tool = ?
               ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?
             )
             SELECT a.* FROM top_ids
             CROSS JOIN audit_logs a ON a.id = top_ids.id
             ORDER BY a.timestamp DESC, a.id DESC`,
          )
          .all("pg_read_query", 25, 0) as { detail?: string }[];
        const planText = planRows.map((r) => r.detail ?? "").join(" | ");
        expect(planText).toContain("idx_audit_logs_tool_ts_id");
        expect(planText).not.toContain("SCAN audit_logs");

        const entries: AuditEntry[] = [
          {
            timestamp: "2026-04-19T10:00:00.000Z",
            requestId: "req-1",
            tool: "pg_read_query",
            category: "read",
            scope: "read",
            user: "alice",
            scopes: ["read"],
            durationMs: 12,
            success: true,
            args: { sql: "SELECT '100%_done'" },
            tokenEstimate: 30,
          },
          {
            timestamp: "2026-04-19T10:01:00.000Z",
            requestId: "req-2",
            tool: "pg_write_query",
            category: "write",
            scope: "write",
            user: "alice",
            scopes: ["write"],
            durationMs: 18,
            success: false,
            error: "1000Xdone failure",
            args: { sql: "UPDATE t SET x = 1" },
            tokenEstimate: 20,
          },
        ];
        sysDb.insertAuditBatch(entries);

        // Literal % and _ must be escaped rather than acting as SQLite wildcards
        const wildcardSearch = sysDb.searchAuditLogs({ search: "100%_done" });
        expect(wildcardSearch.totalCount).toBe(1);
        expect(wildcardSearch.entries[0]?.requestId).toBe("req-1");

        // Metrics snapshot round-trip (track req-1 as local so flushToDb's sibling sync does not double-count it)
        const reg1 = new MetricsRegistry();
        reg1.trackLocalRequestId("req-1", "pg_read_query");
        reg1.recordToolCall("pg_read_query", 42, true, 10, 50);
        reg1.recordResourceRead("postgres://metrics", 900);
        reg1.setSystemDb(sysDb);
        reg1.flushToDb();
        reg1.close();

        const reg2 = new MetricsRegistry();
        reg2.setSystemDb(sysDb);
        const hydrated = reg2.getSummary();
        expect(hydrated.tools["pg_read_query"]?.calls).toBe(1);
        expect(hydrated.tools["pg_read_query"]?.p50).toBe(42);
        expect(hydrated.resources["postgres://metrics"]?.readBytes).toBe(900);
        reg2.close();
      } finally {
        sysDb.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("supports JSONL fallback and OAuth admin scope enforcement in pg_audit_search", async () => {
      const dir = join(tmpdir(), `pg-mcp-audit-tool-${randomUUID()}`);
      const logPath = join(dir, "audit.jsonl");
      const auditLogger = new AuditLogger(
        {
          enabled: true,
          logPath,
          redact: false,
          auditReads: true,
          maxSizeBytes: 1_000_000,
          backup: {
            enabled: false,
            backupDir: join(dir, "snapshots"),
            includeData: false,
            maxAgeDays: 7,
            maxCount: 10,
            maxDataSizeBytes: 1_000_000,
          },
        },
        [dir],
      );
      const sysDb = new SystemDb({
        dbPath: join(dir, "audit.sqlite"),
        allowedIoRoots: [dir],
      });

      try {
        auditLogger.log({
          timestamp: "2026-04-19T11:00:00.000Z",
          requestId: "r-jsonl",
          tool: "pg_list_tables",
          category: "read",
          scope: "read",
          user: null,
          scopes: [],
          durationMs: 4,
          success: true,
        });

        // Before SystemDb is attached, search falls back to JSONL
        const jsonlRes = await auditLogger.search({ tool: "pg_list_tables" });
        expect(jsonlRes.source).toBe("jsonl");
        expect(jsonlRes.totalCount).toBe(1);

        // Attach SystemDb; buffered sqliteQueue flushes automatically
        await sysDb.init();
        auditLogger.setSystemDb(sysDb);

        const adapter = new PostgresAdapter();
        adapter.setAuditLogger(auditLogger);
        const tool = createAuditSearchTool(adapter);
        const ctx = adapter.createContext();

        const denied = (await runWithAuthContext(
          {
            authenticated: true,
            scopes: ["read"],
            subject: "viewer",
          },
          () => tool.handler({}, ctx),
        )) as { success: boolean; code?: string };
        expect(denied.success).toBe(false);

        const allowed = (await runWithAuthContext(
          {
            authenticated: true,
            scopes: ["admin"],
            subject: "dba",
          },
          () => tool.handler({ tool: "pg_list_tables", limit: 10, offset: 0 }, ctx),
        )) as {
          success: boolean;
          source?: string;
          totalCount?: number;
          count?: number;
        };
        expect(allowed).toMatchObject({
          success: true,
          source: "sqlite",
          totalCount: 1,
          count: 1,
        });
      } finally {
        await auditLogger.close();
        sysDb.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe("O3: Standalone stdio Prometheus metrics exporter", () => {
    it("serves /metrics and /health, enforces Host validation, and checks optional Bearer auth", async () => {
      const server = startStdioMetricsServer({
        port: 0,
        host: "127.0.0.1",
        authToken: "secret-metrics-token",
      });

      try {
        await new Promise<void>((resolve) => {
          if (server.listening) resolve();
          else server.once("listening", () => resolve());
        });
        const addr = server.address();
        const port = typeof addr === "object" && addr !== null ? addr.port : 0;
        expect(port).toBeGreaterThan(0);

        const health = await httpGet(port, "/health");
        expect(health.status).toBe(200);

        const badHost = await httpGet(port, "/metrics", {
          Host: "evil.attacker.invalid",
        });
        expect(badHost.status).toBe(403);

        const unauth = await httpGet(port, "/metrics");
        expect(unauth.status).toBe(401);

        const ok = await httpGet(port, "/metrics", {
          Authorization: "Bearer secret-metrics-token",
        });
        expect(ok.status).toBe(200);
        expect(String(ok.headers["content-type"])).toContain(
          "text/plain; version=0.0.4",
        );
        expect(ok.body).toContain("postgres_mcp_server_info");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
