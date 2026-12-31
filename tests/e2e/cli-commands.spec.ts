/**
 * E2E Tests: CLI Subcommands & Redacted Config Dump (backported from memory-journal-mcp)
 *
 * Runs independent read-only `dist/cli.js` subprocess invocations in parallel
 * so even single-worker runs pay only 1x Node startup latency.
 */

import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

interface CliRunResult {
  stdout: string;
  stderr: string;
  failed: boolean;
}

async function runCli(
  distCliPath: string,
  args: string[],
  envOverrides?: Record<string, string>,
): Promise<CliRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [distCliPath, ...args],
      {
        cwd: process.cwd(),
        encoding: "utf-8",
        windowsHide: true,
        env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
      },
    );
    return { stdout, stderr, failed: false };
  } catch (error: unknown) {
    const rec = typeof error === "object" && error !== null ? error : {};
    const stdout = "stdout" in rec ? String(rec.stdout) : "";
    const stderr = "stderr" in rec ? String(rec.stderr) : "";
    return { stdout, stderr, failed: true };
  }
}

test.describe("E2E CLI Subcommands & Config Safety", () => {
  const distCliPath = resolve(process.cwd(), "dist/cli.js");
  let helpRes: CliRunResult;
  let versionRes: CliRunResult;
  let listToolsRes: CliRunResult;
  let infoRes: CliRunResult;
  let dumpConfigRes: CliRunResult;

  test.beforeAll(async () => {
    [helpRes, versionRes, listToolsRes, infoRes, dumpConfigRes] =
      await Promise.all([
        runCli(distCliPath, ["--help"]),
        runCli(distCliPath, ["--version"]),
        runCli(distCliPath, ["list-tools", "--group", "core", "--json"]),
        runCli(distCliPath, ["info", "--json"]),
        runCli(distCliPath, ["--dump-config"], {
          MCP_AUTH_TOKEN: "super-secret-e2e-token",
          POSTGRES_PASSWORD: "super-secret-e2e-password",
        }),
      ]);
  });

  test("--help and --version exit cleanly without config errors", () => {
    expect(helpRes.failed).toBe(false);
    expect(helpRes.stdout).toContain("postgres-mcp");
    expect(versionRes.failed).toBe(false);
    expect(versionRes.stdout.trim().length).toBeGreaterThan(0);
  });

  test("list-tools --group core --json and info --json return valid JSON", () => {
    expect(listToolsRes.failed).toBe(false);
    const tools = JSON.parse(listToolsRes.stdout) as unknown;
    expect(Array.isArray(tools) || typeof tools === "object").toBe(true);

    expect(infoRes.failed).toBe(false);
    const info = JSON.parse(infoRes.stdout) as Record<string, unknown>;
    expect(typeof info).toBe("object");
  });

  test("--dump-config redacts sensitive auth and password values", () => {
    expect(dumpConfigRes.failed).toBe(false);
    expect(dumpConfigRes.stdout).not.toContain("super-secret-e2e-token");
    expect(dumpConfigRes.stdout).not.toContain("super-secret-e2e-password");
  });
});
