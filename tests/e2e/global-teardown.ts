import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

interface ProcessRow {
  pid: number;
  commandLine: string;
}

/**
 * Match orphaned `node dist/cli.js --transport http` processes targeting this
 * repo or its Playwright test databases/flags.
 * [AGENT-HINT]: Keep broad enough to reap spawned E2E HTTP servers across `auth`, `oauth-scopes`, `rate-limiting`, `stateless`, and `helpers.ts` (which do not share a single CLI flag beyond `--transport http` + `--postgres`).
 */
function isOrphanedPostgresMcpE2eServer(commandLine: string): boolean {
  const normalized = commandLine.replace(/\\/g, "/").toLowerCase();
  const isCliHttpServer =
    normalized.includes("dist/cli.js") &&
    normalized.includes("--transport") &&
    normalized.includes("http");
  if (!isCliHttpServer) return false;
  return (
    normalized.includes("--postgres") ||
    normalized.includes("postgres-mcp") ||
    normalized.includes("postgres_mcp_test_w")
  );
}

async function listWindowsNodeProcesses(): Promise<ProcessRow[]> {
  const script =
    "$p = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -Property ProcessId,CommandLine; " +
    "if ($p) { $p | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress }";
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf-8",
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 5 * 1024 * 1024,
    },
  );
  const trimmed = stdout.trim();
  if (trimmed === "") return [];

  const parsed: unknown = JSON.parse(trimmed);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const rows: ProcessRow[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as { ProcessId?: unknown; CommandLine?: unknown };
    if (
      typeof rec.ProcessId === "number" &&
      Number.isSafeInteger(rec.ProcessId) &&
      typeof rec.CommandLine === "string"
    ) {
      rows.push({ pid: rec.ProcessId, commandLine: rec.CommandLine });
    }
  }
  return rows;
}

async function listPosixNodeProcesses(): Promise<ProcessRow[]> {
  const { stdout } = await execFileAsync("ps", ["-eo", "pid=,args="], {
    encoding: "utf-8",
    timeout: 10_000,
    maxBuffer: 5 * 1024 * 1024,
  });
  const rows: ProcessRow[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*([1-9]\d*)\s+(.+)$/.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]);
    const commandLine = match[2] ?? "";
    if (Number.isSafeInteger(pid) && /\bnode\b/i.test(commandLine)) {
      rows.push({ pid, commandLine });
    }
  }
  return rows;
}

async function terminatePid(pid: number): Promise<void> {
  if (process.platform === "win32") {
    try {
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {
      // Process may have already exited
    }
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Process may have already exited
  }
}

/**
 * Playwright global teardown for postgres-mcp E2E tests.
 * Sweeps any orphaned postgres-mcp E2E HTTP server processes after the run finishes.
 */
export default async function globalTeardown(): Promise<void> {
  let rows: ProcessRow[];
  try {
    rows =
      process.platform === "win32"
        ? await listWindowsNodeProcesses()
        : await listPosixNodeProcesses();
  } catch (err: unknown) {
    console.warn(
      `[e2e global-teardown] Failed to inspect leftover Node processes: ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  const excluded = new Set<number>([process.pid, process.ppid]);
  const targets = rows.filter(
    (row) =>
      !excluded.has(row.pid) && isOrphanedPostgresMcpE2eServer(row.commandLine),
  );
  if (targets.length === 0) return;

  await Promise.allSettled(targets.map((target) => terminatePid(target.pid)));
}
