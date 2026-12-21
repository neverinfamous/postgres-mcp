/**
 * postgres-mcp Infrastructure & Observability Status Checker
 *
 * Verifies postgres-server (pg_isready + warning-only 11+/12 extension check),
 * postgres-mcp-exporter (/metrics availability + image freshness), optional
 * postgres-pgbouncer, and shared datadog-unified checks (`postgres` + `openmetrics:postgres_mcp`).
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CMD_TIMEOUT_MS = 15_000;
const runGit = (args) => {
  try {
    return execFileSync("git", ["-C", REPO_ROOT, ...args], {
      encoding: "utf8",
      stdio: "pipe",
      timeout: CMD_TIMEOUT_MS,
    }).trim();
  } catch (err) {
    console.warn(`⚠️  git ${args[0] ?? "command"} failed: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
};

const dockerCmd = process.platform === "win32" ? "wsl" : "docker";
const runDocker = (args, { ignoreError = true, allowPartialStdout = false } = {}) => {
  const fullArgs = process.platform === "win32" ? ["--exec", "docker", ...args] : args;
  try {
    return execFileSync(dockerCmd, fullArgs, {
      encoding: "utf8",
      stdio: "pipe",
      timeout: CMD_TIMEOUT_MS,
    }).trim();
  } catch (err) {
    if (allowPartialStdout && err && typeof err === "object" && "stdout" in err && err.stdout) {
      return String(err.stdout).trim();
    }
    if (!ignoreError) throw err;
    return null;
  }
};

let allOk = true;
console.log("=== postgres-mcp Infrastructure & Observability Status ===\n");

// 0. Batch inspect all relevant containers in one subprocess round-trip
const inspectTargets = ["postgres-server", "postgres-mcp-exporter", "postgres-pgbouncer", "datadog-unified"];
const inspectRaw = runDocker(
  [
    "inspect",
    "--format",
    '{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.Created}}|{{index .Config.Labels "org.opencontainers.image.revision"}}',
    ...inspectTargets,
  ],
  { allowPartialStdout: true }
);
const containerInfo = new Map();
if (inspectRaw) {
  for (const line of inspectRaw.split("\n")) {
    const [rawName = "", state = "", health = "none", created = "", rev = ""] = line.trim().split("|");
    const name = rawName.replace(/^\//, "");
    if (name) containerInfo.set(name, { state, health, created, rev });
  }
}

// 1. Containers
for (const name of ["postgres-server", "postgres-mcp-exporter"]) {
  const info = containerInfo.get(name);
  if (!info) {
    console.log(`❌ ${name.padEnd(24)} : Not Found / Offline`);
    allOk = false;
  } else {
    const ok = info.state === "running" && (info.health === "healthy" || info.health === "none");
    console.log(`${ok ? "✅" : "⚠️"} ${name.padEnd(24)} : ${info.state} (health: ${info.health})`);
    if (!ok) allOk = false;
  }
}

// 2. PostgreSQL Readiness & Extensions
const ready = runDocker(["exec", "postgres-server", "pg_isready", "-U", "postgres", "-d", "postgres"]);
if (ready && ready.includes("accepting connections")) {
  console.log(`✅ pg_isready               : ${ready}`);
} else {
  console.log("❌ pg_isready               : Not accepting connections");
  allOk = false;
}

const extRaw = runDocker([
  "exec", "postgres-server", "psql", "-U", "postgres", "-d", "postgres", "-tAc",
  "SELECT COUNT(*) FROM pg_extension WHERE extname IN ('pg_stat_statements','pg_stat_kcache','hypopg','pg_trgm','fuzzystrmatch','citext','ltree','pgcrypto','vector','postgis','pg_cron','pg_partman')",
]);
const extCountStr = extRaw && /^\d+$/.test(extRaw) ? extRaw : "0";
console.log(`${Number(extCountStr) >= 11 ? "✅" : "⚠️"} PostgreSQL Extensions    : ${extCountStr}/12 loaded`);

// 3. Exporter /metrics (read MCP_AUTH_TOKEN in-process to avoid argv exposure) & image freshness
const metricsBody = runDocker([
  "exec",
  "postgres-mcp-exporter",
  "node",
  "-e",
  'const h = process.env.MCP_AUTH_TOKEN ? { Authorization: "Bearer " + process.env.MCP_AUTH_TOKEN } : {}; fetch("http://127.0.0.1:3000/metrics", { headers: h, signal: AbortSignal.timeout(5000) }).then(async r => { if (!r.ok) process.exit(1); process.stdout.write(await r.text()); }).catch(() => process.exit(1));',
]);
if (metricsBody && metricsBody.includes("postgres_mcp_uptime_seconds")) {
  const typeCount = metricsBody.split("\n").filter((l) => l.startsWith("# TYPE ")).length;
  const hasPool = metricsBody.includes("postgres_mcp_pool_connections_total");
  const hasCache = metricsBody.includes("postgres_mcp_cache_hits_total");
  console.log(`✅ postgres-mcp-exporter    : /metrics UP (${typeCount} # TYPE families, pool=${hasPool}, cache=${hasCache})`);
} else {
  console.log("❌ postgres-mcp-exporter    : /metrics unreachable");
  allOk = false;
}

const exporterInfo = containerInfo.get("postgres-mcp-exporter");
if (exporterInfo) {
  const imageRev = exporterInfo.rev.trim();
  const gitPaths = ["src/", "Dockerfile", "package.json", "pnpm-lock.yaml"];
  const [latestRev = "", latestCommitIso = ""] = runGit(["log", "-1", "--format=%H|%cI", "--", ...gitPaths]).split("|");
  if (imageRev && imageRev !== "unknown" && imageRev !== "<no value>" && latestRev) {
    console.log(
      imageRev === latestRev
        ? `✅ exporter image freshness : Fresh (revision ${latestRev.slice(0, 7)})`
        : `⚠️  exporter image freshness : Revision ${imageRev.slice(0, 7)} trails src/Dockerfile commit ${latestRev.slice(0, 7)}`
    );
  } else if (latestCommitIso) {
    const commitMs = Date.parse(latestCommitIso);
    const createdMs = Date.parse(exporterInfo.created.trim());
    if (Number.isFinite(commitMs) && Number.isFinite(createdMs)) {
      const hoursDiff = (commitMs - createdMs) / (1000 * 60 * 60);
      console.log(
        hoursDiff > 1
          ? `⚠️  exporter image freshness : Built ${Math.round(hoursDiff)}h before latest src/Dockerfile commit`
          : "✅ exporter image freshness : Fresh (newer than latest src/Dockerfile commit)"
      );
    } else {
      console.log("⚠️  exporter image freshness : Unable to parse image or commit timestamp");
    }
  }
}

// 4. Optional ecosystem profile container (pgbouncer)
const pgbInfo = containerInfo.get("postgres-pgbouncer");
if (pgbInfo) {
  const ok = pgbInfo.state === "running" && (pgbInfo.health === "healthy" || pgbInfo.health === "none");
  console.log(`${ok ? "✅" : "⚠️"} ${"postgres-pgbouncer".padEnd(24)} : ${pgbInfo.state} (health: ${pgbInfo.health})`);
  if (!ok) allOk = false;
}

// 5. Shared datadog-unified checks (if running)
const ddInfo = containerInfo.get("datadog-unified");
if (ddInfo && ddInfo.state === "running") {
  const ddOut = runDocker(["exec", "datadog-unified", "agent", "status"]);
  const hasPg = Boolean(ddOut && /Instance ID: postgres:/m.test(ddOut));
  const hasOm = Boolean(ddOut && /Instance ID: openmetrics:postgres_mcp/m.test(ddOut));
  console.log(`${hasPg ? "✅" : "⚠️"} datadog-unified postgres : ${hasPg ? "discovered" : "not found"}`);
  console.log(`${hasOm ? "✅" : "⚠️"} datadog-unified openmet  : ${hasOm ? "discovered" : "not found"}`);
  let hasPgb = true;
  if (pgbInfo) {
    hasPgb = Boolean(ddOut && /Instance ID: pgbouncer:/m.test(ddOut));
    console.log(`${hasPgb ? "✅" : "⚠️"} datadog-unified pgbounc  : ${hasPgb ? "discovered" : "not found"}`);
  }
  if (!hasPg || !hasOm || !hasPgb) allOk = false;
} else {
  console.log("ℹ️  datadog-unified          : offline (skipping shared Datadog check verification)");
}

console.log(`\nOverall: ${allOk ? "✅ HEALTHY" : "❌ DEGRADED"}`);
if (!allOk) process.exit(1);
