/**
 * postgres-mcp — Shared Datadog Dashboard CLI Helpers (pup)
 *
 * Portable dashboard backup/upload helpers: strips Datadog API metadata and
 * `null` `pause_auto_refresh` fields, rejects blank/duplicate IDs, and never
 * hardcodes personal dashboard IDs in git-tracked files.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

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

export function sanitizePupError(detail, knownIds = [], env = process.env) {
  let sanitized = String(detail).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
  for (const id of knownIds) {
    if (typeof id === "string" && id.length > 0) {
      sanitized = sanitized.split(id).join("<redacted>");
    }
  }
  const trimIfString = (v) => (typeof v === "string" ? v.trim() : "");
  const secretCandidates = new Set([
    trimIfString(env?.DD_API_KEY),
    trimIfString(env?.DD_APP_KEY),
    trimIfString(process.env.DD_API_KEY),
    trimIfString(process.env.DD_APP_KEY),
  ]);
  for (const secret of secretCandidates) {
    if (secret.length >= 8) {
      sanitized = sanitized.split(secret).join("<redacted>");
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
    const st = lstatSync(filePath, { bigint: true });
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to follow symlink: ${filePath}`);
    }
    return st;
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function assertFdMatchesPreStat(fd, preStat, noFollowFlag, filePath) {
  const st = fstatSync(fd, { bigint: true });
  if (!st.isFile()) {
    throw new Error(`Dashboard path is not a regular file: ${filePath}`);
  }
  if (
    noFollowFlag === 0 &&
    preStat !== null &&
    preStat.ino !== 0n &&
    (st.dev !== preStat.dev || st.ino !== preStat.ino)
  ) {
    throw new Error(`Dashboard path changed concurrently: ${filePath}`);
  }
  return st;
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
        env,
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
    throw new Error(`pup dashboards list failed: ${sanitizePupError(detail, knownIds, env)}`);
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
  const preStat = assertNotSymlink(filePath);
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  const flags = fsConstants.O_RDONLY | noFollowFlag;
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
    const st = assertFdMatchesPreStat(fd, preStat, noFollowFlag, filePath);
    if (st.size > BigInt(MAX_DASHBOARD_JSON_BYTES)) {
      throw new Error(`Dashboard file exceeds ${MAX_DASHBOARD_JSON_BYTES} bytes: ${filePath}`);
    }
    const buf = Buffer.allocUnsafe(Math.max(0, Number(st.size)));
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

/**
 * Update a portable dashboard JSON file via atomic temp-file replacement when its normalized content changes.
 * [BOUNDARY]: Strips leading UTF-8 BOM, enforces trailing LF, refuses symlinks via
 * `assertNotSymlink` + `O_NOFOLLOW` (with `dev`/`ino` check on Windows where `O_NOFOLLOW === 0`),
 * and writes via a unique sibling temp file (`O_CREAT | O_EXCL | O_NOFOLLOW`) swapped with `renameSync`.
 * [SIDE-EFFECT]: Temp files and newly created or replaced targets use mode `0o600` (subject to POSIX `umask`).
 */
export function writeIfChanged(filePath, content) {
  const preStat = assertNotSymlink(filePath);
  const clean = content.replace(/^\uFEFF/, "");
  const normalized = clean.endsWith("\n") ? clean : `${clean}\n`;
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  let readFd;
  try {
    readFd = openSync(filePath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (err) {
    if (!err || typeof err !== "object" || err.code !== "ENOENT") throw err;
  }
  if (readFd !== undefined) {
    try {
      const effectivePreStat =
        noFollowFlag === 0 && preStat === null ? assertNotSymlink(filePath) : preStat;
      const st = assertFdMatchesPreStat(readFd, effectivePreStat, noFollowFlag, filePath);
      if (st.size <= BigInt(MAX_DASHBOARD_JSON_BYTES)) {
        const buf = Buffer.allocUnsafe(Math.max(0, Number(st.size)));
        let offset = 0;
        while (offset < buf.length) {
          const n = readSync(readFd, buf, offset, buf.length - offset, null);
          if (n === 0) break;
          offset += n;
        }
        if (buf.subarray(0, offset).toString("utf8") === normalized) {
          return false;
        }
      }
    } finally {
      closeSync(readFd);
    }
  }
  assertNotSymlink(filePath);
  const tmpPath = join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag;
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    try {
      writeFileSync(fd, normalized, "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
  return true;
}
