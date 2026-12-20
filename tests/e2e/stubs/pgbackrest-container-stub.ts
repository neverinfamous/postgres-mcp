/**
 * Containerized POSIX pgBackRest CLI stub for E2E tests.
 *
 * [BOUNDARY]: Writes explicit LF-only (`\n`) POSIX shell bytes to a UUID-suffixed
 * container path (`/tmp/pgbackrest-e2e-<8hex>.sh`) with strict `case` dispatch
 * (zero `eval`, zero shell interpolation on the host via `execFileSync`), and
 * deletes the stub unconditionally in `cleanup()`.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

export interface PgBackRestContainerStub {
  readonly containerName: string;
  readonly containerScriptPath: string;
  readonly stanza: string;
  cleanup(): void;
}

const POSIX_STUB_SCRIPT = [
  "#!/bin/sh",
  "set -eu",
  'cmd=""',
  'for arg in "$@"; do',
  '  case "$arg" in',
  "    version|info|check|verify|archive-get|archive-push|backup|expire|stanza-create|stanza-upgrade|restore)",
  '      cmd="$arg"',
  "      break",
  "      ;;",
  "  esac",
  "done",
  'case "$cmd" in',
  "  version)",
  '    printf "%s\\n" "pgBackRest 2.54.0"',
  "    ;;",
  "  info)",
  '    printf "%s\\n" \'[{"name":"e2e","status":{"code":0,"message":"ok"},"backup":[{"label":"20261220-000001F","type":"full"}],"archive":[{"id":"18-1","min":"000000010000000000000001","max":"000000010000000000000002"}]}]\'',
  "    ;;",
  "  check)",
  '    printf "%s\\n" "P00   INFO: check command end: completed successfully"',
  "    ;;",
  "  verify)",
  '    printf "%s\\n" "P00   INFO: verify command end: completed successfully"',
  "    ;;",
  "  backup)",
  '    printf "%s\\n" "P00   INFO: backup command end: completed successfully"',
  "    ;;",
  "  expire)",
  '    printf "%s\\n" "P00   INFO: expire command end: completed successfully"',
  "    ;;",
  "  stanza-create)",
  '    printf "%s\\n" "P00   INFO: stanza-create command end: completed successfully"',
  "    ;;",
  "  stanza-upgrade)",
  '    printf "%s\\n" "P00   INFO: stanza-upgrade command end: completed successfully"',
  "    ;;",
  "  restore)",
  '    printf "%s\\n" "P00   INFO: restore command end: completed successfully"',
  "    ;;",
  "  *)",
  '    printf "%s\\n" "Unknown pgBackRest stub command" >&2',
  "    exit 2",
  "    ;;",
  "esac",
  "",
].join("\n");

function runDocker(args: readonly string[], input?: Buffer): void {
  const isWin = process.platform === "win32";
  const cmd = isWin ? "wsl" : "docker";
  const finalArgs = isWin ? ["--exec", "docker", ...args] : [...args];
  execFileSync(cmd, finalArgs, {
    stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
    input,
    windowsHide: true,
  });
}

const DOCKER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

export function stagePgBackRestContainerStub(
  containerName = "postgres-server",
): PgBackRestContainerStub {
  if (!DOCKER_NAME_RE.test(containerName)) {
    throw new Error(`Invalid Docker container name: '${containerName}'`);
  }
  const id = randomUUID().replace(/-/g, "").slice(0, 16);
  const containerScriptPath = `/tmp/pgbackrest-e2e-${id}.sh`;
  const scriptBytes = Buffer.from(POSIX_STUB_SCRIPT, "utf8");

  runDocker(
    [
      "exec",
      "-i",
      containerName,
      "sh",
      "-c",
      `set -C; cat > "${containerScriptPath}" && chmod 0755 "${containerScriptPath}"`,
    ],
    scriptBytes,
  );

  return {
    containerName,
    containerScriptPath,
    stanza: "e2e",
    cleanup(): void {
      try {
        runDocker(["exec", containerName, "rm", "-f", containerScriptPath]);
      } catch {
        // Container may already be stopping during teardown
      }
    },
  };
}
