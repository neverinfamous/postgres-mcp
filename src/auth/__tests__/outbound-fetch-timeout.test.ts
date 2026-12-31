/**
 * postgres-mcp - Outbound Fetch Defensive Default Timeout Tests
 *
 * Exercises real ephemeral loopback HTTP servers (`127.0.0.1`, port `0`) to
 * verify `pinnedFetch` and `createGuardedFetch` enforce timeouts and clean up
 * timers/sockets cleanly.
 */

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS,
  createGuardedFetch,
  pinnedFetch,
  readBoundedJson,
} from "../outbound-fetch.js";

async function withLoopbackServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${String(addr.port)}`;
  try {
    await fn(baseUrl);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

describe("outbound-fetch defensive request timeout", () => {
  it("exports a positive safe-integer DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS", () => {
    expect(Number.isSafeInteger(DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS)).toBe(true);
    expect(DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("rejects stalled responses when pinnedFetch timeoutMs expires", async () => {
    await withLoopbackServer(
      (_req, _res) => {
        // Intentionally never end response to simulate a hung endpoint
      },
      async (baseUrl) => {
        await expect(
          pinnedFetch(`${baseUrl}/hung`, undefined, {
            allowLoopback: true,
            timeoutMs: 50,
          }),
        ).rejects.toThrow(/timed out after 50ms/);
      },
    );
  });

  it("resolves fast responses and clears timer cleanly", async () => {
    await withLoopbackServer(
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      },
      async (baseUrl) => {
        const res = await pinnedFetch(`${baseUrl}/ok`, undefined, {
          allowLoopback: true,
          timeoutMs: 2000,
        });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('{"ok":true}');
      },
    );
  });

  it("enforces timeoutMs in createGuardedFetch when init.signal is omitted", async () => {
    await withLoopbackServer(
      (_req, _res) => {
        // Intentionally never end response
      },
      async (baseUrl) => {
        const guardedFetch = createGuardedFetch({
          allowLoopback: true,
          timeoutMs: 50,
        });
        await expect(guardedFetch(`${baseUrl}/hung`)).rejects.toThrow(
          /timed out after 50ms/,
        );
      },
    );
  });

  it("rejects 3xx redirect responses cleanly without unhandled stream error", async () => {
    await withLoopbackServer(
      (_req, res) => {
        res.writeHead(302, { location: "https://example.com/other" });
        res.end();
      },
      async (baseUrl) => {
        await expect(
          pinnedFetch(`${baseUrl}/redirect`, undefined, {
            allowLoopback: true,
            timeoutMs: 2000,
          }),
        ).rejects.toThrow(/Disallowed HTTP redirect \(302\)/);
      },
    );
  });

  it("rejects deeply nested JSON responses in readBoundedJson before JSON.parse", async () => {
    const deepPayload = "[".repeat(10_000) + "]".repeat(10_000);
    const resp = new Response(deepPayload, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    await expect(readBoundedJson(resp)).rejects.toThrow(
      /maximum JSON nesting depth/i,
    );
  });
});
