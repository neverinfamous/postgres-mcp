/**
 * Backup managed postgres-mcp Datadog dashboards via `pup dashboards get --read-only`
 * into portable `examples/dashboards/*.json` snapshots (stripping API metadata & null pause_auto_refresh).
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchDashboardPortableJson,
  resolveDashboardIds,
  writeIfChanged,
} from "./lib/dashboard-cli.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboardsDir = join(__dirname, "..", "..", "..", "examples", "dashboards");

let dashboards;
try {
  dashboards = resolveDashboardIds(process.env);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

let failed = false;
for (const d of dashboards) {
  try {
    const targetPath = join(dashboardsDir, d.file);
    const json = fetchDashboardPortableJson(d.id);
    const changed = writeIfChanged(targetPath, json);
    console.log(`${changed ? "Updated" : "Unchanged"}: ${d.file}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error backing up ${d.file}: ${msg}`);
    failed = true;
  }
}
if (failed) process.exit(1);
