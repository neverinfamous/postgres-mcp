/**
 * postgres-mcp Infrastructure & Observability Status Checker
 *
 * Verifies postgres-server (pg_isready + 11+/12 extensions),
 * postgres-mcp-exporter (/metrics availability + image freshness), optional
 * postgres-pgbouncer, and shared datadog-unified checks (`postgres` + `openmetrics:postgres_mcp`).
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const runGit = (args) => {
  try {
    return execFileSync("git", ["-C", REPO_ROOT, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  } catch {
    return "";
  }
};

const dockerCmd = process.platform === "win32" ? "wsl" : "docker";
const runDocker = (args, ignoreError = true) => {
  const fullArgs = process.platform === "win32" ? ["--exec", "docker", ...args] : args;
  try {
    return execFileSync(dockerCmd, fullArgs, { encoding: "utf8", stdio: "pipe" }).trim();
  } catch (err) {
    if (!ignoreError) throw err;
    return null;
  }
};

let allOk = true;
console.log("=== postgres-mcp Infrastructure & Observability Status ===\n");

// 1. Containers
for (const name of ["postgres-server", "postgres-mcp-exporter"]) {
  const status = runDocker(["inspect", "--format", "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}", name]);
  if (!status) {
    console.log(`❌ ${name.padEnd(24)} : Not Found / Offline`);
    allOk = false;
  } else {
    const [state, health] = status.split("|");
    const ok = state === "running" && (health === "healthy" || health === "none");
    console.log(`${ok ? "✅" : "⚠️"} ${name.padEnd(24)} : ${state} (health: ${health})`);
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

const extCount = runDocker([
  "exec", "postgres-server", "psql", "-U", "postgres", "-d", "postgres", "-tAc",
  "SELECT COUNT(*) FROM pg_extension WHERE extname IN ('pg_stat_statements','pg_stat_kcache','hypopg','pg_trgm','fuzzystrmatch','citext','ltree','pgcrypto','vector','postgis','pg_cron','pg_partman')",
]);
console.log(`${Number(extCount) >= 11 ? "✅" : "⚠️"} PostgreSQL Extensions    : ${extCount ?? "0"}/12 loaded`);

// 3. Exporter /metrics & image freshness
const metricsBody = runDocker(["exec", "postgres-mcp-exporter", "wget", "-q", "-O", "-", "http://127.0.0.1:3000/metrics"]);
if (metricsBody && metricsBody.includes("postgres_mcp_uptime_seconds")) {
  const typeCount = metricsBody.split("\n").filter((l) => l.startsWith("# TYPE ")).length;
  const hasPool = metricsBody.includes("postgres_mcp_pool_connections_total");
  const hasCache = metricsBody.includes("postgres_mcp_cache_hits_total");
  console.log(`✅ postgres-mcp-exporter    : /metrics UP (${typeCount} # TYPE families, pool=${hasPool}, cache=${hasCache})`);
} else {
  console.log("❌ postgres-mcp-exporter    : /metrics unreachable");
  allOk = false;
}

const exporterMeta = runDocker([
  "inspect", "--format", '{{.Created}}|{{index .Config.Labels "org.opencontainers.image.revision"}}', "postgres-mcp-exporter",
]);
if (exporterMeta) {
  const [createdRaw = "", revRaw = ""] = exporterMeta.split("|");
  const imageRev = revRaw.trim();
  const gitPaths = ["src/", "Dockerfile", "package.json", "pnpm-lock.yaml"];
  const latestRev = runGit(["log", "-1", "--format=%H", "--", ...gitPaths]);
  const latestCommitIso = runGit(["log", "-1", "--format=%cI", "--", ...gitPaths]);
  if (imageRev && imageRev !== "unknown" && imageRev !== "<no value>" && latestRev) {
    console.log(
      imageRev === latestRev
        ? `✅ exporter image freshness : Fresh (revision ${latestRev.slice(0, 7)})`
        : `⚠️  exporter image freshness : Revision ${imageRev.slice(0, 7)} trails src/Dockerfile commit ${latestRev.slice(0, 7)}`
    );
  } else if (latestCommitIso) {
    const hoursDiff = (Date.parse(latestCommitIso) - Date.parse(createdRaw.trim())) / (1000 * 60 * 60);
    console.log(
      hoursDiff > 1
        ? `⚠️  exporter image freshness : Built ${Math.round(hoursDiff)}h before latest src/Dockerfile commit`
        : "✅ exporter image freshness : Fresh (newer than latest src/Dockerfile commit)"
    );
  }
}

// 4. Optional ecosystem profile container (pgbouncer)
const pgbStatus = runDocker(["inspect", "--format", "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}", "postgres-pgbouncer"]);
if (pgbStatus) {
  const [state, health] = pgbStatus.split("|");
  const ok = state === "running" && (health === "healthy" || health === "none");
  console.log(`${ok ? "✅" : "⚠️"} ${"postgres-pgbouncer".padEnd(24)} : ${state} (health: ${health})`);
  if (!ok) allOk = false;
}

// 5. Shared datadog-unified checks (if running)
const ddRunning = runDocker(["inspect", "--format", "{{.State.Status}}", "datadog-unified"]);
if (ddRunning === "running") {
  const ddOut = runDocker(["exec", "datadog-unified", "agent", "status"]);
  const hasPg = Boolean(ddOut && /Instance ID: postgres:/m.test(ddOut));
  const hasOm = Boolean(ddOut && /Instance ID: openmetrics:postgres_mcp/m.test(ddOut));
  console.log(`${hasPg ? "✅" : "⚠️"} datadog-unified postgres : ${hasPg ? "discovered" : "not found"}`);
  console.log(`${hasOm ? "✅" : "⚠️"} datadog-unified openmet  : ${hasOm ? "discovered" : "not found"}`);
  if (pgbStatus) {
    const hasPgb = Boolean(ddOut && /Instance ID: pgbouncer:/m.test(ddOut));
    console.log(`${hasPgb ? "✅" : "⚠️"} datadog-unified pgbounc  : ${hasPgb ? "discovered" : "not found"}`);
  }
  if (!hasPg || !hasOm) allOk = false;
} else {
  console.log("ℹ️  datadog-unified          : offline (skipping shared Datadog check verification)");
}

console.log(`\nOverall: ${allOk ? "✅ HEALTHY" : "❌ DEGRADED"}`);
if (!allOk) process.exit(1);
