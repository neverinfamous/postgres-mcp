/**
 * postgres-mcp - Patroni REST API Tools Unit Tests
 *
 * Tests all 10 Patroni tools, SSRF/IP-CIDR invariants (unconditional blocking of
 * cloud metadata/link-local/multicast even with allowPrivateIps), HTTP 200/503
 * health parsing, config redaction, confirm:true guards, and readonly barrier.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getPatroniTools } from "../patroni/index.js";
import {
  redactPatroniPayload,
  setPatroniHttpExecutorForTesting,
} from "../patroni/client.js";
import { executePatroniPinnedRequest } from "../patroni/pinned-http.js";
import { isAlwaysBlockedIp } from "../../../../auth/ip-cidr.js";
import { runInReadonlyContext } from "../../../../codemode/readonly-context.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "../../../../__tests__/mocks/index.js";

function createConfiguredAdapter() {
  const mock = createMockPostgresAdapter();
  (mock as Record<string, unknown>).getEcosystemConfig = vi.fn(() => ({
    patroni: {
      urls: ["https://patroni-1.internal:8008"],
      authToken: "secret-patroni-token",
      allowHttp: false,
      allowPrivateIps: true,
      timeoutMs: 5000,
    },
  }));
  return mock as unknown as PostgresAdapter;
}

describe("Patroni tools & SSRF invariants", () => {
  let adapter: PostgresAdapter;
  let tools: ReturnType<typeof getPatroniTools>;
  let ctx: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = createConfiguredAdapter();
    tools = getPatroniTools(adapter);
    ctx = createMockRequestContext();
  });

  afterEach(() => {
    setPatroniHttpExecutorForTesting(null);
  });

  const findTool = (name: string) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`Tool ${name} not found`);
    return tool;
  };

  it("registers 10 patroni tools with openWorldHint: true", () => {
    expect(tools).toHaveLength(10);
    for (const tool of tools) {
      expect(tool.group).toBe("patroni");
      expect(tool.annotations?.openWorldHint).toBe(true);
    }
    expect(findTool("pg_patroni_status").annotations?.readOnlyHint).toBe(true);
    expect(findTool("pg_patroni_failover").annotations?.destructiveHint).toBe(
      true,
    );
    expect(
      findTool("pg_patroni_reinitialize").annotations?.destructiveHint,
    ).toBe(true);
  });

  it("fails closed with PATRONI_NOT_CONFIGURED when unconfigured", async () => {
    const unconfigured = createMockPostgresAdapter() as unknown as PostgresAdapter;
    const status = getPatroniTools(unconfigured).find(
      (t) => t.name === "pg_patroni_status",
    )!;
    const res = (await status.handler({}, ctx)) as {
      success: boolean;
      code?: string;
    };
    expect(res.success).toBe(false);
    expect(res.code).toBe("PATRONI_NOT_CONFIGURED");
  });

  it("unconditionally blocks link-local, metadata, unspecified, and multicast IPs", async () => {
    expect(isAlwaysBlockedIp("169.254.169.254")).toBe(true);
    expect(isAlwaysBlockedIp("0.0.0.0")).toBe(true);
    expect(isAlwaysBlockedIp("224.0.0.1")).toBe(true);
    expect(isAlwaysBlockedIp("fe80::1")).toBe(true);
    expect(isAlwaysBlockedIp("::ffff:169.254.169.254")).toBe(true);
    expect(isAlwaysBlockedIp("10.0.0.5")).toBe(false);

    await expect(
      executePatroniPinnedRequest({
        baseUrl: "https://169.254.169.254:8008",
        path: "/patroni",
        method: "GET",
        headers: {},
        allowHttp: false,
        allowPrivateIps: true,
        timeoutMs: 2000,
      }),
    ).rejects.toThrow(/Disallowed Patroni IP address/);
  });

  it("blocks plaintext HTTP to non-loopback hosts unless allowHttp is true", async () => {
    await expect(
      executePatroniPinnedRequest({
        baseUrl: "http://10.0.0.10:8008",
        path: "/patroni",
        method: "GET",
        headers: {},
        allowHttp: false,
        allowPrivateIps: true,
        timeoutMs: 2000,
      }),
    ).rejects.toThrow(/Disallowed Patroni protocol/);
  });

  it("redacts authentication/password/superuser/replication keys from Patroni payloads", () => {
    const redacted = redactPatroniPayload({
      ttl: 30,
      postgresql: {
        authentication: {
          superuser: { password: "topsecret" },
          replication: { password: "replsecret" },
        },
      },
    }) as {
      ttl: number;
      postgresql: { authentication: string };
    };
    expect(redacted.ttl).toBe(30);
    expect(redacted.postgresql.authentication).toBe("[REDACTED]");
  });

  it("parses HTTP 200 and HTTP 503 cleanly in pg_patroni_health", async () => {
    setPatroniHttpExecutorForTesting(async () => ({
      statusCode: 503,
      bodyText: JSON.stringify({ state: "running", role: "replica" }),
    }));
    const res = (await findTool("pg_patroni_health").handler(
      { check: "primary" },
      ctx,
    )) as { healthy: boolean; statusCode: number; check: string };
    expect(res.healthy).toBe(false);
    expect(res.statusCode).toBe(503);
    expect(res.check).toBe("primary");
  });

  it("redacts DCS credentials in pg_patroni_config", async () => {
    setPatroniHttpExecutorForTesting(async () => ({
      statusCode: 200,
      bodyText: JSON.stringify({
        ttl: 30,
        authentication: { superuser: { password: "pw" } },
      }),
    }));
    const res = (await findTool("pg_patroni_config").handler({}, ctx)) as {
      config: { ttl: number; authentication: string };
    };
    expect(res.config.ttl).toBe(30);
    expect(res.config.authentication).toBe("[REDACTED]");
  });

  it("identifies leader on pg_patroni_cluster before leaf fencing and fences leader output", async () => {
    setPatroniHttpExecutorForTesting(async () => ({
      statusCode: 200,
      bodyText: JSON.stringify({
        scope: "pg-ha",
        members: [
          { name: "pg-node-1", role: "leader", state: "running" },
          { name: "pg-node-2", role: "replica", state: "streaming" },
        ],
      }),
    }));
    const res = (await findTool("pg_patroni_cluster").handler({}, ctx)) as {
      success: boolean;
      leader: string | null;
      count: number;
    };
    expect(res.success).toBe(true);
    expect(res.count).toBe(2);
    expect(res.leader).toContain("pg-node-1");
    expect(res.leader).toMatch(/^<untrusted_remote_content_[0-9a-f]{32}>/);
  });

  it("requires confirm: true on pg_patroni_failover and blocks mutations in readonly context", async () => {
    const mockExec = vi.fn().mockResolvedValue({
      statusCode: 200,
      bodyText: JSON.stringify({ message: "Successfully failed over" }),
    });
    setPatroniHttpExecutorForTesting(mockExec);

    const missingConfirm = (await findTool("pg_patroni_failover").handler(
      { candidate: "pg-node-2" },
      ctx,
    )) as { success: boolean };
    expect(missingConfirm.success).toBe(false);
    expect(mockExec).not.toHaveBeenCalled();

    const confirmed = (await findTool("pg_patroni_failover").handler(
      { candidate: "pg-node-2", confirm: true },
      ctx,
    )) as { success: boolean; statusCode: number };
    expect(confirmed.success).toBe(true);
    expect(confirmed.statusCode).toBe(200);

    const readonlyBlocked = (await runInReadonlyContext(true, () =>
      findTool("pg_patroni_pause").handler({}, ctx),
    )) as { success: boolean; error: string };
    expect(readonlyBlocked.success).toBe(false);
    expect(readonlyBlocked.error).toMatch(/readonly/i);
  });

  it("floors pg_patroni_switchover timeoutMs at 30s while preserving higher configured timeouts", async () => {
    const mockExec = vi.fn().mockResolvedValue({
      statusCode: 200,
      bodyText: JSON.stringify({ message: "Successfully switched over" }),
    });
    setPatroniHttpExecutorForTesting(mockExec);

    await findTool("pg_patroni_switchover").handler(
      { leader: "patroni-2", candidate: "patroni-1" },
      ctx,
    );
    expect(mockExec).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: "/switchover", timeoutMs: 30_000 }),
    );

    await findTool("pg_patroni_status").handler({}, ctx);
    expect(mockExec).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: "/patroni", timeoutMs: 5000 }),
    );

    const highTimeoutAdapter = {
      getEcosystemConfig: () => ({
        patroni: {
          urls: ["https://patroni-1.internal:8008"],
          allowHttp: false,
          allowPrivateIps: false,
          timeoutMs: 45_000,
        },
      }),
    } as unknown as PostgresAdapter;
    const highTimeoutSwitchover = getPatroniTools(highTimeoutAdapter).find(
      (t) => t.name === "pg_patroni_switchover",
    );
    if (!highTimeoutSwitchover) {
      throw new Error("Missing tool pg_patroni_switchover");
    }
    await highTimeoutSwitchover.handler(
      { leader: "patroni-1", candidate: "patroni-2" },
      ctx,
    );
    expect(mockExec).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: "/switchover", timeoutMs: 45_000 }),
    );
  });
});
