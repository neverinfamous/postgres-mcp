/**
 * postgres-mcp — Shared Datadog Dashboard CLI Helpers (pup)
 *
 * Portable dashboard backup/upload helpers: strips Datadog API metadata and
 * `null` `pause_auto_refresh` fields, rejects blank/duplicate IDs, and never
 * hardcodes personal dashboard IDs in git-tracked files.
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";

function assertNotSymlink(filePath) {
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`Refusing to follow symlink: ${filePath}`);
    }
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      return;
    }
    throw err;
  }
}

export const MANAGED_DASHBOARDS = [
  { envVar: "DD_DASHBOARD_ID_TOOL_PERFORMANCE", file: "datadog-tool-performance.json", optional: false },
  { envVar: "DD_DASHBOARD_ID_AI_EFFICIENCY", file: "datadog-ai-efficiency.json", optional: false },
  { envVar: "DD_DASHBOARD_ID_POSTGRESQL", file: "datadog-postgresql.json", optional: false },
  { envVar: "DD_DASHBOARD_ID_LOGS", file: "datadog-logs.json", optional: false },
  { envVar: "DD_DASHBOARD_ID_HA_ECOSYSTEM", file: "datadog-ha-ecosystem.json", optional: true },
];

export const JQ_STRIP_METADATA =
  "{title, description, widgets: (.widgets | map(del(.id) | if .definition.widgets then .definition.widgets |= map(del(.id)) else . end)), template_variables, layout_type, notify_list, reflow_type} + (if .pause_auto_refresh != null then {pause_auto_refresh} else {} end)";

const DASHBOARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function resolveDashboardIds(env = process.env) {
  const missing = MANAGED_DASHBOARDS.filter((d) => !d.optional && !(env[d.envVar]?.trim()));
  if (missing.length > 0) {
    throw new Error(`Set env vars: ${missing.map((m) => m.envVar).join(", ")}`);
  }
  const active = MANAGED_DASHBOARDS.filter((d) => Boolean(env[d.envVar]?.trim()));
  const seen = new Set();
  return active.map((d) => {
    const id = env[d.envVar].trim();
    if (!DASHBOARD_ID_RE.test(id)) {
      throw new Error(`Invalid dashboard ID in ${d.envVar}: must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/`);
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate dashboard ID detected across env vars (${d.envVar})`);
    }
    seen.add(id);
    return { ...d, id };
  });
}

export function validateDashboardObject(parsed, source) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.widgets)) {
    throw new Error(`Invalid dashboard JSON (missing widgets array): ${source}`);
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "pause_auto_refresh") && parsed.pause_auto_refresh === null) {
    throw new Error(`Dashboard JSON contains null pause_auto_refresh (strip before upload): ${source}`);
  }
  return parsed;
}

export function validateDashboardJson(filePath) {
  assertNotSymlink(filePath);
  if (!existsSync(filePath)) {
    throw new Error(`Dashboard file not found: ${filePath}`);
  }
  const raw = readFileSync(filePath, "utf8");
  return validateDashboardObject(JSON.parse(raw), filePath);
}

export function fetchDashboardPortableJson(dashboardId) {
  if (typeof dashboardId !== "string" || !DASHBOARD_ID_RE.test(dashboardId)) {
    throw new Error(`Invalid dashboard ID: ${String(dashboardId)}`);
  }
  const output = execFileSync(
    "pup",
    ["dashboards", "get", dashboardId, "--read-only", "-o", "json", "--jq", JQ_STRIP_METADATA],
    { encoding: "utf8", timeout: 30_000 },
  );
  validateDashboardObject(JSON.parse(output), `pup dashboards get ${dashboardId}`);
  return output;
}

export function writeIfChanged(filePath, content) {
  assertNotSymlink(filePath);
  const normalized = content.endsWith("\n") ? content : `${content}\n`;
  if (existsSync(filePath) && readFileSync(filePath, "utf8") === normalized) {
    return false;
  }
  writeFileSync(filePath, normalized, "utf8");
  return true;
}
