/**
 * postgres-mcp — Shared Datadog Dashboard CLI Helpers (pup)
 *
 * Portable dashboard backup/upload helpers: strips Datadog API metadata and
 * `null` `pause_auto_refresh` fields, rejects blank/duplicate IDs, and never
 * hardcodes personal dashboard IDs in git-tracked files.
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

function fetchLiveDashboardsList() {
  const output = execFileSync(
    "pup",
    ["--read-only", "dashboards", "list", "-o", "json"],
    { encoding: "utf8", timeout: 30_000, maxBuffer: 20 * 1024 * 1024 },
  );
  const parsed = JSON.parse(output);
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.dashboards)) {
    return parsed.dashboards;
  }
  throw new Error("Unexpected response from `pup --read-only dashboards list -o json`");
}

export function parseDashboardCliFlags(argv = process.argv.slice(2)) {
  let resolveByTitle = false;
  for (const arg of argv) {
    if (arg === "--resolve-by-title") {
      resolveByTitle = true;
    } else {
      throw new Error(`Unknown flag: ${arg} (supported: --resolve-by-title)`);
    }
  }
  return { resolveByTitle };
}

export function resolveDashboardIds(env = process.env, options = {}) {
  const { resolveByTitle = false, dashboardsDir } = options;
  if (!resolveByTitle) {
    const missing = MANAGED_DASHBOARDS.filter((d) => !d.optional && !(env[d.envVar]?.trim()));
    if (missing.length > 0) {
      throw new Error(
        `Set env vars: ${missing.map((m) => m.envVar).join(", ")} (or pass --resolve-by-title)`,
      );
    }
  } else if (!dashboardsDir) {
    throw new Error("dashboardsDir is required when resolveByTitle is enabled");
  }

  let liveDashboards = null;
  const resolved = [];
  const seen = new Set();

  for (const d of MANAGED_DASHBOARDS) {
    let id = env[d.envVar]?.trim() ?? "";
    if (!id) {
      if (!resolveByTitle) {
        continue;
      }
      if (liveDashboards === null) {
        liveDashboards = fetchLiveDashboardsList();
      }
      const local = validateDashboardJson(join(dashboardsDir, d.file));
      const title = typeof local.title === "string" ? local.title.trim() : "";
      if (!title) {
        throw new Error(`Dashboard JSON missing non-empty title: ${d.file}`);
      }
      const matches = liveDashboards.filter(
        (entry) => entry && typeof entry === "object" && entry.title === title,
      );
      if (matches.length > 1) {
        throw new Error(
          `Ambiguous live dashboard title "${title}" (${matches.length} matches); set ${d.envVar} explicitly`,
        );
      }
      if (matches.length === 0) {
        if (d.optional) continue;
        throw new Error(`Live dashboard not found for "${title}"; set ${d.envVar} explicitly`);
      }
      id = String(matches[0].id ?? "").trim();
    }

    if (!DASHBOARD_ID_RE.test(id)) {
      throw new Error(`Invalid dashboard ID in ${d.envVar}: must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/`);
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate dashboard ID detected across env vars (${d.envVar})`);
    }
    seen.add(id);
    resolved.push({ ...d, id });
  }

  return resolved;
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
    throw new Error("Invalid dashboard ID format");
  }
  let output;
  try {
    output = execFileSync(
      "pup",
      ["dashboards", "get", dashboardId, "--read-only", "-o", "json", "--jq", JQ_STRIP_METADATA],
      {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 20 * 1024 * 1024,
      },
    );
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const rawStderr =
      err && typeof err === "object" && "stderr" in err && err.stderr != null
        ? String(err.stderr).trim().slice(0, 2000)
        : "";
    const detail = rawStderr && !rawMsg.includes(rawStderr) ? `${rawMsg}: ${rawStderr}` : rawMsg;
    const sanitized = detail
      .split(dashboardId)
      .join("<redacted>")
      .replace(/https?:\/\/\S+/g, "<redacted-url>");
    throw new Error(`pup dashboards get failed: ${sanitized}`);
  }
  validateDashboardObject(JSON.parse(output), "pup dashboards get");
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
