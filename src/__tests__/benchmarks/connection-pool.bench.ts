/**
 * postgres-mcp - Connection Pool Performance Benchmarks
 *
 * Measures overhead of pool operations using mocked pg internals
 * to isolate framework cost from database latency.
 *
 * Run: pnpm run bench
 */

import { describe, test, beforeEach, afterEach, vi } from "vitest";

// ---------------------------------------------------------------------------
// Mock pg.Pool
// ---------------------------------------------------------------------------

vi.mock("pg", () => {
  const noop = (): void => undefined;
  const resolvedVersion = { rows: [{ version: "PostgreSQL 18.1" }] };
  const resolvedPoolQuery = {
    rows: [{ version: "PostgreSQL 18.1", current_database: "testdb" }],
    rowCount: 1,
    command: "SELECT",
    fields: [],
  };
  const mockClientQuery = (): Promise<typeof resolvedVersion> =>
    Promise.resolve(resolvedVersion);
  const mockPoolConnect = (): Promise<{
    query: typeof mockClientQuery;
    release: typeof noop;
  }> =>
    Promise.resolve({
      query: mockClientQuery,
      release: noop,
    });
  const mockPoolQuery = (): Promise<typeof resolvedPoolQuery> =>
    Promise.resolve(resolvedPoolQuery);
  const mockPoolEnd = (): Promise<void> => Promise.resolve(undefined);

  const MockPool = function (): Record<string, unknown> {
    return {
      connect: mockPoolConnect,
      query: mockPoolQuery,
      end: mockPoolEnd,
      on: noop,
      get totalCount() {
        return 5;
      },
      get idleCount() {
        return 3;
      },
      get waitingCount() {
        return 0;
      },
    };
  };
  return { default: { Pool: MockPool } };
});

// Suppress logger stderr output during benchmarks
vi.mock("../../utils/logger.js", () => {
  const noop = (): void => undefined;
  return {
    logger: {
      debug: noop,
      info: noop,
      warn: noop,
      warning: noop,
      error: noop,
      notice: noop,
      critical: noop,
      alert: noop,
      emergency: noop,
      setLevel: noop,
      setMcpServer: noop,
    },
  };
});

// Import after mocking
import { ConnectionPool } from "../../pool/connection-pool.js";

describe("Connection Pool Benchmarks", () => {
  let pool: ConnectionPool;

  beforeEach(async () => {
    pool = new ConnectionPool({
      host: "localhost",
      port: 5432,
      user: "test",
      password: "test",
      database: "testdb",
    });
    await pool.initialize();
  });

  afterEach(async () => {
    if (pool.isInitialized()) {
      await pool.shutdown();
    }
  });

  // -------------------------------------------------------------------------
  // 1. getStats() — called on every query, must be sub-microsecond
  // -------------------------------------------------------------------------
  test("getStats() overhead", async ({ bench }) => {
    await bench(
      "getStats() overhead",
      () => {
        pool.getStats();
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });

  // -------------------------------------------------------------------------
  // 2. query() wrapper overhead — isolate pool.query from real pg
  // -------------------------------------------------------------------------
  test("query() framework overhead", async ({ bench }) => {
    await bench(
      "query() framework overhead",
      async () => {
        await pool.query("SELECT 1");
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  // -------------------------------------------------------------------------
  // 3. getConnection() + releaseConnection() round trip
  // -------------------------------------------------------------------------
  test("getConnection/releaseConnection round trip", async ({ bench }) => {
    await bench(
      "getConnection/releaseConnection round trip",
      async () => {
        const client = await pool.getConnection();
        pool.releaseConnection(client);
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  // -------------------------------------------------------------------------
  // 4. checkHealth() overhead (includes a mocked SELECT query)
  // -------------------------------------------------------------------------
  test("checkHealth() overhead", async ({ bench }) => {
    await bench(
      "checkHealth() overhead",
      async () => {
        await pool.checkHealth();
      },
    ).run({ iterations: 2000, warmupIterations: 30 });
  });

  // -------------------------------------------------------------------------
  // 5. isInitialized() / isClosing() — micro-operations used in guards
  // -------------------------------------------------------------------------
  test("isInitialized + isClosing guards", async ({ bench }) => {
    await bench(
      "isInitialized + isClosing guards",
      () => {
        pool.isInitialized();
        pool.isClosing();
      },
    ).run({ iterations: 10000, warmupIterations: 100 });
  });
});
