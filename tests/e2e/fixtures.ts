import { test as baseTest, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { startServer, stopServer } from "./helpers.js";

function runDocker(args: string[]): void {
  if (process.platform === "win32") {
    execFileSync("wsl", ["--exec", "docker", ...args], { stdio: "ignore" });
    return;
  }
  execFileSync("docker", args, { stdio: "ignore" });
}

function runPsql(
  password: string,
  database: string,
  psqlArgs: string[],
): void {
  runDocker([
    "exec",
    "-e",
    `PGPASSWORD=${password}`,
    "postgres-server",
    "psql",
    "-U",
    "postgres",
    "-d",
    database,
    ...psqlArgs,
  ]);
}

type WorkerFixtures = {
  workerServer: { port: number; dbName: string };
};

export const test = baseTest.extend<{}, WorkerFixtures>({
  workerServer: [
    async ({}, use, workerInfo) => {
      const workerIndex = workerInfo.workerIndex;
      const dbName = `postgres_mcp_test_w${workerIndex}`;
      const port = 3200 + workerIndex;

      // Sanitize the password before passing to docker/psql.
      const rawPassword = process.env["POSTGRES_PASSWORD"] ?? "postgres";
      if (!/^[\w.-]+$/.test(rawPassword)) {
        throw new Error(
          "POSTGRES_PASSWORD contains unsafe characters for shell interpolation",
        );
      }
      const password = rawPassword;

      // 1. Provision the database (via template clone)
      try {
        console.log(
          `[Worker ${workerIndex}] Provisioning database ${dbName}...`,
        );

        // Terminate active connections to allow drop
        try {
          runPsql(password, "postgres", [
            "-t",
            "-c",
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}';`,
          ]);
        } catch {
          // Database may not exist yet
        }

        runPsql(password, "postgres", [
          "-c",
          `DROP DATABASE IF EXISTS ${dbName};`,
        ]);

        // Create fresh database
        runPsql(password, "postgres", ["-c", `CREATE DATABASE ${dbName};`]);

        // Seed it from the container's /tmp/ artifacts
        runPsql(password, dbName, ["-f", "/tmp/test-database.sql"]);
        runPsql(password, dbName, ["-f", "/tmp/test-resources.sql"]);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          `[Worker ${workerIndex}] Failed to provision database ${dbName}:`,
          message,
        );
        throw err;
      }

      // 2. Start MCP Server mapped to this specific DB
      const pgUrl = `postgres://postgres:${password}@localhost:5432/${dbName}`;
      console.log(
        `[Worker ${workerIndex}] Starting isolated MCP server on port ${port}...`,
      );

      process.env.MCP_TEST_URL = `http://127.0.0.1:${port}`;
      process.env.MCP_TEST_DB = pgUrl;
      process.env.MCP_TEST_PORT = String(port);

      // Tell Playwright wait for server
      await startServer(port, ["--postgres", pgUrl], `worker-${workerIndex}`);

      try {
        // Yield the server configuration
        await use({ port, dbName });
      } finally {
        // 3. Teardown
        console.log(
          `[Worker ${workerIndex}] Tearing down MCP server on port ${port}...`,
        );
        stopServer(port);

        try {
          runPsql(password, "postgres", [
            "-t",
            "-c",
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}';`,
          ]);
          runPsql(password, "postgres", [
            "-c",
            `DROP DATABASE IF EXISTS ${dbName};`,
          ]);
        } catch {
          // Container may already be shutting down
        }
      }
    },
    { scope: "worker", auto: true }, // Auto true ensures it starts eagerly when worker spawns
  ],
  baseURL: async ({ workerServer }, use) => {
    // Magically override Playwright's base URL for tests so it connects to the isolated server
    await use(`http://127.0.0.1:${workerServer.port}`);
  },
});

export { expect };
