/**
 * Shared E2E test helpers for payload contract tests.
 *
 * Provides utilities for creating MCP SDK clients via Streamable HTTP transport,
 * parsing tool responses, asserting error shapes, and managing
 * dedicated server processes for isolated test scenarios.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { TestInfo } from "@playwright/test";
import { expect } from "@playwright/test";

function getDefaultPostgresUrl(): string {
  return (
    process.env.MCP_TEST_DB ||
    "postgres://postgres:postgres@127.0.0.1:5432/postgres"
  );
}

/**
 * Resolve the baseURL from Playwright test info.
 * Falls back to `process.env.MCP_TEST_URL` or `http://127.0.0.1:3000` if not set.
 */
export function getBaseURL(testInfo: TestInfo): string {
  return (
    (testInfo.project.use as { baseURL?: string }).baseURL ??
    (process.env.MCP_TEST_URL || "http://127.0.0.1:3000")
  );
}

/**
 * Create a connected MCP client via Streamable HTTP transport.
 * Caller is responsible for calling `client.close()` in a finally block.
 *
 * @param baseURL - Server base URL. Defaults to `process.env.MCP_TEST_URL` or `http://127.0.0.1:3000`.
 */
export async function createClient(baseURL?: string): Promise<Client> {
  const url = new URL(
    "/mcp",
    baseURL ?? process.env.MCP_TEST_URL ?? "http://127.0.0.1:3000",
  );
  const maxRetries = 3;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const transport = new StreamableHTTPClientTransport(url);
      const client = new Client(
        { name: "payload-test-client", version: "1.0.0" },
        { capabilities: {} },
      );
      await client.connect(transport);
      return client;
    } catch (err: unknown) {
      if (attempt === maxRetries - 1) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Failed to connect to ${url} after ${maxRetries} attempts: ${msg}`,
          { cause: err },
        );
      }
      await delay(500);
    }
  }

  throw new Error("Unreachable");
}

/**
 * Call a tool and parse the JSON response payload.
 * Asserts that the response has text content and returns the parsed object.
 */
export async function callToolAndParse(
  client: Client,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await client.callTool({ name: toolName, arguments: args });

  expect(Array.isArray(response.content)).toBe(true);
  const content = response.content as Array<{ type: string; text?: string }>;
  expect(content.length).toBeGreaterThan(0);

  const first = content[0];
  expect(first?.type).toBe("text");
  if (!first || typeof first.text !== "string") {
    throw new Error("Expected first tool response item to have string text");
  }

  try {
    const parsed: unknown = JSON.parse(first.text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Expected JSON object response from tool");
    }
    return parsed as Record<string, unknown>;
  } catch (err: unknown) {
    throw new Error(
      `Failed to parse tool response as JSON. Response text was:\n${first.text}\n\nOriginal error: ${(err as Error).message}`,
    );
  }
}

/**
 * Call a tool and return the raw MCP response (without parsing).
 * Useful for inspecting isError, checking raw text, or handling non-JSON.
 */
export async function callToolRaw(
  client: Client,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}> {
  const response = await client.callTool({ name: toolName, arguments: args });
  return response as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
}

/**
 * Assert that a payload does not contain an error.
 */
export function expectSuccess(payload: Record<string, unknown>): void {
  if (payload.success === false) {
    throw new Error(`Tool returned error: ${JSON.stringify(payload.error)}`);
  }
}

/**
 * Assert that a payload IS a structured handler error.
 * Checks for `{ success: false, error: "..." }` shape.
 */
export function expectHandlerError(
  payload: Record<string, unknown>,
  expectedMessage?: string | RegExp,
): void {
  expect(
    payload.success,
    `Expected handler error, got: ${JSON.stringify(payload)}`,
  ).toBe(false);
  expect(
    typeof payload.error,
    `Missing error string in: ${JSON.stringify(payload)}`,
  ).toBe("string");

  if (expectedMessage instanceof RegExp) {
    expect(payload.error as string).toMatch(expectedMessage);
  } else if (typeof expectedMessage === "string") {
    expect((payload.error as string).toLowerCase()).toContain(
      expectedMessage.toLowerCase(),
    );
  }
}

const serverProcesses = new Map<number, ChildProcess>();

/**
 * Forcefully terminate a child process and its descendant tree.
 */
export function killProcessTreeSync(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === "win32" && proc.pid !== undefined) {
    try {
      execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {
      // Process may have already exited
    }
    return;
  }
  if (proc.pid !== undefined) {
    try {
      process.kill(-proc.pid, "SIGKILL");
      return;
    } catch {
      // Fall back to killing the direct child if not a process group leader
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // Process may have already exited
  }
}

process.once("exit", () => {
  for (const proc of serverProcesses.values()) {
    killProcessTreeSync(proc);
  }
  serverProcesses.clear();
});

/**
 * Start a postgres-mcp server on a custom port.
 *
 * Spawns `node dist/cli.js` with HTTP transport and waits
 * for the /health endpoint to respond.
 *
 * @param port - Port to run the server on.
 * @param extraArgs - Additional CLI arguments (e.g., `--oauth-enabled`).
 * @param label - Debug label for error messages.
 * @param envOverrides - Optional environment variable overrides for the spawned process.
 */
export async function startServer(
  port: number,
  extraArgs: string[] = [],
  label = "test",
  envOverrides: Record<string, string | undefined> = {},
): Promise<void> {
  if (serverProcesses.has(port)) {
    stopServer(port);
  }

  const stopIdx = extraArgs.indexOf("--");
  const flagArgs = stopIdx === -1 ? extraArgs : extraArgs.slice(0, stopIdx);
  const hasPostgres = flagArgs.some(
    (arg) => arg === "--postgres" || arg.startsWith("--postgres="),
  );
  const defaultIoRoots = [tmpdir(), process.cwd()].join(",");
  // [INVARIANT]: POSIX `detached: true` creates the process group needed by killProcessTreeSync's negative-PID SIGKILL; ALLOWED_IO_ROOTS and MCP_RATE_LIMIT_MAX satisfy HTTP transport confinement and E2E burst limits.
  const proc = spawn(
    "node",
    [
      "dist/cli.js",
      "--transport",
      "http",
      "--port",
      String(port),
      ...(!hasPostgres ? ["--postgres", getDefaultPostgresUrl()] : []),
      "--tool-filter",
      "+all",
      ...extraArgs,
    ],
    {
      cwd: process.cwd(),
      stdio: "pipe",
      windowsHide: true,
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        ALLOWED_IO_ROOTS: process.env.ALLOWED_IO_ROOTS ?? defaultIoRoots,
        MCP_RATE_LIMIT_MAX: "10000",
        ...envOverrides,
      },
    },
  );

  let spawnError: Error | undefined;
  proc.once("error", (err) => {
    spawnError = err;
  });

  proc.stderr?.on("data", (data) => {
    console.error(`[${label}:${port}] STDERR: ${String(data)}`);
  });
  proc.stdout?.on("data", (data) => {
    console.log(`[${label}:${port}] STDOUT: ${String(data)}`);
  });

  serverProcesses.set(port, proc);

  // Wait for server readiness with adaptive backoff (50ms -> 100ms -> 250ms, 60s cap)
  const deadline = Date.now() + 60_000;
  let attempt = 0;
  while (Date.now() < deadline) {
    if (spawnError !== undefined) {
      serverProcesses.delete(port);
      throw new Error(
        `[${label}] Failed to spawn server on port ${port}: ${spawnError.message}`,
        { cause: spawnError },
      );
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      serverProcesses.delete(port);
      const reason =
        proc.exitCode !== null
          ? `code ${String(proc.exitCode)}`
          : `signal ${String(proc.signalCode)}`;
      throw new Error(
        `[${label}] Server on port ${port} exited prematurely with ${reason}`,
      );
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) {
        await res.body?.cancel();
        return;
      }
      await res.body?.cancel();
    } catch {
      // Not ready yet
    }
    const waitMs = attempt < 4 ? 50 : attempt < 10 ? 100 : 250;
    attempt++;
    await delay(waitMs);
  }

  stopServer(port);
  throw new Error(`[${label}] Server on port ${port} did not start within 60000ms`);
}

/**
 * Stop a server started by `startServer()`.
 */
export function stopServer(port: number): void {
  const proc = serverProcesses.get(port);
  if (proc) {
    serverProcesses.delete(port);
    killProcessTreeSync(proc);
  }
}

/**
 * Stop multiple servers via Promise.allSettled without throwing on already-exited processes.
 */
export async function stopServers(ports: readonly number[]): Promise<void> {
  await Promise.allSettled(
    ports.map(
      (port) =>
        new Promise<void>((resolve) => {
          stopServer(port);
          resolve();
        }),
    ),
  );
}
