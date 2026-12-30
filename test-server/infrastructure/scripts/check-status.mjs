/**
 * postgres-mcp Infrastructure & Observability Status Checker
 *
 * Verifies postgres-server (pg_isready + warning-only 11+/12 extension check + pgbackrest check),
 * postgres-mcp-exporter (/metrics availability + image freshness),
 * postgres-pgbouncer, postgres-etcd, postgres-patroni-{1,2} (2-node cluster check),
 * and shared datadog-unified checks (`postgres`, `openmetrics:postgres_mcp`, `pgbouncer`, `openmetrics:patroni`, `postgres_mcp_logs`, and `reported_hostname` vhost pinning).
 */

import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CMD_TIMEOUT_MS = 15_000;
const runGit = async (args) => {
  try {
    const { stdout } = await execFileAsync("git", ["-C", REPO_ROOT, ...args], {
      encoding: "utf8",
      timeout: CMD_TIMEOUT_MS,
    });
    return stdout.trim();
  } catch (err) {
    console.warn(`⚠️  git ${args[0] ?? "command"} failed: ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
};

const dockerCmd = process.platform === "win32" ? "wsl" : "docker";
const runDocker = async (args, { ignoreError = true, allowPartialStdout = false } = {}) => {
  const fullArgs = process.platform === "win32" ? ["--exec", "docker", ...args] : args;
  try {
    const { stdout } = await execFileAsync(dockerCmd, fullArgs, {
      encoding: "utf8",
      timeout: CMD_TIMEOUT_MS,
    });
    return stdout.trim();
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
const inspectTargets = [
  "postgres-server",
  "postgres-mcp-exporter",
  "postgres-pgbouncer",
  "postgres-etcd",
  "postgres-patroni-1",
  "postgres-patroni-2",
  "datadog-unified",
];
const inspectRaw = await runDocker(
  [
    "inspect",
    "--format",
    '{{.Name}}\t{{.State.Status}}\t{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}\t{{.Created}}\t{{index .Config.Labels "org.opencontainers.image.revision"}}\t{{json (index .Config.Labels "com.datadoghq.ad.instances")}}',
    ...inspectTargets,
  ],
  { allowPartialStdout: true }
);
const containerInfo = new Map();
if (inspectRaw) {
  for (const line of inspectRaw.split("\n")) {
    const [rawName = "", state = "", health = "none", created = "", rev = "", adInstances = ""] = line.split("\t");
    const name = rawName.trim().replace(/^\//, "");
    if (name) {
      containerInfo.set(name, {
        state: state.trim(),
        health: health.trim() || "none",
        created: created.trim(),
        rev: rev.trim(),
        adInstances: adInstances.trim(),
      });
    }
  }
}

// 1. Containers
for (const name of [
  "postgres-server",
  "postgres-mcp-exporter",
  "postgres-pgbouncer",
  "postgres-etcd",
  "postgres-patroni-1",
  "postgres-patroni-2",
]) {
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

// 2–4. Run independent probes concurrently, guarding docker exec on running containers
const pgRunning = containerInfo.get("postgres-server")?.state === "running";
const exporterInfo = containerInfo.get("postgres-mcp-exporter");
const exporterRunning = exporterInfo?.state === "running";
const patroni1Running = containerInfo.get("postgres-patroni-1")?.state === "running";
const patroni2Running = containerInfo.get("postgres-patroni-2")?.state === "running";
const patroniProbeUrls = [
  ...(patroni1Running ? ["http://127.0.0.1:8008/cluster"] : []),
  ...(patroni2Running ? ["http://127.0.0.1:8009/cluster"] : []),
];
const ddRunning = containerInfo.get("datadog-unified")?.state === "running";
const gitPaths = ["src/", "Dockerfile", "package.json", "pnpm-lock.yaml"];

const [ready, extRaw, pgBackRestOut, patroniProbe, metricsBody, gitRevLine, ddOut] = await Promise.all([
  pgRunning
    ? runDocker(["exec", "postgres-server", "pg_isready", "-U", "postgres", "-d", "postgres"])
    : Promise.resolve(null),
  pgRunning
    ? runDocker([
        "exec", "postgres-server", "psql", "-U", "postgres", "-d", "postgres", "-tAc",
        "SELECT COUNT(*) FROM pg_extension WHERE extname IN ('pg_stat_statements','pg_stat_kcache','hypopg','pg_trgm','fuzzystrmatch','citext','ltree','pgcrypto','vector','postgis','pg_cron','pg_partman')",
      ])
    : Promise.resolve(null),
  pgRunning
    ? runDocker(["exec", "-u", "postgres", "postgres-server", "pgbackrest", "--stanza=main", "check"])
    : Promise.resolve(null),
  patroniProbeUrls.length > 0
    ? Promise.any(
        patroniProbeUrls.map(async (url) => {
          const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return { url, text: await r.text() };
        }),
      ).catch(() => ({ url: patroniProbeUrls.join(", "), text: null }))
    : Promise.resolve({ url: null, text: null }),
  exporterRunning
    ? runDocker([
        "exec",
        "postgres-mcp-exporter",
        "node",
        "-e",
        // Read MCP_AUTH_TOKEN in-process to avoid argv exposure.
        'const h = process.env.MCP_AUTH_TOKEN ? { Authorization: "Bearer " + process.env.MCP_AUTH_TOKEN } : {}; fetch("http://127.0.0.1:3000/metrics", { headers: h, signal: AbortSignal.timeout(5000) }).then(async r => { if (!r.ok) process.exit(1); process.stdout.write(await r.text()); }).catch(() => process.exit(1));',
      ])
    : Promise.resolve(null),
  exporterInfo ? runGit(["log", "-1", "--format=%H|%cI", "--", ...gitPaths]) : Promise.resolve(""),
  ddRunning ? runDocker(["exec", "datadog-unified", "agent", "status"]) : Promise.resolve(null),
]);

// 2. PostgreSQL Readiness & Extensions
if (ready && ready.includes("accepting connections")) {
  console.log(`✅ pg_isready               : ${ready}`);
} else {
  console.log("❌ pg_isready               : Not accepting connections");
  allOk = false;
}

const extCountStr = extRaw && /^\d+$/.test(extRaw) ? extRaw : "0";
console.log(`${Number(extCountStr) >= 11 ? "✅" : "⚠️"} PostgreSQL Extensions    : ${extCountStr}/12 loaded`);

// 2b. pgBackRest stanza check
if (pgBackRestOut !== null) {
  console.log("✅ pgBackRest stanza 'main' : check passed");
} else {
  console.log("❌ pgBackRest stanza 'main' : check failed or uninitialized (run node scripts/init-pgbackrest.mjs)");
  allOk = false;
}

// 2c. Patroni 2-node cluster check
if (patroniProbe.text !== null) {
  try {
    const cluster = JSON.parse(patroniProbe.text);
    const members = Array.isArray(cluster?.members) ? cluster.members : [];
    const leaders = members.filter((m) => m?.role === "leader" && m?.state === "running");
    const streaming = members.filter(
      (m) => m?.role === "replica" && (m?.state === "running" || m?.state === "streaming"),
    );
    const ok = members.length >= 2 && leaders.length === 1 && streaming.length >= 1;
    console.log(
      `${ok ? "✅" : "⚠️"} Patroni cluster          : ${members.length} members (${leaders.length} leader, ${streaming.length} replica)`,
    );
    if (!ok) allOk = false;
  } catch {
    console.log(`❌ Patroni cluster          : invalid JSON from ${patroniProbe.url}`);
    allOk = false;
  }
} else {
  console.log(
    patroniProbe.url
      ? `❌ Patroni cluster          : ${patroniProbe.url} unreachable`
      : "❌ Patroni cluster          : no running Patroni container",
  );
  allOk = false;
}

// 3. Exporter /metrics & image freshness
if (metricsBody && metricsBody.includes("postgres_mcp_uptime_seconds")) {
  const typeCount = metricsBody.split("\n").filter((l) => l.startsWith("# TYPE ")).length;
  const hasPool = metricsBody.includes("postgres_mcp_pool_connections_total");
  const hasCache = metricsBody.includes("postgres_mcp_cache_hits_total");
  const metricsOk = typeCount >= 33 && hasPool && hasCache;
  console.log(
    `${metricsOk ? "✅" : "❌"} postgres-mcp-exporter    : /metrics ${metricsOk ? "UP" : "DEGRADED"} (${typeCount} # TYPE families, pool=${hasPool}, cache=${hasCache})`,
  );
  if (!metricsOk) allOk = false;
} else {
  console.log("❌ postgres-mcp-exporter    : /metrics unreachable");
  allOk = false;
}

if (exporterInfo) {
  const imageRev = exporterInfo.rev.trim();
  const [latestRev = "", latestCommitIso = ""] = gitRevLine.split("|");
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

// 4. Shared datadog-unified checks (if running)
if (ddRunning) {
  const hasPg = Boolean(ddOut && /Instance ID: postgres:[^\n]*\[OK\]/m.test(ddOut));
  const hasOm = Boolean(ddOut && /Instance ID: openmetrics:postgres_mcp[^\n]*\[OK\]/m.test(ddOut));
  const hasPgb = Boolean(ddOut && /Instance ID: pgbouncer:[^\n]*\[OK\]/m.test(ddOut));
  const patroniOkCount = ddOut
    ? (ddOut.match(/Instance ID: openmetrics:patroni[^\n]*\[OK\]/gm) ?? []).length
    : 0;
  const hasPatroni = patroniOkCount >= 2;
  const hasLogs = Boolean(ddOut && /postgres_mcp_logs[\s\S]{0,400}?Status:\s*OK/m.test(ddOut));
  console.log(`${hasPg ? "✅" : "⚠️"} datadog-unified postgres : ${hasPg ? "discovered" : "not found"}`);
  console.log(`${hasOm ? "✅" : "⚠️"} datadog-unified openmet  : ${hasOm ? "discovered" : "not found"}`);
  console.log(`${hasPgb ? "✅" : "⚠️"} datadog-unified pgbounc  : ${hasPgb ? "discovered" : "not found"}`);
  console.log(
    `${hasPatroni ? "✅" : "⚠️"} datadog-unified patroni  : ${hasPatroni ? `discovered (${patroniOkCount}/2)` : `incomplete (${patroniOkCount}/2)`}`,
  );
  console.log(`${hasLogs ? "✅" : "⚠️"} datadog-unified logs     : ${hasLogs ? "discovered" : "not found"}`);
  if (!hasPg || !hasOm || !hasPgb || !hasPatroni || !hasLogs) allOk = false;

  // [INVARIANT]: Pinned reported_hostname prevents Datadog Autodiscovery virtual-host drift on containerized checks.
  const HOST_TEMPLATE_MARKER = ["%", "%", "host", "%", "%"].join("");
  const vhostTargets = [
    "postgres-server",
    "postgres-pgbouncer",
    "postgres-mcp-exporter",
    "postgres-patroni-1",
    "postgres-patroni-2",
  ];
  const unpinned = [];
  let checkedCount = 0;
  for (const name of vhostTargets) {
    const rawInstances = containerInfo.get(name)?.adInstances ?? "";
    if (!rawInstances || rawInstances === "null" || rawInstances === "<no value>") continue;
    checkedCount++;
    try {
      const decoded = JSON.parse(rawInstances);
      const instances = typeof decoded === "string" ? JSON.parse(decoded) : decoded;
      if (!Array.isArray(instances) || instances.length === 0) {
        unpinned.push(name);
        continue;
      }
      const ok = instances.every((inst) => {
        const rh = inst && typeof inst === "object" ? inst.reported_hostname : undefined;
        return typeof rh === "string" && rh.trim().length > 0 && !rh.includes(HOST_TEMPLATE_MARKER);
      });
      if (!ok) unpinned.push(name);
    } catch {
      unpinned.push(name);
    }
  }
  const vhostOk = checkedCount === vhostTargets.length && unpinned.length === 0;
  console.log(
    `${vhostOk ? "✅" : "❌"} datadog-unified vhost    : ${vhostOk ? `pinned (${checkedCount}/${vhostTargets.length} containers)` : `unpinned (${unpinned.join(", ") || `${checkedCount}/${vhostTargets.length} inspected`})`}`,
  );
  if (!vhostOk) allOk = false;
} else {
  console.log("ℹ️  datadog-unified          : offline (skipping shared Datadog check verification)");
}

console.log(`\nOverall: ${allOk ? "✅ HEALTHY" : "❌ DEGRADED"}`);
if (!allOk) process.exit(1);
