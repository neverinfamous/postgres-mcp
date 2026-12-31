/**
 * Upload managed postgres-mcp Datadog dashboards via `pup dashboards update`.
 * Requires DD_DASHBOARD_ID_* environment variables (never hardcoded in git), or
 * pass `--resolve-by-title` to resolve live dashboard IDs by title when omitted.
 */

import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseDashboardCliFlags,
  resolveDashboardIds,
  sanitizePupError,
  validateDashboardJson,
} from "./lib/dashboard-cli.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboardsDir = join(__dirname, "..", "..", "..", "examples", "dashboards");

let dashboards;
try {
  const { resolveByTitle } = parseDashboardCliFlags();
  dashboards = resolveDashboardIds(process.env, { resolveByTitle, dashboardsDir });
} catch (err) {
  const rawMsg = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${sanitizePupError(rawMsg)}`);
  process.exit(1);
}

let failed = false;
for (const d of dashboards) {
  try {
    const filePath = join(dashboardsDir, d.file);
    validateDashboardJson(filePath);
    console.log(`Uploading ${d.file} (${d.envVar})...`);
    execFileSync("pup", ["dashboards", "update", d.id, "--file", filePath, "-y"], {
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    console.log("  -> Successfully uploaded.");
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const rawStderr =
      err && typeof err === "object" && "stderr" in err && err.stderr != null
        ? String(err.stderr).trim().slice(0, 2000)
        : "";
    const detail = rawStderr && !rawMsg.includes(rawStderr) ? `${rawMsg}: ${rawStderr}` : rawMsg;
    const msg = sanitizePupError(detail, d.id ? [d.id] : []);
    console.error(`Error uploading ${d.file}: ${msg}`);
    failed = true;
  }
}
if (failed) process.exit(1);
