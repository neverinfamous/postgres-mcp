/**
 * Regression tests for HTTP, Streamable HTTP, and SSE transport hardening.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import {
  assertHttpBindIsSafe,
  BodyReadError,
  MAX_JSON_NESTING_DEPTH,
  MAX_JSONRPC_BATCH_SIZE,
  parseRequestUrl,
  readBody,
  teardownRejectedRequest,
  validatePostContentType,
} from "../http/body-and-bind.js";
import { setCorsHeaders } from "../http/security.js";
import {
  enforceHttpRpcScopeGuard,
  MAX_RPC_BATCH_SIZE,
} from "../http/rpc-scope-guard.js";
import { runWithAuthContext } from "../../auth/auth-context.js";
import { StreamableSessionManager } from "../http/session-manager.js";
import { handleStreamableRequest } from "../http/streamable.js";
import { handleStatelessRequest } from "../http/stateless.js";
import { handleHealthCheck, handleRootInfo } from "../http/handlers.js";
import { startStdioMetricsServer } from "../http/metrics-endpoint.js";
import { HttpTransport } from "../http/server.js";
import { PostgresMcpServer } from "../../server/mcp-server.js";
import type { DatabaseAdapter } from "../../adapters/database-adapter.js";
import { parseToolFilter } from "../../filtering/tool-filter.js";

vi.mock("../../utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    isLevelEnabled: vi.fn(() => false),
    setMcpServer: vi.fn(),
    setLoggerName: vi.fn(),
  },
}));

function createMockRequest(
  overrides: Partial<IncomingMessage> & { body?: string } = {},
): IncomingMessage {
  const emitter = new EventEmitter();
  const req = Object.assign(emitter, {
    method: "GET",
    url: "/mcp",
    headers: { host: "127.0.0.1:3000" },
    socket: { remoteAddress: "127.0.0.1" },
    setTimeout: vi.fn(),
    destroy: vi.fn(),
    ...overrides,
  }) as unknown as IncomingMessage;

  if (overrides.body !== undefined) {
    const raw = overrides.body;
    queueMicrotask(() => {
      if (raw.length > 0) {
        emitter.emit("data", Buffer.from(raw, "utf8"));
      }
      emitter.emit("end");
    });
  }
  return req;
}

function createMockResponse(): ServerResponse & {
  _headers: Record<string, string>;
  _statusCode: number | null;
  _body: string;
  setTimeoutMock: ReturnType<typeof vi.fn>;
} {
  const headers: Record<string, string> = {};
  const setTimeoutMock = vi.fn();
  return {
    _headers: headers,
    _statusCode: null,
    _body: "",
    setTimeoutMock,
    setTimeout: setTimeoutMock,
    setHeader: vi.fn((name: string, value: string) => {
      headers[name.toLowerCase()] = value;
    }),
    getHeader: vi.fn((name: string) => headers[name.toLowerCase()]),
    on: vi.fn(),
    writeHead: vi.fn(function (
      this: { _statusCode: number; _headers: Record<string, string> },
      code: number,
      hdrs?: Record<string, string>,
    ) {
      this._statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          this._headers[k.toLowerCase()] = v;
        }
      }
    }),
    end: vi.fn(function (this: { _body: string }, body?: string) {
      if (body !== undefined) this._body = body;
    }),
    headersSent: false,
  } as unknown as ServerResponse & {
    _headers: Record<string, string>;
    _statusCode: number | null;
    _body: string;
    setTimeoutMock: ReturnType<typeof vi.fn>;
  };
}

describe("HTTP / Streamable / SSE Hardening Regressions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("StreamableSessionManager absolute TTL under active SSE", () => {
    it("evicts sessions past absoluteTtlMs even when inFlightRequests > 0, while protecting idle in-flight sessions", async () => {
      const mgr = new StreamableSessionManager(new Map(), {
        idleTimeoutMs: 1_000,
        absoluteTtlMs: 5_000,
      });

      const sseTransport = {
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as NodeStreamableHTTPServerTransport;
      mgr.register("sid-sse", sseTransport, null);

      const t0 = Date.now();
      let releaseSse!: () => void;
      const pending = mgr.runInFlight(
        "sid-sse",
        () =>
          new Promise<void>((resolve) => {
            releaseSse = resolve;
          }),
      );

      // Past idle timeout (2s > 1s), before absolute TTL (2s < 5s): protected
      expect(mgr.sweep(t0 + 2_000)).toEqual([]);
      expect(mgr.size).toBe(1);

      // Past absolute TTL (6s > 5s): must evict even with active inFlightRequests
      expect(mgr.sweep(t0 + 6_000)).toEqual(["sid-sse"]);
      expect(mgr.size).toBe(0);

      releaseSse();
      await pending;
      await mgr.closeAll();
    });
  });

  describe("SSE timeout bypass & Content-Type enforcement", () => {
    it("disables socket inactivity timeout on GET /mcp SSE requests", async () => {
      const handleRequest = vi.fn().mockResolvedValue(undefined);
      const mockTransport = {
        handleRequest,
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as NodeStreamableHTTPServerTransport;

      const transports = new Map<string, NodeStreamableHTTPServerTransport>([
        ["sid-1", mockTransport],
      ]);
      const req = createMockRequest({
        method: "GET",
        headers: { host: "127.0.0.1:3000", "mcp-session-id": "sid-1" },
      });
      const res = createMockResponse();

      await handleStreamableRequest(req, res, { port: 3000 }, transports);

      expect(req.setTimeout).toHaveBeenCalledWith(0);
      expect(res.setTimeoutMock).toHaveBeenCalledWith(0);
      expect(handleRequest).toHaveBeenCalledTimes(1);
    });

    it("rejects non-JSON POST Content-Type with 415 on streamable and stateless handlers", async () => {
      const res1 = createMockResponse();
      await handleStreamableRequest(
        createMockRequest({
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            "content-type": "text/plain; charset=utf-8",
          },
          body: "{}",
        }),
        res1,
        { port: 3000 },
        new Map(),
      );
      expect(res1._statusCode).toBe(415);

      const res2 = createMockResponse();
      await handleStatelessRequest(
        createMockRequest({
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "a=1",
        }),
        res2,
        { port: 3000 },
      );
      expect(res2._statusCode).toBe(415);
    });

    it("pauses req and sends Connection: close before lingering 100ms to destroy socket-backed req on 413 payload_too_large", async () => {
      vi.useFakeTimers();
      try {
        const order: string[] = [];
        let endCb: (() => void) | undefined;
        const emitter = new EventEmitter();
        const req = Object.assign(emitter, {
          method: "POST",
          url: "/mcp",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          socket: { remoteAddress: "127.0.0.1" },
          destroyed: false,
          pause: vi.fn(() => order.push("req.pause")),
          destroy: vi.fn(() => order.push("req.destroy")),
        }) as unknown as IncomingMessage;
        const resHeaders: Record<string, string> = {};
        let statusCode: number | null = null;
        const res = {
          headersSent: false,
          writableEnded: false,
          writeHead: vi.fn((code: number, hdrs?: Record<string, string>) => {
            statusCode = code;
            order.push("res.writeHead");
            if (hdrs) {
              for (const [k, v] of Object.entries(hdrs)) {
                resHeaders[k.toLowerCase()] = v;
              }
            }
          }),
          end: vi.fn((_body?: string, cb?: () => void) => {
            order.push("res.end");
            endCb = cb;
          }),
        } as unknown as ServerResponse;

        const promise = readBody(req, res, 10);
        emitter.emit("data", Buffer.from("0123456789abcdef", "utf8"));
        await expect(promise).rejects.toBeInstanceOf(BodyReadError);
        expect(statusCode).toBe(413);
        expect(resHeaders["connection"]).toBe("close");
        expect(order).toEqual(["req.pause", "res.writeHead", "res.end"]);
        endCb?.();
        expect(order).toEqual(["req.pause", "res.writeHead", "res.end"]);
        vi.advanceTimersByTime(99);
        expect(order).toEqual(["req.pause", "res.writeHead", "res.end"]);
        vi.advanceTimersByTime(1);
        expect(order).toEqual(["req.pause", "res.writeHead", "res.end", "req.destroy"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("cancels lingering 413 teardown timer if socket closes early", () => {
      vi.useFakeTimers();
      try {
        const emitter = new EventEmitter();
        const destroy = vi.fn();
        const req = Object.assign(emitter, {
          socket: { remoteAddress: "127.0.0.1" },
          destroyed: false,
          destroy,
        }) as unknown as IncomingMessage;
        teardownRejectedRequest(req);
        emitter.emit("close");
        vi.advanceTimersByTime(200);
        expect(destroy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("rejects deeply nested JSON bodies before JSON.parse with invalid_request", async () => {
      const deepReq = createMockRequest({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "[".repeat(40_000) + "]".repeat(40_000),
      });
      await expect(
        readBody(deepReq, createMockResponse(), 1_000_000),
      ).rejects.toMatchObject({
        name: "BodyReadError",
        kind: "invalid_request",
        message: expect.stringMatching(/JSON nesting depth/i),
      });

      const overLimitReq = createMockRequest({
        method: "POST",
        headers: { "content-type": "application/json" },
        body:
          "[".repeat(MAX_JSON_NESTING_DEPTH + 1) +
          "]".repeat(MAX_JSON_NESTING_DEPTH + 1),
      });
      await expect(
        readBody(overLimitReq, createMockResponse(), 1_000_000),
      ).rejects.toMatchObject({
        name: "BodyReadError",
        kind: "invalid_request",
        message: expect.stringMatching(/JSON nesting depth/i),
      });
    });

    it("accepts a JSON body at exact MAX_JSON_NESTING_DEPTH", async () => {
      const exactDepthReq = createMockRequest({
        method: "POST",
        headers: { "content-type": "application/json" },
        body:
          "[".repeat(MAX_JSON_NESTING_DEPTH) +
          "1" +
          "]".repeat(MAX_JSON_NESTING_DEPTH),
      });
      const parsed = await readBody(
        exactDepthReq,
        createMockResponse(),
        1_000_000,
      );
      expect(Array.isArray(parsed)).toBe(true);
    });

    it("accepts application/json; charset=utf-8 and application/problem+json", () => {
      const resA = createMockResponse();
      expect(
        validatePostContentType(
          createMockRequest({
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
          resA,
        ),
      ).toBe(true);

      const resB = createMockResponse();
      expect(
        validatePostContentType(
          createMockRequest({
            method: "POST",
            headers: { "content-type": "application/problem+json" },
          }),
          resB,
        ),
      ).toBe(true);
    });

    it("rejects missing or empty Content-Type with 415", () => {
      const resMissing = createMockResponse();
      expect(
        validatePostContentType(
          createMockRequest({ method: "POST", headers: {} }),
          resMissing,
        ),
      ).toBe(false);
      expect(resMissing._statusCode).toBe(415);

      const resEmpty = createMockResponse();
      expect(
        validatePostContentType(
          createMockRequest({ method: "POST", headers: { "content-type": "   " } }),
          resEmpty,
        ),
      ).toBe(false);
      expect(resEmpty._statusCode).toBe(415);
    });
  });

  describe("Unified batch limit & BodyReadError JSON-RPC code", () => {
    it("unifies MAX_RPC_BATCH_SIZE and MAX_JSONRPC_BATCH_SIZE at 16", () => {
      expect(MAX_JSONRPC_BATCH_SIZE).toBe(16);
      expect(MAX_RPC_BATCH_SIZE).toBe(MAX_JSONRPC_BATCH_SIZE);
    });

    it("returns -32600 (not -32700) when batch exceeds 16 in stateless and streamable handlers", async () => {
      const oversizedBatch = JSON.stringify(
        Array.from({ length: 17 }, (_, i) => ({
          jsonrpc: "2.0",
          id: i + 1,
          method: "ping",
        })),
      );

      const resStateless = createMockResponse();
      await handleStatelessRequest(
        createMockRequest({
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            "content-type": "application/json",
          },
          body: oversizedBatch,
        }),
        resStateless,
        { port: 3000 },
      );
      expect(resStateless._statusCode).toBe(400);
      expect(JSON.parse(resStateless._body).error.code).toBe(-32600);

      const resStreamable = createMockResponse();
      await handleStreamableRequest(
        createMockRequest({
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            "content-type": "application/json",
          },
          body: oversizedBatch,
        }),
        resStreamable,
        { port: 3000 },
        new Map(),
      );
      expect(resStreamable._statusCode).toBe(400);
      expect(JSON.parse(resStreamable._body).error.code).toBe(-32600);
      expect(new BodyReadError("invalid_request", "x").kind).toBe(
        "invalid_request",
      );
    });
  });

  describe("assertHttpBindIsSafe & CORS URL hostname matching", () => {
    it("rejects whitespace-only authToken and unauthenticated wildcard CORS even on loopback", () => {
      expect(() =>
        assertHttpBindIsSafe({ host: "127.0.0.1", authToken: "   \t " }),
      ).toThrow(/whitespace-only authToken/);

      expect(() =>
        assertHttpBindIsSafe({ host: "127.0.0.1", corsOrigins: ["*"] }),
      ).toThrow(/wildcard CORS origin/);

      // Allowed when bearer token is set
      expect(() =>
        assertHttpBindIsSafe({
          host: "127.0.0.1",
          corsOrigins: ["*"],
          authToken: "secret-token",
        }),
      ).not.toThrow();
    });

    it("validates wildcard CORS subdomains strictly against parsed HTTP(S) hostname", () => {
      const cfg = { port: 3000, corsOrigins: ["*.example.com"] };

      const allowSub = createMockResponse();
      setCorsHeaders(
        createMockRequest({ headers: { origin: "https://sub.example.com" } }),
        allowSub,
        cfg,
      );
      expect(allowSub._headers["access-control-allow-origin"]).toBe(
        "https://sub.example.com",
      );

      const allowPort = createMockResponse();
      setCorsHeaders(
        createMockRequest({
          headers: { origin: "https://a.b.example.com:8443" },
        }),
        allowPort,
        cfg,
      );
      expect(allowPort._headers["access-control-allow-origin"]).toBe(
        "https://a.b.example.com:8443",
      );

      for (const badOrigin of [
        "https://evil.com?.example.com",
        "https://notexample.com",
        "javascript://.example.com",
        "https://example.com",
      ]) {
        const res = createMockResponse();
        setCorsHeaders(
          createMockRequest({ headers: { origin: badOrigin } }),
          res,
          cfg,
        );
        expect(res._headers["access-control-allow-origin"]).toBeUndefined();
      }

      for (const badPattern of ["*.com", "*..com", "*.example.com."]) {
        const res = createMockResponse();
        setCorsHeaders(
          createMockRequest({ headers: { origin: "https://app.example.com" } }),
          res,
          { port: 3000, corsOrigins: [badPattern] },
        );
        expect(res._headers["access-control-allow-origin"]).toBeUndefined();
      }
    });
  });

  describe("URL guard, HEAD /health, and stop() idle-connection cleanup", () => {
    it("returns 400 JSON on malformed req.url", () => {
      const res = createMockResponse();
      const parsed = parseRequestUrl(
        createMockRequest({ url: "/mcp", headers: { host: "bad host:abc" } }),
        res,
      );
      expect(parsed).toBeNull();
      expect(res._statusCode).toBe(400);
      expect(res._headers["content-type"]).toBe("application/json");
    });

    it("writes empty body for HEAD /health", () => {
      const res = createMockResponse();
      handleHealthCheck(res, false, true);
      expect(res._statusCode).toBe(200);
      expect(res._headers["content-type"]).toBe("application/json");
      expect(res._body).toBe("");
    });

    it("writes Content-Length and empty body for HEAD /", () => {
      const res = createMockResponse();
      handleRootInfo(res, true, true);
      expect(res._statusCode).toBe(200);
      expect(res._headers["content-type"]).toBe("application/json");
      expect(Number(res._headers["content-length"])).toBeGreaterThan(0);
      expect(res._body).toBe("");
    });

    it("catches synchronous throws in startStdioMetricsServer without crashing", async () => {
      const { metrics } = await import("../../observability/index.js");
      const spy = vi.spyOn(metrics, "toPrometheus").mockImplementationOnce(() => {
        throw new Error("boom metrics");
      });
      const server = startStdioMetricsServer({ port: 0, host: "127.0.0.1" });
      try {
        await new Promise<void>((resolve) => {
          if (server.listening) resolve();
          else server.once("listening", () => resolve());
        });
        const addr = server.address();
        const port = typeof addr === "object" && addr !== null ? addr.port : 0;
        const resp = await fetch(`http://127.0.0.1:${String(port)}/metrics`);
        expect(resp.status).toBe(500);
        const body = (await resp.json()) as { error?: string };
        expect(body.error).toBe("Internal server error");
      } finally {
        spy.mockRestore();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("ends or destroys the response when handleStdioMetricsRequest fails after headersSent", async () => {
      const server = startStdioMetricsServer({ port: 0, host: "127.0.0.1" });
      try {
        let endCalls = 0;
        const destroy = vi.fn();
        const res = {
          headersSent: false,
          writableEnded: false,
          destroyed: false,
          setHeader: vi.fn(),
          removeHeader: vi.fn(),
          on: vi.fn(),
          once: vi.fn(),
          destroy,
          writeHead: vi.fn(() => {
            res.headersSent = true;
          }),
          end: vi.fn(() => {
            endCalls += 1;
            if (endCalls === 1) {
              throw new Error("mid-stream write failure");
            }
            res.writableEnded = true;
          }),
        } as unknown as ServerResponse;

        server.emit(
          "request",
          createMockRequest({
            method: "GET",
            url: "/health",
            headers: { host: "127.0.0.1" },
          }),
          res,
        );
        expect(res.headersSent).toBe(true);
        expect(res.writableEnded).toBe(true);
        expect(endCalls).toBe(2);
        expect(destroy).not.toHaveBeenCalled();

        // When the fallback res.end() also throws, destroy() must be invoked without throwing out
        const destroyOnDoubleThrow = vi.fn();
        const resThrow = {
          headersSent: false,
          writableEnded: false,
          destroyed: false,
          setHeader: vi.fn(),
          removeHeader: vi.fn(),
          on: vi.fn(),
          once: vi.fn(),
          destroy: destroyOnDoubleThrow,
          writeHead: vi.fn(() => {
            resThrow.headersSent = true;
          }),
          end: vi.fn(() => {
            throw new Error("persistent write failure");
          }),
        } as unknown as ServerResponse;
        expect(() =>
          server.emit(
            "request",
            createMockRequest({
              method: "GET",
              url: "/health",
              headers: { host: "127.0.0.1" },
            }),
            resThrow,
          ),
        ).not.toThrow();
        expect(destroyOnDoubleThrow).toHaveBeenCalledTimes(1);

        // When already destroyed, neither fallback end() nor destroy() should be called
        const endDestroyed = vi.fn(() => {
          throw new Error("destroyed mid-write");
        });
        const destroyAlready = vi.fn();
        const resDestroyed = {
          headersSent: true,
          writableEnded: false,
          destroyed: true,
          setHeader: vi.fn(),
          removeHeader: vi.fn(),
          on: vi.fn(),
          once: vi.fn(),
          destroy: destroyAlready,
          writeHead: vi.fn(),
          end: endDestroyed,
        } as unknown as ServerResponse;
        server.emit(
          "request",
          createMockRequest({
            method: "GET",
            url: "/health",
            headers: { host: "127.0.0.1" },
          }),
          resDestroyed,
        );
        expect(endDestroyed).toHaveBeenCalledTimes(1);
        expect(destroyAlready).not.toHaveBeenCalled();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("calls closeIdleConnections during HttpTransport.stop()", async () => {
      const transport = new HttpTransport({ port: 0, host: "127.0.0.1" });
      await transport.start();
      const internalServer = (
        transport as unknown as {
          server: { closeIdleConnections?: () => void };
        }
      ).server;
      const spy = vi.spyOn(internalServer, "closeIdleConnections");
      await transport.stop();
      expect(spy).toHaveBeenCalled();
    });
  });

  describe("PostgresMcpServer idempotent stop() and precomputed filter/instructions", () => {
    it("is idempotent across repeated stop() calls and honors precomputedFilter", async () => {
      const setToolFilterPolicy = vi.fn();
      const fakeAdapter = {
        setToolFilterPolicy,
        setAllowedIoRoots: vi.fn(),
        setSchemaChangeListener: vi.fn(),
        getConnectedDatabaseName: vi.fn(() => "postgres"),
        getResourceDefinitions: vi.fn(() => []),
        getPromptDefinitions: vi.fn(() => []),
      } as unknown as DatabaseAdapter;

      const precomputedFilter = parseToolFilter("starter");
      const server = new PostgresMcpServer({
        name: "postgres-mcp",
        version: "4.0.0",
        adapter: fakeAdapter,
        stateless: true,
        bindGlobalLogger: false,
        precomputedFilter,
        precomputedInstructions: "slim-instructions",
      });

      expect(setToolFilterPolicy).not.toHaveBeenCalled();

      const closeSpy = vi.spyOn(server.getMcpServer(), "close");
      await server.stop();
      await server.stop();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("startStdioMetricsServer fail-closed bind", () => {
    it("refuses non-loopback unauthenticated bind and whitespace authToken", () => {
      expect(() =>
        startStdioMetricsServer({ host: "0.0.0.0", port: 9464 }),
      ).toThrow(/Refusing to bind unauthenticated HTTP server/);

      expect(() =>
        startStdioMetricsServer({
          host: "127.0.0.1",
          port: 9464,
          authToken: "   ",
        }),
      ).toThrow(/whitespace-only authToken/);
    });
  });

  describe("HttpTransport.stop shutdown ordering", () => {
    it("initiates server.close() before awaiting sessionManager.closeAll()", async () => {
      const transport = new HttpTransport({
        port: 0,
        host: "127.0.0.1",
        stateless: false,
      });
      const events: string[] = [];
      const fakeServer = {
        close: vi.fn((cb?: () => void) => {
          events.push("server.close");
          cb?.();
        }),
        closeIdleConnections: vi.fn(() => {
          events.push("server.closeIdleConnections");
        }),
      };
      const fakeSessionManager = {
        closeAll: vi.fn(async () => {
          events.push("sessionManager.closeAll");
          await Promise.resolve();
        }),
      };
      (transport as unknown as { server: unknown }).server = fakeServer;
      (transport as unknown as { sessionManager: unknown }).sessionManager =
        fakeSessionManager;

      await transport.stop();

      expect(events).toEqual([
        "server.close",
        "sessionManager.closeAll",
        "server.closeIdleConnections",
      ]);
    });
  });

  describe("enforceHttpRpcScopeGuard table subscription passthrough", () => {
    it("allows granular schema/table tokens on resources/subscribe and resources/unsubscribe for postgres://table/* URIs", () => {
      for (const method of ["resources/subscribe", "resources/unsubscribe"]) {
        for (const scopes of [
          ["read", "schema:public"],
          ["read", "table:public:users"],
        ]) {
          const res = createMockResponse();
          const allowed = runWithAuthContext(
            { authenticated: true, scopes },
            () =>
              enforceHttpRpcScopeGuard(
                {
                  jsonrpc: "2.0",
                  id: 1,
                  method,
                  params: { uri: "postgres://table/public.users" },
                },
                res,
                "postgres",
              ),
          );
          expect(allowed).toBe(true);
          expect(res._statusCode).toBeNull();
        }
      }
    });

    it("rejects postgres://table/* subscriptions with 403 when SCOPES.READ is absent", () => {
      for (const method of ["resources/subscribe", "resources/unsubscribe"]) {
        const res = createMockResponse();
        const allowed = runWithAuthContext(
          { authenticated: true, scopes: ["schema:public"] },
          () =>
            enforceHttpRpcScopeGuard(
              {
                jsonrpc: "2.0",
                id: 1,
                method,
                params: { uri: "postgres://table/public.users" },
              },
              res,
              "postgres",
            ),
        );
        expect(allowed).toBe(false);
        expect(res._statusCode).toBe(403);
      }
    });

    it("still rejects non-table resources/subscribe with 403 for granular schema tokens", () => {
      const res = createMockResponse();
      const allowed = runWithAuthContext(
        { authenticated: true, scopes: ["read", "schema:public"] },
        () =>
          enforceHttpRpcScopeGuard(
            {
              jsonrpc: "2.0",
              id: 1,
              method: "resources/subscribe",
              params: { uri: "postgres://schema" },
            },
            res,
            "postgres",
          ),
      );
      expect(allowed).toBe(false);
      expect(res._statusCode).toBe(403);
    });
  });

  describe("Streamable HTTP session principal isolation", () => {
    it("treats pipe-delimited claim boundaries as distinct principals", async () => {
      const { createServer } = await import("node:http");
      const transports = new Map<string, NodeStreamableHTTPServerTransport>();
      let currentAuth = {
        authenticated: true,
        scopes: ["read", "write", "admin"],
        claims: { iss: "a|sub:b", sub: "c" },
      };

      const handlerErrors: unknown[] = [];
      const server = createServer((req, res) => {
        void runWithAuthContext(currentAuth, () =>
          handleStreamableRequest(
            req,
            res,
            { port: 0, host: "127.0.0.1" },
            transports,
            (transport) => {
              transport.start = vi.fn().mockResolvedValue(undefined);
              transport.send = vi.fn().mockResolvedValue(undefined);
              transport.close = vi.fn().mockResolvedValue(undefined);
            },
          ),
        ).catch((err: unknown) => {
          handlerErrors.push(err);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      try {
        const addr = server.address();
        const port = typeof addr === "object" && addr !== null ? addr.port : 0;
        const url = `http://127.0.0.1:${String(port)}/mcp`;

        const initResp = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0.0" },
            },
          }),
        });
        await initResp.body?.cancel();
        const sessionId = initResp.headers.get("mcp-session-id");
        expect(sessionId).toBeTruthy();
        expect(transports.size).toBe(1);

        // Distinct principal whose raw iss/sub would collide under `iss:${iss}|sub:${sub}`
        currentAuth = {
          authenticated: true,
          scopes: ["read", "write", "admin"],
          claims: { iss: "a", sub: "b|sub:c" },
        };
        const crossResp = await fetch(url, {
          method: "DELETE",
          headers: { "mcp-session-id": sessionId ?? "" },
        });
        await crossResp.body?.cancel();
        expect(crossResp.status).toBe(403);
        expect(transports.size).toBe(1);

        // Original owner can terminate its own session
        currentAuth = {
          authenticated: true,
          scopes: ["read", "write", "admin"],
          claims: { iss: "a|sub:b", sub: "c" },
        };
        const ownerResp = await fetch(url, {
          method: "DELETE",
          headers: { "mcp-session-id": sessionId ?? "" },
        });
        await ownerResp.body?.cancel();
        expect(ownerResp.status).toBe(200);
        expect(transports.size).toBe(0);
        expect(handlerErrors).toEqual([]);
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
