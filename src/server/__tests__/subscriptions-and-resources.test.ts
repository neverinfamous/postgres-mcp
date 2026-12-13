/**
 * Unit tests for:
 * - SEP-2549 resource cache hints (`ttlMs` & fail-closed `cacheScope: "private"`)
 * - `postgres://help`, `postgres://help/{group}`, and `postgres://table/{name}` templates
 * - `SubscriptionManager` & `resources/subscribe` (`A6`)
 * - `enforceHttpRpcScopeGuard` pre-SDK batch & OAuth `read` scope gating (`A9`)
 */

import type { ServerResponse } from "node:http";
import { describe, it, expect, vi } from "vitest";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { PostgresAdapter } from "../../adapters/postgresql/index.js";
import { getPostgresResources } from "../../adapters/postgresql/resources/index.js";
import { parseToolFilter } from "../../filtering/tool-filter.js";
import { runWithAuthContext } from "../../auth/auth-context.js";
import {
  SubscriptionManager,
  MAX_SUBSCRIPTIONS_PER_SESSION,
} from "../subscription-manager.js";
import { setupSubscriptions } from "../subscriptions.js";
import {
  registerDynamicTableResource,
  registerHelpResources,
} from "../resources.js";
import {
  enforceHttpRpcScopeGuard,
  MAX_RPC_BATCH_SIZE,
} from "../../transports/http/rpc-scope-guard.js";

describe("SEP-2549 Resource Cache Hints", () => {
  it("assigns fail-closed cacheScope='private' and valid non-negative ttlMs to all 22 PostgreSQL resources", () => {
    const adapter = new PostgresAdapter();
    const resources = getPostgresResources(adapter);
    expect(resources.length).toBe(22);

    for (const res of resources) {
      expect(res.cacheScope, `${res.uri} must be private`).toBe("private");
      expect(
        typeof res.ttlMs === "number" &&
          Number.isSafeInteger(res.ttlMs) &&
          res.ttlMs >= 0,
        `${res.uri} must define non-negative integer ttlMs`,
      ).toBe(true);
    }
  });
});

describe("ResourceTemplates (postgres://help/{group} & postgres://table/{name}) and Subscriptions", () => {
  it("serves filter-aware postgres://help, postgres://help/{group}, postgres://table/{name}, and resources/subscribe", async () => {
    const adapter = new PostgresAdapter();
    vi.spyOn(adapter, "describeTable").mockResolvedValue({
      name: "users",
      schema: "public",
      type: "table",
      columns: [{ name: "id", type: "integer", nullable: false }],
    });

    const filter = parseToolFilter("core");
    const server = new McpServer(
      { name: "test-pg-resources", version: "4.0.0" },
      { capabilities: { resources: { subscribe: true } } },
    );
    const subMgr = new SubscriptionManager(server);
    setupSubscriptions(server, subMgr, () => "appdb");
    registerHelpResources(server, adapter, filter.enabledTools, true);
    registerDynamicTableResource(server, adapter, true);

    const client = new Client({ name: "test-res-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const templates = await client.listResourceTemplates();
      const templateUris = templates.resourceTemplates.map(
        (t) => t.uriTemplate,
      );
      expect(templateUris).toContain("postgres://help/{group}");
      expect(templateUris).toContain("postgres://table/{name}");

      const helpDir = await client.readResource({ uri: "postgres://help" });
      const dirJson = JSON.parse(helpDir.contents[0]?.text as string) as {
        groups: { name: string }[];
      };
      const names = dirJson.groups.map((g) => g.name);
      expect(names).toContain("core");
      expect(names).toContain("gotchas");
      expect(names).not.toContain("vector");

      const coreHelp = await client.readResource({
        uri: "postgres://help/core",
      });
      const coreJson = JSON.parse(coreHelp.contents[0]?.text as string) as {
        group: string;
        toolCount: number;
      };
      expect(coreJson.group).toBe("core");
      expect(coreJson.toolCount).toBeGreaterThan(0);

      await expect(
        client.readResource({ uri: "postgres://help/vector" }),
      ).rejects.toThrow(/not enabled/);

      const tableRes = await client.readResource({
        uri: "postgres://table/public.users",
      });
      const tableJson = JSON.parse(tableRes.contents[0]?.text as string) as {
        _security_advisory: string;
        name: string;
      };
      expect(tableJson.name).toBe("users");
      expect(tableJson._security_advisory).toContain("UNTRUSTED");

      await expect(
        client.readResource({ uri: "postgres://table/bad;drop" }),
      ).rejects.toThrow(/Invalid table identifier/);

      // Subscriptions
      await client.subscribeResource({ uri: "postgres://health" });
      expect(subMgr.hasSubscribers("postgres://health")).toBe(true);

      await expect(
        client.subscribeResource({ uri: "postgres://audit" }),
      ).rejects.toThrow(/not subscribable/);

      await client.unsubscribeResource({ uri: "postgres://health" });
      expect(subMgr.hasSubscribers("postgres://health")).toBe(false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("enforces MAX_SUBSCRIPTIONS_PER_SESSION and disconnect cleanup", () => {
    const mgr = new SubscriptionManager();
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_SESSION; i++) {
      mgr.subscribe(`postgres://table/t_${String(i)}`, "sess-1");
    }
    expect(() =>
      mgr.subscribe("postgres://table/overflow", "sess-1"),
    ).toThrow(/Maximum subscriptions per session/);

    mgr.unsubscribeSession("sess-1");
    expect(mgr.hasSubscribers("postgres://table/t_0")).toBe(false);
  });
});

describe("enforceHttpRpcScopeGuard", () => {
  function createMockRes(): {
    res: ServerResponse;
    getStatus: () => number;
    getBody: () => string;
  } {
    let status = 200;
    let body = "";
    const res = {
      writeHead(code: number) {
        status = code;
        return this;
      },
      end(chunk?: string) {
        body = chunk ?? "";
        return this;
      },
    } as unknown as ServerResponse;
    return { res, getStatus: () => status, getBody: () => body };
  }

  it("rejects empty or oversized JSON-RPC batches", () => {
    const empty = createMockRes();
    expect(enforceHttpRpcScopeGuard([], empty.res)).toBe(false);
    expect(empty.getStatus()).toBe(400);

    const oversized = createMockRes();
    const batch = Array.from({ length: MAX_RPC_BATCH_SIZE + 1 }, () => ({
      jsonrpc: "2.0",
      method: "ping",
    }));
    expect(enforceHttpRpcScopeGuard(batch, oversized.res)).toBe(false);
    expect(oversized.getStatus()).toBe(400);
  });

  it("enforces read OAuth scope on skills/* and skill:// reads", () => {
    const unprivCtx = {
      authenticated: true,
      scopes: [],
      claims: { sub: "u1" },
    };
    const readCtx = {
      authenticated: true,
      scopes: ["read"],
      claims: { sub: "u2" },
    };

    runWithAuthContext(unprivCtx, () => {
      const deniedSkillList = createMockRes();
      expect(
        enforceHttpRpcScopeGuard({ method: "skills/list" }, deniedSkillList.res),
      ).toBe(false);
      expect(deniedSkillList.getStatus()).toBe(403);

      const deniedSkillUri = createMockRes();
      expect(
        enforceHttpRpcScopeGuard(
          {
            method: "resources/read",
            params: { uri: "skill://postgres/SKILL.md" },
          },
          deniedSkillUri.res,
        ),
      ).toBe(false);
      expect(deniedSkillUri.getStatus()).toBe(403);
    });

    runWithAuthContext(readCtx, () => {
      const ok = createMockRes();
      expect(enforceHttpRpcScopeGuard({ method: "skills/list" }, ok.res)).toBe(
        true,
      );
      expect(
        enforceHttpRpcScopeGuard(
          {
            method: "resources/read",
            params: { uri: "skill://postgres/SKILL.md" },
          },
          ok.res,
        ),
      ).toBe(true);
    });
  });
});
