/**
 * Automated live ecosystem E2E runner (`pnpm run test:e2e:ecosystem`).
 *
 * [BOUNDARY]: Uses `execFileSync` (default `shell: false`, `windowsHide: true`, explicit timeouts) to ensure
 * `postgres-pgbouncer`, `postgres-etcd`, `postgres-patroni-1`, and `postgres-patroni-2`
 * are running in `test-server/infrastructure/docker-compose.yml` (default always-on stack),
 * performs a read-only running-state probe on `postgres-server` (never started/stopped, even with
 * `--teardown`) to conditionally wire `PGBACKREST_E2E_CONTAINER`, `PGBACKREST_E2E_DOCKER_USER`,
 * and `PGBACKREST_E2E_STANZA`, runs Playwright `--project=ecosystem` (via `cmd.exe /d /s /c` for
 * `pnpm` on Windows), and stops ONLY services started by this runner (or all listed services with
 * `--teardown`).
 */

import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const COMPOSE_FILE = "test-server/infrastructure/docker-compose.yml";
const ECOSYSTEM_SERVICES = [
  { service: "pgbouncer", container: "postgres-pgbouncer" },
  { service: "etcd", container: "postgres-etcd" },
  { service: "patroni-1", container: "postgres-patroni-1" },
  { service: "patroni-2", container: "postgres-patroni-2" },
] as const;

function runDocker(
  args: readonly string[],
  stdio: "pipe" | "inherit" = "pipe",
  timeoutMs = 180_000,
): string {
  const isWin = process.platform === "win32";
  const cmd = isWin ? "wsl" : "docker";
  const finalArgs = isWin ? ["--exec", "docker", ...args] : [...args];
  const out = execFileSync(cmd, finalArgs, {
    stdio,
    windowsHide: true,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return typeof out === "string" ? out.trim() : "";
}

function parseRunningContainerLines(
  raw: string,
  running: Set<string>,
): void {
  for (const line of raw.split(/\r?\n/)) {
    const [rawName, state] = line.split("|");
    if (rawName && state === "true") {
      running.add(rawName.replace(/^\//, ""));
    }
  }
}

function getRunningContainers(containers: readonly string[]): Set<string> {
  const running = new Set<string>();
  try {
    const out = runDocker(
      ["inspect", "-f", "{{.Name}}|{{.State.Running}}", ...containers],
      "pipe",
      15_000,
    );
    parseRunningContainerLines(out, running);
  } catch (err: unknown) {
    // One or more containers may not exist yet; parse valid stdout lines and log unexpected daemon errors.
    const errObj = typeof err === "object" && err !== null ? err : null;
    if (errObj !== null && "stdout" in errObj && typeof errObj.stdout === "string") {
      parseRunningContainerLines(errObj.stdout, running);
    }
    const stderr =
      errObj !== null && "stderr" in errObj && typeof errObj.stderr === "string"
        ? errObj.stderr
        : "";
    if (!/no such object/i.test(stderr)) {
      console.warn(
        `Warning: docker inspect failed: ${stderr.trim() || (err instanceof Error ? err.message : String(err))}`,
      );
    }
  }
  return running;
}

function runPlaywrightEcosystem(envOverrides: NodeJS.ProcessEnv): number {
  const isWin = process.platform === "win32";
  const cmd = isWin ? "cmd.exe" : "pnpm";
  const args = isWin
    ? ["/d", "/s", "/c", "pnpm exec playwright test --project=ecosystem"]
    : ["exec", "playwright", "test", "--project=ecosystem"];
  try {
    execFileSync(cmd, args, {
      stdio: "inherit",
      windowsHide: true,
      timeout: 300_000,
      env: { ...process.env, ...envOverrides },
    });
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

  const startedServices: string[] = [];
  let exitCode = 0;

  try {
    const allContainers = [
      ...ECOSYSTEM_SERVICES.map((e) => e.container),
      "postgres-server",
    ];
    const runningSet = getRunningContainers(allContainers);
    const missingServices = ECOSYSTEM_SERVICES.filter(
      (entry) => !runningSet.has(entry.container),
    ).map((entry) => entry.service);

    if (missingServices.length > 0) {
      console.log(
        `Starting ecosystem services: ${missingServices.join(", ")}...`,
      );
      startedServices.push(...missingServices);
      runDocker(
        [
          "compose",
          "-f",
          COMPOSE_FILE,
          "up",
          "-d",
          "--wait",
          "--wait-timeout",
          "120",
          ...missingServices,
        ],
        "inherit",
        180_000,
      );
    } else {
      console.log(
        "All ecosystem containers (pgbouncer, etcd, patroni-1, patroni-2) are already running.",
      );
    }

    const pgRunning = runningSet.has("postgres-server");
    const envOverrides: NodeJS.ProcessEnv = {
      PATRONI_TEST_URLS:
        process.env["PATRONI_TEST_URLS"] ??
        process.env["PATRONI_TEST_URL"] ??
        "http://127.0.0.1:8008,http://127.0.0.1:8009",
      ...(pgRunning
        ? {
            PGBACKREST_E2E_CONTAINER:
              process.env["PGBACKREST_E2E_CONTAINER"] ?? "postgres-server",
            PGBACKREST_E2E_DOCKER_USER:
              process.env["PGBACKREST_E2E_DOCKER_USER"] ?? "postgres",
            PGBACKREST_E2E_STANZA:
              process.env["PGBACKREST_E2E_STANZA"] ?? "main",
          }
        : {
            PGBACKREST_E2E_CONTAINER: "",
          }),
    };

    exitCode = runPlaywrightEcosystem(envOverrides);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Ecosystem E2E setup failed: ${msg}`);
    exitCode = 1;
  } finally {
    const toStop = values.teardown
      ? ECOSYSTEM_SERVICES.map((e) => e.service)
      : startedServices;
    if (toStop.length > 0) {
      console.log(`Stopping ecosystem services: ${toStop.join(", ")}...`);
      try {
        runDocker(["compose", "-f", COMPOSE_FILE, "stop", ...toStop], "inherit");
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`Warning: failed to stop ecosystem services: ${msg}`);
        if (exitCode === 0) exitCode = 1;
      }
    }
  }

  process.exitCode = exitCode;
}

main();
