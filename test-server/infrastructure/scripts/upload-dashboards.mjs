/**
 * Upload managed postgres-mcp Datadog dashboards via `pup dashboards update`.
 * Requires DD_DASHBOARD_ID_* environment variables (never hardcoded in git).
 */

import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDashboardIds, validateDashboardJson } from "./lib/dashboard-cli.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboardsDir = join(__dirname, "..", "..", "..", "examples", "dashboards");

let dashboards;
try {
  dashboards = resolveDashboardIds(process.env);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

for (const d of dashboards) {
  const filePath = join(dashboardsDir, d.file);
  validateDashboardJson(filePath);
  console.log(`Uploading ${d.file} -> ${d.id}...`);
  execFileSync("pup", ["dashboards", "update", d.id, "--file", filePath, "-y"], { stdio: "inherit" });
  console.log("  -> Successfully uploaded.");
}
