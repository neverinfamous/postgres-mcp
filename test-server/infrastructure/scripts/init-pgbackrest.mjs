/**
 * Idempotent pgBackRest stanza initializer for `postgres-server` (configurable via env vars).
 *
 * Checks `pgbackrest --stanza=<stanza> info --output=json` as `<user>` inside
 * `<container>`; runs `stanza-create` and initial full backup when needed, then
 * always runs `check`. Uses `execFile` (`shell: false`, `windowsHide: true`).
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const CONTAINER_OR_STANZA_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const DOCKER_USER_RE =
  /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,31}(?::[a-zA-Z0-9_][a-zA-Z0-9._-]{0,31})?$/;
const CONTAINER = process.env.PGBACKREST_DOCKER_CONTAINER ?? "postgres-server";
const STANZA = process.env.PGBACKREST_STANZA ?? "main";
const DOCKER_USER = process.env.PGBACKREST_DOCKER_USER ?? "postgres";
const TIMEOUT_MS = 300_000;

function sanitizeControlChars(text) {
  return String(text).replace(
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    " ",
  );
}

if (!CONTAINER_OR_STANZA_RE.test(CONTAINER)) {
  throw new Error(
    `Invalid PGBACKREST_DOCKER_CONTAINER: '${sanitizeControlChars(CONTAINER)}'`,
  );
}
if (!CONTAINER_OR_STANZA_RE.test(STANZA)) {
  throw new Error(
    `Invalid PGBACKREST_STANZA: '${sanitizeControlChars(STANZA)}'`,
  );
}
if (DOCKER_USER.length > 64 || !DOCKER_USER_RE.test(DOCKER_USER)) {
  throw new Error(
    `Invalid PGBACKREST_DOCKER_USER: '${sanitizeControlChars(DOCKER_USER)}'`,
  );
}

async function runPgBackRest(args, { ignoreError = false } = {}) {
  const dockerArgs = [
    "exec",
    "-u",
    DOCKER_USER,
    CONTAINER,
    "pgbackrest",
    `--stanza=${STANZA}`,
    ...args,
  ];
  const cmd = process.platform === "win32" ? "wsl" : "docker";
  const finalArgs =
    process.platform === "win32" ? ["--exec", "docker", ...dockerArgs] : dockerArgs;
  try {
    const { stdout, stderr } = await execFileAsync(cmd, finalArgs, {
      encoding: "utf8",
      shell: false,
      timeout: TIMEOUT_MS,
      windowsHide: true,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    if (ignoreError) {
      return {
        ok: false,
        stdout: err && typeof err === "object" && "stdout" in err ? String(err.stdout).trim() : "",
        stderr: err && typeof err === "object" && "stderr" in err ? String(err.stderr).trim() : String(err),
      };
    }
    throw err;
  }
}

async function main() {
  console.log(`Checking pgBackRest stanza '${STANZA}' in '${CONTAINER}' (user: ${DOCKER_USER})...`);
  const info = await runPgBackRest(["info", "--output=json"], { ignoreError: true });
  let needsCreate = true;
  let needsBackup = true;

  if (info.ok && info.stdout) {
    try {
      const parsed = JSON.parse(info.stdout);
      const entry = Array.isArray(parsed) ? parsed.find((s) => s && s.name === STANZA) : undefined;
      if (entry && entry.status && entry.status.code === 0) {
        needsCreate = false;
        needsBackup = !Array.isArray(entry.backup) || entry.backup.length === 0;
      } else if (entry && entry.status && entry.status.code === 2) {
        // Stanza exists, no valid backups yet.
        needsCreate = false;
        needsBackup = true;
      }
    } catch (err) {
      console.warn(
        `Warning: could not parse pgbackrest info JSON (${sanitizeControlChars(err instanceof Error ? err.message : String(err))}); running stanza-create + full backup.`,
      );
      needsCreate = true;
      needsBackup = true;
    }
  }

  if (needsCreate) {
    console.log(`Running pgbackrest --stanza=${STANZA} stanza-create...`);
    await runPgBackRest(["stanza-create"]);
  }
  if (needsBackup) {
    console.log(`Running initial pgbackrest --stanza=${STANZA} backup --type=full...`);
    await runPgBackRest(["backup", "--type=full"]);
  }
  console.log(`Running pgbackrest --stanza=${STANZA} check...`);
  await runPgBackRest(["check"]);
  console.log(`✅ pgBackRest stanza '${STANZA}' is initialized and healthy.`);
}

main().catch((err) => {
  console.error(
    `❌ init-pgbackrest failed: ${sanitizeControlChars(err instanceof Error ? err.message : String(err))}`,
  );
  process.exit(1);
});
