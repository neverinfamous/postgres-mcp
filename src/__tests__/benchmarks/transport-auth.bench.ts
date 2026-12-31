/**
 * postgres-mcp - HTTP Transport & Auth Middleware Performance Benchmarks
 *
 * Measures request pipeline overhead, rate limiting, CORS/security headers,
 * and OAuth middleware functions.
 *
 * Run: pnpm run bench
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, test, vi } from "vitest";
import {
  extractBearerToken,
  requireScope,
  requireAnyScope,
  requireToolScope,
  formatOAuthError,
} from "../../auth/middleware.js";
import {
  TokenMissingError,
  InvalidTokenError,
  InsufficientScopeError,
} from "../../auth/errors.js";
import { hasScope, hasAnyScope } from "../../auth/scopes.js";
import { getRequiredScope } from "../../auth/scope-map.js";
import { isLoopbackIp, isPrivateOrReservedIp } from "../../auth/ip-cidr.js";
import {
  checkRateLimit,
  getClientIp,
  validateHostHeader,
  verifyBearerTokenConstantTime,
  type RateLimitEntry,
} from "../../transports/http/security.js";
import { enforceHttpRpcScopeGuard } from "../../transports/http/rpc-scope-guard.js";
import { runWithAuthContext } from "../../auth/auth-context.js";
import type { AuthenticatedContext } from "../../auth/middleware.js";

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

const validContext: AuthenticatedContext = {
  authenticated: true,
  claims: {
    sub: "user-123",
    iss: "http://localhost:8080/realms/postgres-mcp",
    aud: "postgres-mcp-client",
    scopes: ["read", "write", "admin", "db:mydb", "table:public:users"],
    exp: Date.now() / 1000 + 3600,
    iat: Date.now() / 1000,
  },
  scopes: ["read", "write", "admin", "db:mydb", "table:public:users"],
};

// ---------------------------------------------------------------------------
// 1. Token Extraction
// ---------------------------------------------------------------------------
describe("Token Extraction", () => {
  const validHeader =
    "Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwiYXVkIjoicG9zdGdyZXMtbWNwLWNsaWVudCIsImlzcyI6Imh0dHA6Ly9sb2NhbGhvc3Q6ODA4MC9yZWFsbXMvcG9zdGdyZXMtbWNwIiwic2NvcGUiOiJyZWFkIHdyaXRlIGFkbWluIn0.signature";

  test("extractBearerToken(valid)", async ({ bench }) => {
    await bench(
      "extractBearerToken(valid)",
      () => {
        extractBearerToken(validHeader);
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("extractBearerToken(undefined)", async ({ bench }) => {
    await bench(
      "extractBearerToken(undefined)",
      () => {
        extractBearerToken(undefined);
      },
    ).run({ iterations: 50000, warmupIterations: 500 });
  });

  test("extractBearerToken(Basic — malformed)", async ({ bench }) => {
    await bench(
      "extractBearerToken(Basic — malformed)",
      () => {
        extractBearerToken("Basic dXNlcjpwYXNz");
      },
    ).run({ iterations: 50000, warmupIterations: 500 });
  });
});

// ---------------------------------------------------------------------------
// 2. Scope Checking
// ---------------------------------------------------------------------------
describe("Scope Checking", () => {
  test('hasScope("read")', async ({ bench }) => {
    await bench(
      'hasScope("read")',
      () => {
        hasScope(validContext.scopes, "read");
      },
    ).run({ iterations: 50000, warmupIterations: 500 });
  });

  test('hasAnyScope(["admin","full"])', async ({ bench }) => {
    await bench(
      'hasAnyScope(["admin","full"])',
      () => {
        hasAnyScope(validContext.scopes, ["admin", "full"]);
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test('requireScope("read") success path', async ({ bench }) => {
    await bench(
      'requireScope("read") success path',
      () => {
        requireScope(validContext, "read");
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test('requireToolScope(["read"])', async ({ bench }) => {
    await bench(
      'requireToolScope(["read"])',
      () => {
        requireToolScope(validContext, ["read"]);
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  test("requireAnyScope(pattern-based scopes)", async ({ bench }) => {
    await bench(
      "requireAnyScope(pattern-based scopes)",
      () => {
        requireAnyScope(validContext, [
          "db:mydb",
          "table:public:users",
          "admin",
        ]);
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });
});

// ---------------------------------------------------------------------------
// 3. Error Formatting
// ---------------------------------------------------------------------------
describe("Error Formatting", () => {
  const errors = [
    new TokenMissingError(),
    new InvalidTokenError("Token expired"),
    new InsufficientScopeError(["admin"]),
    new Error("Generic error"),
  ];

  test("formatOAuthError() x4 error types", async ({ bench }) => {
    await bench(
      "formatOAuthError() x4 error types",
      () => {
        for (const err of errors) formatOAuthError(err);
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });
});

// ---------------------------------------------------------------------------
// 4. HTTP Security, SSRF CIDR & Pre-SDK RPC Scope Guard
// ---------------------------------------------------------------------------
describe("HTTP Security & RPC Scope Guard", () => {
  const xffReq = {
    headers: {
      host: "127.0.0.1:3000",
      "x-forwarded-for": "203.0.113.9, 198.51.100.42, 10.0.0.5",
    },
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;

  const stubRes = {
    writeHead: () => stubRes,
    end: () => stubRes,
  } as unknown as ServerResponse;

  const rateLimitMap = new Map<string, RateLimitEntry>();
  const rateLimitConfig = {
    port: 3000,
    enableRateLimit: true,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 1_000_000,
    trustProxy: true,
  };

  const singleRpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const batchRpc = Array.from({ length: 8 }, (_, i) => ({
    jsonrpc: "2.0",
    id: i + 1,
    method: "tools/list",
  }));

  test("getClientIp(XFF right-to-left, trustProxy)", async ({ bench }) => {
    await bench("getClientIp(XFF right-to-left, trustProxy)", () => {
      getClientIp(xffReq, true);
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("checkRateLimit(trusted proxy hit)", async ({ bench }) => {
    await bench("checkRateLimit(trusted proxy hit)", () => {
      checkRateLimit(xffReq, rateLimitConfig, rateLimitMap);
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("verifyBearerTokenConstantTime(match)", async ({ bench }) => {
    await bench("verifyBearerTokenConstantTime(match)", () => {
      verifyBearerTokenConstantTime(
        "bench-token-fixture-value",
        "bench-token-fixture-value",
      );
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("validateHostHeader(127.0.0.1:3000)", async ({ bench }) => {
    await bench("validateHostHeader(127.0.0.1:3000)", () => {
      validateHostHeader(xffReq, stubRes);
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("isPrivateOrReservedIp + isLoopbackIp", async ({ bench }) => {
    await bench("isPrivateOrReservedIp + isLoopbackIp", () => {
      isPrivateOrReservedIp("10.20.30.40");
      isPrivateOrReservedIp("203.0.113.9");
      isLoopbackIp("::1");
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("getRequiredScope(read + destructive tool)", async ({ bench }) => {
    await bench("getRequiredScope(read + destructive tool)", () => {
      getRequiredScope("pg_read_query");
      getRequiredScope("pg_drop_table");
    }).run({ iterations: 10000, warmupIterations: 100 });
  });

  const benchAuthCtx: AuthenticatedContext = {
    authenticated: true,
    scopes: ["read", "write", "admin"],
    claims: { sub: "bench-user", scopes: ["read", "write", "admin"], exp: 0, iat: 0 },
  };

  test("enforceHttpRpcScopeGuard(single + 8-item batch)", async ({ bench }) => {
    await runWithAuthContext(benchAuthCtx, async () => {
      await bench("enforceHttpRpcScopeGuard(single + 8-item batch)", () => {
        if (!enforceHttpRpcScopeGuard(singleRpc, stubRes)) {
          throw new Error("Expected singleRpc guard to pass");
        }
        if (!enforceHttpRpcScopeGuard(batchRpc, stubRes)) {
          throw new Error("Expected batchRpc guard to pass");
        }
      }).run({ iterations: 5000, warmupIterations: 50 });
    });
  });
});
