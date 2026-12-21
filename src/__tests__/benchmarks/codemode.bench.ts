/**
 * postgres-mcp - Code Mode Sandbox Performance Benchmarks
 *
 * Measures isolated-vm V8 isolate creation, sandbox pool lifecycle, security
 * validation, and execution overhead using vitest bench (tinybench).
 *
 * Run: pnpm run bench
 */

import { describe, test, beforeEach, afterEach, afterAll, vi } from "vitest";
import { CodeModeSandbox, SandboxPool } from "../../codemode/sandbox.js";
import { CodeModeSecurityManager } from "../../codemode/security.js";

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

// ---------------------------------------------------------------------------
// 1. Sandbox Creation
// ---------------------------------------------------------------------------
describe("Sandbox Creation", () => {
  test("CodeModeSandbox.create() cold start (deferred prewarm)", async ({ bench }) => {
    await bench(
      "CodeModeSandbox.create() cold start (deferred prewarm)",
      () => {
        const sandbox = CodeModeSandbox.create(undefined, true);
        sandbox.dispose();
      },
    ).run({ iterations: 200, warmupIterations: 5 });
  });

  test("sandbox dispose() (idempotent, deferred prewarm)", async ({ bench }) => {
    await bench(
      "sandbox dispose() (idempotent, deferred prewarm)",
      () => {
        const sandbox = CodeModeSandbox.create(undefined, true);
        sandbox.dispose();
        sandbox.dispose();
      },
    ).run({ iterations: 200, warmupIterations: 5 });
  });
});

// ---------------------------------------------------------------------------
// 2. Sandbox Pool Lifecycle
// ---------------------------------------------------------------------------
describe("SandboxPool Lifecycle", () => {
  test("pool initialization (minInstances=2)", async ({ bench }) => {
    await bench(
      "pool initialization (minInstances=2)",
      () => {
        const pool = new SandboxPool(
          { minInstances: 2, maxInstances: 10, idleTimeoutMs: 60000 },
          { timeoutMs: 30000, memoryLimitMb: 128, cpuLimitMs: 10000 },
        );
        pool.initialize();
        pool.dispose();
      },
    ).run({ iterations: 25, warmupIterations: 2 });
    // Drain async isolate prewarm teardown outside the timed callback before the next benchmark
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  let sandboxPool: SandboxPool;

  describe("pool operations", () => {
    beforeEach(() => {
      sandboxPool = new SandboxPool(
        { minInstances: 2, maxInstances: 10, idleTimeoutMs: 60000 },
        { timeoutMs: 30000, memoryLimitMb: 128, cpuLimitMs: 10000 },
      );
      sandboxPool.initialize();
    });

    afterEach(() => {
      sandboxPool?.dispose();
    });

    test("acquire/release round trip", async ({ bench }) => {
      await bench(
        "acquire/release round trip",
        () => {
          const sandbox = sandboxPool.acquire();
          sandboxPool.release(sandbox);
        },
      ).run({ iterations: 1000, warmupIterations: 10 });
    });

    test("getStats() overhead", async ({ bench }) => {
      await bench(
        "getStats() overhead",
        () => {
          const stats = sandboxPool.getStats();
          if (stats.available < 0) throw new Error("Invalid pool stats");
        },
      ).run({ iterations: 5000, warmupIterations: 20 });
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Sandbox Execution
// ---------------------------------------------------------------------------
describe("Sandbox Execution", () => {
  let sandbox: CodeModeSandbox;

  beforeEach(() => {
    sandbox = CodeModeSandbox.create();
  });

  afterEach(() => {
    sandbox?.dispose();
  });

  test('trivial code execution ("return 42")', async ({ bench }) => {
    await bench(
      'trivial code execution ("return 42")',
      async () => {
        const res = await sandbox.execute("return 42;", {});
        if (!res.success) throw new Error(res.error ?? "sandbox execution failed");
      },
    ).run({ iterations: 100, warmupIterations: 10, time: 5000 });
  });

  const apiBindings: Record<string, Record<string, () => unknown>> = {};
  const groupNames = [
    "core",
    "transactions",
    "jsonb",
    "text",
    "performance",
    "admin",
    "monitoring",
    "backup",
    "schema",
    "partitioning",
    "stats",
    "vector",
    "postgis",
    "cron",
    "partman",
    "kcache",
    "citext",
    "ltree",
    "pgcrypto",
    "codemode",
    "roles",
    "security",
    "replication",
    "introspection",
    "migration",
    "docstore",
    "pgbouncer",
    "patroni",
    "pgbackrest",
  ];
  for (const group of groupNames) {
    const methods: Record<string, (...args: unknown[]) => unknown> = {
      readQuery: () => ({ rows: [], rowCount: 0 }),
      writeQuery: () => ({ rowsAffected: 0 }),
      help: () => ({
        group,
        methods: ["readQuery", "writeQuery", "list", "get", "create", "update", "remove", "analyze", "stats", "validate"],
        examples: [`await pg.${group}.readQuery()`],
      }),
    };
    for (const extra of ["list", "get", "create", "update", "remove", "analyze", "stats", "validate"]) {
      methods[extra] = () => ({ ok: true });
    }
    apiBindings[group] = methods;
  }

  test("execution with 28-group API bindings (warm manifest)", async ({ bench }) => {
    await bench("execution with 28-group API bindings (warm manifest)", async () => {
      const res = await sandbox.execute(
        "const result = await pg.core.readQuery(); return result;",
        apiBindings,
      );
      if (!res.success) throw new Error(res.error ?? "sandbox execution failed");
    }).run({ iterations: 100, warmupIterations: 10, time: 5000 });
  });

  test("console output capture", async ({ bench }) => {
    await bench(
      "console output capture",
      async () => {
        const res = await sandbox.execute(
          'console.log("test output"); console.warn("warning");',
          {},
        );
        if (!res.success) throw new Error(res.error ?? "sandbox execution failed");
        sandbox.clearConsoleOutput();
      },
    ).run({ iterations: 100, warmupIterations: 10, time: 5000 });
  });

  test("100-row object return (finalizeResult)", async ({ bench }) => {
    await bench(
      "100-row object return (finalizeResult)",
      async () => {
        const res = await sandbox.execute(
          'return { rows: Array.from({ length: 100 }, (_, i) => ({ id: i, name: "user_" + i, active: i % 2 === 0 })) };',
          {},
        );
        if (!res.success) throw new Error(res.error ?? "sandbox execution failed");
      },
    ).run({ iterations: 100, warmupIterations: 10, time: 5000 });
  });
});

// ---------------------------------------------------------------------------
// 4. Security Validation
// ---------------------------------------------------------------------------
describe("Security Validation", () => {
  const security = new CodeModeSecurityManager();

  const largeCodeLines: string[] = [];
  for (let i = 0; i < 200; i++) {
    largeCodeLines.push(
      `const result${String(i)} = await pg.core.readQuery("SELECT * FROM table${String(i)} LIMIT 10");`,
    );
  }
  const largeCode = largeCodeLines.join("\n");

  const secManager = new CodeModeSecurityManager({
    maxExecutionsPerMinute: Number.MAX_SAFE_INTEGER,
  });

  const mediumPayload = {
    data: Array.from({ length: 100 }, (_, i) => ({
      id: i,
      name: `user_${String(i)}`,
      email: `user${String(i)}@example.com`,
    })),
  };

  const shortCodeFixtures = Array.from(
    { length: 600 },
    (_, i) => `const r${String(i)} = await pg.core.readQuery("SELECT ${String(i)}");`,
  );
  let shortIdx = 0;

  afterAll(() => {
    security.dispose();
    secManager.dispose();
  });

  test("validateCode() safe short code (cold, cache-rotating)", async ({
    bench,
  }) => {
    await bench(
      "validateCode() safe short code (cold, cache-rotating)",
      () => {
        const res = security.validateCode(
          shortCodeFixtures[shortIdx++ % shortCodeFixtures.length] ?? "",
        );
        if (!res.valid) throw new Error("Expected valid code");
      },
    ).run({ iterations: 1000, warmupIterations: 20 });
  });

  test("validateCode() safe short code (cache hit)", async ({ bench }) => {
    const cachedShort = 'const result = await pg.core.readQuery("SELECT 1");';
    await bench("validateCode() safe short code (cache hit)", () => {
      const res = security.validateCode(cachedShort);
      if (!res.valid) throw new Error("Expected valid code");
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  const largeCodeFixtures = Array.from({ length: 600 }, (_, idx) => `${largeCode}\nconst _v${String(idx)} = ${String(idx)};`);
  let largeCodeIdx = 0;

  test("validateCode() safe large code (10KB, cold)", async ({ bench }) => {
    await bench("validateCode() safe large code (10KB, cold)", () => {
      const code = largeCodeFixtures[largeCodeIdx++ % largeCodeFixtures.length] ?? largeCode;
      const res = security.validateCode(code);
      if (!res.valid) throw new Error("Expected valid code");
    }).run({ iterations: 1000, warmupIterations: 10 });
  });

  test("validateCode() blocked code (early rejection)", async ({ bench }) => {
    await bench(
      "validateCode() blocked code (early rejection)",
      () => {
        const res = security.validateCode(
          'require("fs").readFileSync("/etc/passwd")',
        );
        if (res.valid) throw new Error("Expected blocked code to fail");
      },
    ).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("checkRateLimit() throughput", async ({ bench }) => {
    await bench("checkRateLimit() throughput", () => {
      if (!secManager.checkRateLimit("client-1")) {
        throw new Error("Expected rate limit to allow");
      }
    }).run({ iterations: 5000, warmupIterations: 50 });
  });

  test("sanitizeResult() small payload", async ({ bench }) => {
    await bench(
      "sanitizeResult() small payload",
      () => {
        const out = security.sanitizeResult({ users: [{ id: 1, name: "test" }] });
        if (out === undefined) throw new Error("Expected sanitized result");
      },
    ).run({ iterations: 3000, warmupIterations: 30 });
  });

  test("sanitizeResult() medium payload (100 rows)", async ({ bench }) => {
    await bench("sanitizeResult() medium payload (100 rows)", () => {
      const out = security.sanitizeResult(mediumPayload);
      if (out !== mediumPayload) throw new Error("Expected pass-through result");
    }).run({ iterations: 1000, warmupIterations: 10 });
  });
});
