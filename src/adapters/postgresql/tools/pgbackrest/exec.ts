/**
 * pgBackRest Hardened Subprocess Runner (`pgbackrest` group)
 *
 * [BOUNDARY]: Executes `pgbackrest` via async `spawn` (`shell: false`,
 * `windowsHide: true`, minimal env allowlist, 5 MiB combined output cap,
 * SIGTERM -> unref'd 5s SIGKILL timeout, optional Docker/WSL2 exec bridge).
 */

import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { PgBackRestConfig } from "../../../../types/index.js";
import {
  ConfigurationError,
  ExtensionNotAvailableError,
  QueryError,
  TimeoutError,
  ValidationError,
} from "../../../../types/index.js";
import {
  fenceUntrustedContent,
  MAX_ERROR_SCAN_CHARS,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { getErrnoCode } from "../../../../utils/type-guards.js";
import { STANZA_NAME_RE } from "../../schemas/index.js";

const MAX_PGBACKREST_OUTPUT_BYTES = 5 * 1024 * 1024; // 5 MiB
const SIGKILL_GRACE_MS = 5000;

const PGBACKREST_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TZ",
] as const;

export interface PgBackRestExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export type PgBackRestExecutor = (
  cfg: PgBackRestConfig,
  args: readonly string[],
) => Promise<PgBackRestExecResult>;

let customExecutor: PgBackRestExecutor | null = null;

/** Test hook for deterministic pgBackRest CLI mocking without spawning processes. */
export function setPgBackRestExecutorForTesting(
  fn: PgBackRestExecutor | null,
): void {
  customExecutor = fn;
}

export function getPgBackRestConfigOrThrow(
  adapter: PostgresAdapter,
): PgBackRestConfig {
  const cfg = adapter.getEcosystemConfig?.()?.pgbackrest;
  if (!cfg) {
    throw new ConfigurationError(
      "pgBackRest integration is not configured.",
      undefined,
      {
        code: "PGBACKREST_NOT_CONFIGURED",
        suggestion:
          "Configure --pgbackrest-stanza <name> (PGBACKREST_STANZA), --pgbackrest-config <path>, or --pgbackrest-path <bin> to enable pgBackRest tools.",
      },
    );
  }
  return cfg;
}

export function resolveStanzaOrThrow(
  cfg: PgBackRestConfig,
  explicitStanza?: string,
): string {
  const stanza = explicitStanza ?? cfg.stanza;
  if (!stanza || !STANZA_NAME_RE.test(stanza)) {
    throw new ValidationError(
      "A valid pgBackRest stanza name is required (pass 'stanza' or configure PGBACKREST_STANZA).",
    );
  }
  return stanza;
}

function buildMinimalEnv(cfg: PgBackRestConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of PGBACKREST_ENV_ALLOWLIST) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  if (cfg.configPath !== undefined) {
    env["PGBACKREST_CONFIG"] = cfg.configPath;
  }
  return env;
}

// [INVARIANT]: Bare binary names (no path separators) rely on PATH resolution;
// path-qualified PGBACKREST_PATH values must be absolute regular non-symlink files.
async function validateExplicitBinPath(binPath: string): Promise<void> {
  if (!binPath.includes("/") && !binPath.includes("\\")) {
    return;
  }
  if (!isAbsolute(binPath)) {
    throw new ConfigurationError(
      `Explicit PGBACKREST_PATH must be an absolute path: '${sanitizeLogText(binPath)}'`,
    );
  }
  let st;
  try {
    st = await lstat(resolve(binPath));
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === "ENOENT") {
      throw new ExtensionNotAvailableError(
        `pgBackRest binary not found at '${sanitizeLogText(binPath)}'`,
      );
    }
    throw new ConfigurationError(
      `Failed to inspect PGBACKREST_PATH '${sanitizeLogText(binPath)}'${code ? ` (${code})` : ""}: ${sanitizeLogText(err instanceof Error ? err.message : String(err))}`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ConfigurationError(
      `PGBACKREST_PATH must point to a regular non-symlink file: '${sanitizeLogText(binPath)}'`,
    );
  }
}

import { DOCKER_USER_RE } from "../../../../cli/pgbackrest-options.js";

export function buildSpawnSpec(
  cfg: PgBackRestConfig,
  args: readonly string[],
): { cmd: string; finalArgs: string[] } {
  const prefixArgs: string[] = [];
  if (cfg.configPath !== undefined) {
    prefixArgs.push(`--config=${cfg.configPath}`);
  }
  if (cfg.repoPath !== undefined) {
    prefixArgs.push(`--repo1-path=${cfg.repoPath}`);
  }
  const fullPgBackRestArgs = [...prefixArgs, ...args];

  if (cfg.dockerContainer !== undefined) {
    if (
      cfg.dockerContainer === "" ||
      cfg.dockerContainer.startsWith("-") ||
      /\s/.test(cfg.dockerContainer)
    ) {
      throw new ValidationError(
        "Invalid pgBackRest dockerContainer name: must be non-empty, not start with '-', and contain no whitespace.",
      );
    }
    const userArgs: string[] = [];
    if (cfg.dockerUser !== undefined) {
      if (
        cfg.dockerUser === "" ||
        cfg.dockerUser.length > 64 ||
        cfg.dockerUser.startsWith("-") ||
        !DOCKER_USER_RE.test(cfg.dockerUser)
      ) {
        throw new ValidationError(
          "Invalid pgBackRest dockerUser: must be a valid Docker user[:group] (<= 64 chars) and not start with '-'.",
        );
      }
      userArgs.push("-u", cfg.dockerUser);
    }
    const cmd = process.platform === "win32" ? "wsl" : "docker";
    const dockerArgs =
      process.platform === "win32"
        ? ["--exec", "docker", "exec", ...userArgs, cfg.dockerContainer, cfg.binPath]
        : ["exec", ...userArgs, cfg.dockerContainer, cfg.binPath];
    return { cmd, finalArgs: [...dockerArgs, ...fullPgBackRestArgs] };
  }

  return { cmd: cfg.binPath, finalArgs: fullPgBackRestArgs };
}

function spawnBoundedProcess(
  cmd: string,
  finalArgs: string[],
  env: NodeJS.ProcessEnv,
  cfg: PgBackRestConfig,
): Promise<PgBackRestExecResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, finalArgs, {
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let settled = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    const clearAllTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
    };
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const fail = (err: Error, preserveKillTimer = false): void => {
      if (settled) return;
      settled = true;
      if (preserveKillTimer) {
        clearTimeout(timeoutTimer);
      } else {
        clearAllTimers();
      }
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
      child.stdout.destroy();
      child.stderr.destroy();
      reject(err);
    };

    const timeoutTimer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* exited */ }
      forceKillTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* exited */ }
      }, SIGKILL_GRACE_MS);
      forceKillTimer.unref();
      fail(new TimeoutError(`pgBackRest command timed out after ${String(cfg.timeoutMs)}ms`), true);
    }, cfg.timeoutMs);
    timeoutTimer.unref();

    let totalBytes = 0;
    const onChunk = (chunk: Buffer, target: "stdout" | "stderr"): void => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_PGBACKREST_OUTPUT_BYTES) {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        fail(new QueryError(`pgBackRest output exceeded ${String(MAX_PGBACKREST_OUTPUT_BYTES)} bytes limit`));
        return;
      }
      (target === "stdout" ? stdoutChunks : stderrChunks).push(chunk);
    };

    child.stdout.on("data", (d: Buffer) => { onChunk(d, "stdout"); });
    child.stderr.on("data", (d: Buffer) => { onChunk(d, "stderr"); });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        const message =
          cfg.dockerContainer !== undefined
            ? `Container runtime binary '${sanitizeLogText(cmd)}' not found on PATH for pgBackRest docker exec.`
            : `pgBackRest binary '${sanitizeLogText(cfg.binPath)}' not found on PATH. Install pgBackRest or set --pgbackrest-path / PGBACKREST_PATH.`;
        fail(new ExtensionNotAvailableError(message));
        return;
      }
      fail(new QueryError(`Failed to launch pgBackRest: ${sanitizeLogText(err.message)}`));
    });
    child.on("close", (code, signal) => {
      clearAllTimers();
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code === null) {
        reject(new QueryError(`pgBackRest terminated by signal ${signal ?? "unknown"}: ${sanitizeLogText(stderr)}`));
        return;
      }
      resolvePromise({ stdout, stderr, exitCode: code });
    });
  });
}

export async function runPgBackRest(
  adapter: PostgresAdapter,
  args: readonly string[],
): Promise<PgBackRestExecResult> {
  const cfg = getPgBackRestConfigOrThrow(adapter);
  if (customExecutor !== null) {
    return customExecutor(cfg, args);
  }
  if (cfg.dockerContainer === undefined) {
    await validateExplicitBinPath(cfg.binPath);
  }
  const { cmd, finalArgs } = buildSpawnSpec(cfg, args);
  return spawnBoundedProcess(cmd, finalArgs, buildMinimalEnv(cfg), cfg);
}

export function fenceCliOutput(
  raw: string,
  maxLen: number,
  nonce: string,
): string {
  const clean = sanitizeLogText(raw.trim());
  return clean === "" ? "" : fenceUntrustedContent(clean, maxLen, nonce);
}

export function assertZeroExit(
  res: { stdout: string; stderr: string; exitCode: number },
  action: string,
): void {
  if (res.exitCode !== 0) {
    const rawDetail =
      res.stderr.trimStart().slice(0, MAX_ERROR_SCAN_CHARS).trimEnd() ||
      res.stdout.trimStart().slice(0, MAX_ERROR_SCAN_CHARS).trimEnd();
    const detail = sanitizeLogText(rawDetail).slice(0, 512);
    throw new QueryError(
      `pgBackRest ${action} exited with code ${String(res.exitCode)}${detail ? `: ${detail}` : ""}`,
    );
  }
}
