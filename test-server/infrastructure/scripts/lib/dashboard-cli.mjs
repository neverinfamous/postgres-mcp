/**
 * postgres-mcp — Shared Datadog Dashboard CLI Helpers (pup)
 *
 * Portable dashboard backup/upload helpers: strips Datadog API metadata and
 * `null` `pause_auto_refresh` fields, rejects blank/duplicate IDs, and never
 * hardcodes personal dashboard IDs in git-tracked files.
 */

import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const MAX_DASHBOARD_JSON_BYTES = 10 * 1024 * 1024;
const MAX_JSON_NESTING_DEPTH = 64;

function exceedsJsonDepth(text, maxDepth) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92) {
        escaped = true;
      } else if (ch === 34) {
        inString = false;
      }
      continue;
    }
    if (ch === 34) {
      inString = true;
    } else if (ch === 123 || ch === 91) {
      depth++;
      if (depth > maxDepth) return true;
    } else if (ch === 125 || ch === 93) {
      if (depth > 0) depth--;
    }
  }
  return false;
}

export function sanitizePupError(detail, knownIds = []) {
  let sanitized = String(detail).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
  for (const id of knownIds) {
    if (typeof id === "string" && id.length > 0) {
      sanitized = sanitized.split(id).join("<redacted>");
    }
  }
  return sanitized
    .replace(/https?:\/\/\S+/gi, "<redacted-url>")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 <redacted>")
    .replace(
      /\b(api_key|app_key|DD_API_KEY|DD_APP_KEY|DD-API-KEY|DD-APPLICATION-KEY|token|secret|password)["']?\s*([=:])\s*(?:"(?:[^"\\]|\\[\s\S])*(?:"|$)|'(?:[^'\\]|\\[\s\S])*(?:'|$)|[^\s,;)"'`]+)/gi,
      "$1$2<redacted>",
    );
}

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

function fetchLiveDashboardsList(env = process.env) {
  let output;
  try {
    output = execFileSync(
      "pup",
      ["--read-only", "dashboards", "list", "-o", "json"],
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
    const knownIds = MANAGED_DASHBOARDS.map((d) => env[d.envVar]?.trim()).filter(Boolean);
    throw new Error(`pup dashboards list failed: ${sanitizePupError(detail, knownIds)}`);
  }
  if (exceedsJsonDepth(output, MAX_JSON_NESTING_DEPTH)) {
    throw new Error(
      `pup dashboards list JSON exceeds max nesting depth (${MAX_JSON_NESTING_DEPTH})`,
    );
  }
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
    let fromLiveTitle = false;
    if (!id) {
      if (!resolveByTitle) {
        continue;
      }
      if (liveDashboards === null) {
        liveDashboards = fetchLiveDashboardsList(env);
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
      fromLiveTitle = true;
    }

    if (!DASHBOARD_ID_RE.test(id)) {
      const sourceLabel = fromLiveTitle
        ? `live dashboard matched by title for ${d.file}`
        : d.envVar;
      throw new Error(`Invalid dashboard ID from ${sourceLabel}: must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/`);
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
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      throw new Error(`Dashboard file not found: ${filePath}`);
    }
    throw err;
  }
  let raw;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Dashboard path is not a regular file: ${filePath}`);
    }
    if (st.size > MAX_DASHBOARD_JSON_BYTES) {
      throw new Error(`Dashboard file exceeds ${MAX_DASHBOARD_JSON_BYTES} bytes: ${filePath}`);
    }
    const buf = Buffer.allocUnsafe(Math.max(0, st.size));
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    raw = buf.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
  if (exceedsJsonDepth(raw, MAX_JSON_NESTING_DEPTH)) {
    throw new Error(`Dashboard JSON exceeds max nesting depth (${MAX_JSON_NESTING_DEPTH}): ${filePath}`);
  }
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
    throw new Error(`pup dashboards get failed: ${sanitizePupError(detail, [dashboardId])}`);
  }
  if (exceedsJsonDepth(output, MAX_JSON_NESTING_DEPTH)) {
    throw new Error(
      `pup dashboards get JSON exceeds max nesting depth (${MAX_JSON_NESTING_DEPTH})`,
    );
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
