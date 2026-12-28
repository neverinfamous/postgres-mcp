/**
 * Automated live ecosystem E2E runner (`pnpm run test:e2e:ecosystem`).
 *
 * [BOUNDARY]: Uses `execFileSync` (default `shell: false`, `windowsHide: true`) to boot
 * Docker Compose profile `ecosystem` (`postgres-pgbouncer`), runs Playwright
 * `--project=ecosystem` (via `cmd.exe /d /s /c` for `pnpm` on Windows), and stops `pgbouncer` on exit ONLY if this runner
 * started it (or when `--teardown` is explicitly passed).
 */

import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const COMPOSE_FILE = "test-server/infrastructure/docker-compose.yml";
const PGBOUNCER_CONTAINER = "postgres-pgbouncer";

function runDocker(args: readonly string[], stdio: "pipe" | "inherit" = "pipe"): string {
  const isWin = process.platform === "win32";
  const cmd = isWin ? "wsl" : "docker";
  const finalArgs = isWin ? ["--exec", "docker", ...args] : [...args];
  const out = execFileSync(cmd, finalArgs, {
    stdio,
    windowsHide: true,
    encoding: "utf8",
  });
  return typeof out === "string" ? out.trim() : "";
}

function isPgBouncerRunning(): boolean {
  try {
    const state = runDocker([
      "inspect",
      "-f",
      "{{.State.Running}}",
      PGBOUNCER_CONTAINER,
    ]);
    return state === "true";
  } catch {
    return false;
  }
}

function runPlaywrightEcosystem(): number {
  const isWin = process.platform === "win32";
  const cmd = isWin ? "cmd.exe" : "pnpm";
  const args = isWin
    ? ["/d", "/s", "/c", "pnpm exec playwright test --project=ecosystem"]
    : ["exec", "playwright", "test", "--project=ecosystem"];
  try {
    execFileSync(cmd, args, { stdio: "inherit", windowsHide: true });
    return 0;
  } catch (err: unknown) {
    if (
      typeof err === "object" &&
      err !== null &&
      "status" in err &&
      typeof err.status === "number"
    ) {
      return err.status;
    }
    console.error(
      `Failed to run ecosystem Playwright tests: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      teardown: { type: "boolean", default: false },
    },
    strict: true,
  });

  const wasRunning = isPgBouncerRunning();
  let startedByRunner = false;
  let exitCode = 0;

  try {
    if (!wasRunning) {
      console.log("Starting postgres-pgbouncer via Docker Compose ecosystem profile...");
      startedByRunner = true;
      runDocker(
        [
          "compose",
          "-f",
          COMPOSE_FILE,
          "--profile",
          "ecosystem",
          "up",
          "-d",
          "--wait",
          "pgbouncer",
        ],
        "inherit",
      );
    } else {
      console.log("postgres-pgbouncer is already running; reusing existing container.");
    }

    exitCode = runPlaywrightEcosystem();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Ecosystem E2E setup failed: ${msg}`);
    exitCode = 1;
  } finally {
    if (startedByRunner || values.teardown) {
      console.log("Stopping postgres-pgbouncer...");
      try {
        runDocker(
          [
            "compose",
            "-f",
            COMPOSE_FILE,
            "--profile",
            "ecosystem",
            "stop",
            "pgbouncer",
          ],
          "inherit",
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`Warning: failed to stop postgres-pgbouncer: ${msg}`);
        if (exitCode === 0) exitCode = 1;
      }
    }
  }

  process.exitCode = exitCode;
}

main();
