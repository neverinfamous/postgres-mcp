/**
 * Minimal loopback HTTP REST stub for Patroni E2E tests.
 *
 * [BOUNDARY]: Binds strictly to `127.0.0.1:0`, checks Bearer authorization when configured,
 * serves `/replica` with HTTP 503 to verify non-throwing unhealthy handling, and includes
 * synthetic DCS secrets on `/config` to assert recursive redaction end-to-end.
 */

import * as http from "node:http";

export interface PatroniHttpStub {
  readonly url: string;
  readonly port: number;
  readonly requests: Array<{ method: string; path: string }>;
  close(): Promise<void>;
}

const GET_ROUTES = new Map<string, { status: number; body: unknown }>([
  [
    "/patroni",
    {
      status: 200,
      body: {
        state: "running",
        role: "primary",
        server_version: 180000,
        cluster_unlocked: false,
        timeline: 1,
      },
    },
  ],
  [
    "/cluster",
    {
      status: 200,
      body: {
        members: [
          { name: "node1", role: "leader", state: "running", host: "127.0.0.1", port: 5432 },
          { name: "node2", role: "replica", state: "running", host: "127.0.0.1", port: 5433, lag: 0 },
        ],
      },
    },
  ],
  ["/health", { status: 200, body: { state: "running", role: "primary" } }],
  ["/primary", { status: 200, body: { state: "running", role: "primary" } }],
  ["/replica", { status: 503, body: { state: "running", role: "primary" } }],
  ["/liveness", { status: 200, body: { status: "alive" } }],
  ["/readiness", { status: 200, body: { status: "ready" } }],
  [
    "/config",
    {
      status: 200,
      body: {
        ttl: 30,
        loop_wait: 10,
        postgresql: {
          authentication: {
            superuser: { username: "postgres", password: "stub-super-secret" },
            replication: { username: "repl", password: "stub-repl-secret" },
          },
          parameters: { max_connections: 100 },
        },
        token: "stub-dcs-token",
      },
    },
  ],
  [
    "/history",
    {
      status: 200,
      body: [[1, 16777216, "no recovery target specified", "2026-01-01T00:00:00Z"]],
    },
  ],
]);

const POST_ROUTES = new Map<string, { status: number; body: unknown }>([
  ["/pause", { status: 200, body: { pause: true } }],
  ["/resume", { status: 200, body: { pause: false } }],
  ["/switchover", { status: 200, body: { status: "Successfully switched over to \"node2\"" } }],
  ["/failover", { status: 200, body: { status: "Successfully failed over to \"node2\"" } }],
  ["/reinitialize", { status: 200, body: { status: "Reinitialize started" } }],
]);

function writeJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function handlePatroniRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authToken: string | undefined,
  requests: Array<{ method: string; path: string }>,
): void {
  const method = req.method ?? "GET";
  const path = (req.url ?? "/").split("?")[0] ?? "/";
  requests.push({ method, path });

  if (authToken !== undefined) {
    const authHeader = req.headers.authorization;
    if (authHeader !== `Bearer ${authToken}`) {
      writeJson(res, 401, { error: "Unauthorized" });
      return;
    }
  }

  if (method === "GET") {
    const match = GET_ROUTES.get(path);
    if (match) {
      writeJson(res, match.status, match.body);
      return;
    }
  }
  if (method === "PATCH" && path === "/config") {
    writeJson(res, 200, { pause: req.url?.includes("pause") ?? false });
    return;
  }
  if (method === "POST") {
    const match = POST_ROUTES.get(path);
    if (match) {
      writeJson(res, match.status, match.body);
      return;
    }
  }

  writeJson(res, 404, { error: `Unknown Patroni stub route: ${method} ${path}` });
}

export async function startPatroniHttpStub(
  authToken?: string,
): Promise<PatroniHttpStub> {
  const requests: Array<{ method: string; path: string }> = [];
  const server = http.createServer((req, res) => {
    handlePatroniRequest(req, res, authToken, requests);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Patroni HTTP stub failed to bind TCP port");
  }

  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    port: addr.port,
    requests,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
