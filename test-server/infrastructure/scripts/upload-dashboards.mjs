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
  validateDashboardJson,
} from "./lib/dashboard-cli.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboardsDir = join(__dirname, "..", "..", "..", "examples", "dashboards");

let dashboards;
try {
  const { resolveByTitle } = parseDashboardCliFlags();
  dashboards = resolveDashboardIds(process.env, { resolveByTitle, dashboardsDir });
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

let failed = false;
for (const d of dashboards) {
  try {
    const filePath = join(dashboardsDir, d.file);
    validateDashboardJson(filePath);
    console.log(`Uploading ${d.file} (${d.envVar})...`);
    execFileSync("pup", ["dashboards", "update", d.id, "--file", filePath, "-y"], {
      stdio: "inherit",
      timeout: 30_000,
    });
    console.log("  -> Successfully uploaded.");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error uploading ${d.file}: ${msg}`);
    failed = true;
  }
}
if (failed) process.exit(1);
