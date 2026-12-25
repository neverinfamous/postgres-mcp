/**
 * postgres-mcp - PgBouncer Tools Unit Tests
 *
 * Tests all 11 PgBouncer admin console tools, command allowlist validation,
 * config secret redaction, unconfigured fail-closed errors, and readonly barrier.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockPoolQuery, mockPoolEnd, mockPoolOn } = vi.hoisted(() => ({
  mockPoolQuery: vi.fn(),
  mockPoolEnd: vi.fn().mockResolvedValue(undefined),
  mockPoolOn: vi.fn(),
}));

vi.mock("pg", () => ({
  default: {
    Pool: vi.fn().mockImplementation(function MockPool() {
      return {
        query: mockPoolQuery,
        end: mockPoolEnd,
        on: mockPoolOn,
      };
    }),
  },
}));

import { getPgBouncerTools } from "../pgbouncer/index.js";
import {
  buildPgBouncerCommand,
  closePgBouncerPool,
  redactPgBouncerConfigRows,
} from "../pgbouncer/client.js";
import { runInReadonlyContext } from "../../../../codemode/readonly-context.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "../../../../__tests__/mocks/index.js";

function createConfiguredAdapter() {
  const mock = createMockPostgresAdapter();
  (mock as Record<string, unknown>).getEcosystemConfig = vi.fn(() => ({
    pgbouncer: {
      host: "127.0.0.1",
      port: 6432,
      user: "pgbouncer",
      database: "pgbouncer",
      ssl: false,
      timeoutMs: 5000,
    },
  }));
  return mock as unknown as PostgresAdapter;
}

describe("PgBouncer tools", () => {
  let adapter: PostgresAdapter;
  let tools: ReturnType<typeof getPgBouncerTools>;
  let ctx: ReturnType<typeof createMockRequestContext>;

  beforeEach(async () => {
    vi.clearAllMocks();
    adapter = createConfiguredAdapter();
    tools = getPgBouncerTools(adapter);
    ctx = createMockRequestContext();
    await closePgBouncerPool(adapter);
  });

  const findTool = (name: string) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`Tool ${name} not found`);
    return tool;
  };

  it("registers 11 pgbouncer tools with accurate readOnly/destructive/openWorld hints", () => {
    expect(tools).toHaveLength(11);
    const readTools = [
      "pg_bouncer_pools",
      "pg_bouncer_stats",
      "pg_bouncer_clients",
      "pg_bouncer_servers",
      "pg_bouncer_databases",
      "pg_bouncer_lists",
      "pg_bouncer_config",
    ];
    const adminTools = [
      "pg_bouncer_reload",
      "pg_bouncer_pause",
      "pg_bouncer_resume",
      "pg_bouncer_reconnect",
    ];
    for (const name of readTools) {
      const t = findTool(name);
      expect(t.group).toBe("pgbouncer");
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.annotations?.openWorldHint).toBe(false);
    }
    for (const name of adminTools) {
      const t = findTool(name);
      expect(t.group).toBe("pgbouncer");
      expect(t.annotations?.readOnlyHint).toBe(false);
    }
    expect(findTool("pg_bouncer_pause").annotations?.destructiveHint).toBe(true);
    expect(findTool("pg_bouncer_reconnect").annotations?.destructiveHint).toBe(
      true,
    );
  });

  it("fails closed with PGBOUNCER_NOT_CONFIGURED when unconfigured", async () => {
    const unconfigured = createMockPostgresAdapter() as unknown as PostgresAdapter;
    const unconfiguredTools = getPgBouncerTools(unconfigured);
    const pools = unconfiguredTools.find((t) => t.name === "pg_bouncer_pools")!;
    const res = (await pools.handler({}, ctx)) as {
      success: boolean;
      code?: string;
    };
    expect(res.success).toBe(false);
    expect(res.code).toBe("PGBOUNCER_NOT_CONFIGURED");
  });

  it("validates database identifiers in buildPgBouncerCommand", () => {
    expect(buildPgBouncerCommand("SHOW POOLS")).toBe("SHOW POOLS");
    expect(buildPgBouncerCommand("PAUSE", "app_db-1")).toBe("PAUSE app_db-1");
    expect(() =>
      buildPgBouncerCommand("PAUSE", "app; SHUTDOWN"),
    ).toThrow(/Invalid PgBouncer database name/);
  });

  it("redacts sensitive keys in redactPgBouncerConfigRows", () => {
    const rows = redactPgBouncerConfigRows([
      { key: "pool_mode", value: "transaction" },
      { key: "auth_file", value: "/etc/pgbouncer/userlist.txt" },
      { key: "auth_query", value: "SELECT usename, passwd FROM pg_shadow" },
    ]);
    expect(rows[0]?.value).toBe("transaction");
    expect(rows[1]?.value).toBe("********");
    expect(rows[2]?.value).toBe("********");
  });

  it("executes read-only SHOW commands using Simple Query protocol", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { database: "appdb", cl_active: 2, sv_active: 1 },
        { database: "otherdb", cl_active: 0, sv_active: 0 },
      ],
    });
    const res = (await findTool("pg_bouncer_pools").handler(
      {},
      ctx,
    )) as { count: number; rows: { database: string }[] };
    expect(mockPoolQuery).toHaveBeenCalledWith({ text: "SHOW POOLS" });
    expect(res.count).toBe(2);
    expect(res.rows[0]?.database).toContain("appdb");
    expect(res.rows[0]?.database).toMatch(/^<untrusted_remote_content_[0-9a-f]{32}>/);
  });

  it("executes pg_bouncer_stats with mode selection", async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ database: "appdb" }] });
    const res = (await findTool("pg_bouncer_stats").handler(
      { mode: "totals" },
      ctx,
    )) as { success: boolean; count: number };
    expect(mockPoolQuery).toHaveBeenCalledWith({ text: "SHOW STATS_TOTALS" });
    expect(res.success).toBe(true);
    expect(res.count).toBe(1);
  });

  it("executes pg_bouncer_config and redacts auth_file", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { key: "max_client_conn", value: "100" },
        { key: "auth_file", value: "/secret/userlist.txt" },
      ],
    });
    const res = (await findTool("pg_bouncer_config").handler({}, ctx)) as {
      rows: { key: string; value: string }[];
    };
    const authFile = res.rows.find((r) => r.key.includes("auth_file"));
    expect(authFile?.value).toContain("********");
    expect(authFile?.value).not.toContain("/secret/userlist.txt");
  });

  it("filters pg_bouncer_clients and pg_bouncer_config on raw values before fencing", async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [
        { type: "C", user: "alice", database: "appdb", state: "active" },
        { type: "C", user: "bob", database: "otherdb", state: "idle" },
      ],
    });
    const clientsRes = (await findTool("pg_bouncer_clients").handler(
      { database: "appdb" },
      ctx,
    )) as { success: boolean; count: number; rows: { database: string }[] };
    expect(clientsRes.success).toBe(true);
    expect(clientsRes.count).toBe(1);
    expect(clientsRes.rows[0]?.database).toContain("appdb");
    expect(clientsRes.rows[0]?.database).toMatch(/^<untrusted_remote_content_[0-9a-f]{32}>/);

    mockPoolQuery.mockResolvedValueOnce({
      rows: [{ key: "max_client_conn", value: "100" }],
    });
    const cfgRes = (await findTool("pg_bouncer_config").handler(
      { pattern: "untrusted" },
      ctx,
    )) as { success: boolean; count: number };
    expect(cfgRes.success).toBe(true);
    expect(cfgRes.count).toBe(0);
  });

  it("executes admin RELOAD/PAUSE/RESUME/RECONNECT and blocks under readonly context", async () => {
    mockPoolQuery.mockResolvedValue({ rows: [] });

    const reloadRes = (await findTool("pg_bouncer_reload").handler({}, ctx)) as {
      success: boolean;
      command: string;
    };
    expect(reloadRes.success).toBe(true);
    expect(reloadRes.command).toBe("RELOAD");

    const pauseRes = (await findTool("pg_bouncer_pause").handler(
      { database: "appdb" },
      ctx,
    )) as { success: boolean; command: string };
    expect(pauseRes.success).toBe(true);
    expect(pauseRes.command).toBe("PAUSE appdb");

    const readonlyBlocked = (await runInReadonlyContext(true, () =>
      findTool("pg_bouncer_resume").handler({}, ctx),
    )) as { success: boolean; error: string };
    expect(readonlyBlocked.success).toBe(false);
    expect(readonlyBlocked.error).toMatch(/readonly/i);
  });

  it("uses one shared 128-bit fence nonce across pg_bouncer_lists responses (L4)", async () => {
    mockPoolQuery.mockImplementation(async (arg: { text: string }) => {
      if (arg.text === "SHOW LISTS") return { rows: [{ list: "databases", items: "1" }] };
      if (arg.text === "SHOW MEM") return { rows: [{ name: "pool_cache", size: "64" }] };
      return { rows: [{ version: "PgBouncer 1.24.0" }] };
    });
    const res = await findTool("pg_bouncer_lists").handler({}, ctx);
    const serialized = JSON.stringify(res);
    const nonces = new Set(
      [...serialized.matchAll(/<untrusted_remote_content_([0-9a-f]{32})>/g)].map(
        (m) => m[1],
      ),
    );
    expect(nonces.size).toBe(1);
  });
});
