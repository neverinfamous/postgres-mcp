# postgres-mcp

<!-- mcp-name: io.github.neverinfamous/postgres-mcp -->

![GitHub Release](https://img.shields.io/github/v/release/neverinfamous/postgres-mcp)
[![npm](https://img.shields.io/npm/v/@neverinfamous/postgres-mcp)](https://www.npmjs.com/package/@neverinfamous/postgres-mcp)
[![Docker Pulls](https://img.shields.io/docker/pulls/writenotenow/postgres-mcp)](https://hub.docker.com/r/writenotenow/postgres-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
![E2E](https://img.shields.io/badge/E2E-717%20passing%20%C2%B7%200%20skipped-blue.svg)
[![MCP](https://img.shields.io/badge/MCP-Registry-green.svg)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.neverinfamous/postgres-mcp)
[![E2E CI Status](https://github.com/neverinfamous/postgres-mcp/actions/workflows/e2e.yml/badge.svg)](https://github.com/neverinfamous/postgres-mcp/actions/workflows/e2e.yml)
[![Coverage](https://img.shields.io/badge/Coverage-86.57%25-green.svg)](https://github.com/neverinfamous/postgres-mcp)

**[📚 Full Documentation (Wiki)](https://github.com/neverinfamous/postgres-mcp/wiki)** • **[Changelog](CHANGELOG.md)** • **[Security](SECURITY.md)**

**PostgreSQL MCP Server** binding the Model Context Protocol to a secure PostgreSQL backend.

Features **Code Mode** (`pg_execute_code`) — executing multi-step workflows across all **320 tools** inside a memory-isolated, single-use **`isolated-vm`** V8 C++ isolate validated by an Acorn strict-mode AST gate, reducing AI token overhead by up to 90%. Also includes schema introspection, migration tracking, optimistic concurrency control (OCC), cursor pagination & MCP progress streaming, FTS query sanitization & facets, smart tool filtering (13 workload meta-groups + `readonly` preset), dedicated `replication` + opt-in `pgbouncer` / `patroni` / `pgbackrest` ecosystem groups, deterministic error handling, connection pooling, Streamable HTTP transport (`MCP 2025-11-25`), OAuth 2.1 authentication, `ALLOWED_IO_ROOTS` filesystem sandboxing, `SystemDb` SQLite audit search (`pg_audit_search`), `postgres://metrics` + Prometheus `/metrics`, opt-in OpenTelemetry, YAML/JSON `--config` files (`--dump-config`), SEP-2640 bundled skills (`skill://`), and extension support for citext, ltree, pgcrypto, pg_cron, pg_partman, pg_stat_kcache, pgvector, PostGIS, HypoPG, pg_stat_statements, pg_trgm, and fuzzystrmatch.

**320 Specialized Tools** · **25 Static Resources + 2 ResourceTemplates** · **3 Bundled Skills** · **25 AI-Powered Prompts**

## 🎯 What Sets Us Apart

| Feature                                    | Description                                                                                                                                                                                                                                  |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Code Mode (`isolated-vm` V8 Isolate)**   | **Massive Token Savings:** Execute multi-step JavaScript against the typed `pg.*` SDK inside a single-use C++ V8 isolate (`isolated-vm`) with Acorn AST validation—cutting multi-turn tool overhead by up to 90%.                            |
| **Deterministic Error Handling**           | Intercepts and translates raw PostgreSQL exceptions into structured, typed error payloads with actionable remediation hints so agents recover deterministically without guessing.                                                             |
| **320 Token-Optimized Tools**              | Calibrated content-type-aware token estimation (`/3` JSON, `/3.5` SQL, `/4` text), `pg_read_query` cursor pagination & MCP progress streaming, FTS sanitization with optional `includeFacets`, 4 optimistic concurrency (OCC) tools, and opt-in `pgbouncer` / `patroni` / `pgbackrest` ecosystem groups.     |
| **OAuth 2.1 + Granular Control**           | Authenticate via OAuth 2.1 (DNS-pinned SSRF guard + JWKS validation) and enforce fine-grained `read`, `write`, `admin`, `full`, `db:*`, `schema:*`, and `table:*:*` scopes across tools, Code Mode RPCs, resources, and prompts.             |
| **Audit Trails, `SystemDb` & Snapshots**   | JSONL audit logging backed by a `SystemDb` SQLite sidecar (`pg_audit_search`), pre-mutation DDL/data snapshots, and semantic schema/volume drift diffs before safe restore.                                                                  |
| **25 Resources, 2 Templates & 3 Skills**   | Real-time database meta-awareness via 25 static `postgres://` resources (including `postgres://metrics`), 2 `ResourceTemplate`s (`postgres://help/{group}`, `postgres://table/{name}`), `resources/subscribe`, 3 `skill://` skills, and 25 prompts. |
| **Introspection & Migrations**             | Simulate cascade impact of schema changes, topologically sort foreign-key DDL, assess migration risks, and track versioned schema migrations with SHA-256 deduplication.                                                                     |
| **12 PostgreSQL Extensions**               | Strictly typed first-class tools for **pgvector**, **PostGIS**, **pg_cron**, **pg_partman**, **pg_stat_kcache**, **pgcrypto**, **citext**, **ltree**, **HypoPG**, **pg_stat_statements**, **pg_trgm**, and **fuzzystrmatch**. |
| **Smart Tool Filtering & Meta-Groups**     | Select from 13 workload meta-groups (all `<= 70` tools), `readonly` (190 read-scoped tools), or custom +/- rules across 29 tool groups to stay cleanly within IDE tool limits. |
| **Enterprise Infrastructure & Telemetry**  | Streamable HTTP (`MCP 2025-11-25`) with `StreamableSessionManager` quotas & `--stateless` mode, mandatory HTTP `ALLOWED_IO_ROOTS` confinement, YAML/JSON `--config` (`--dump-config`), Prometheus `/metrics`, and opt-in OpenTelemetry.      |

## Suggested Rule (Add to AGENTS.md, GEMINI.md, etc.)

**MCP TOKEN MANAGEMENT**:

- **Token Visibility**: When interacting with `postgres-mcp`, always monitor the `_meta.tokenEstimate` (or `metrics.tokenEstimate` in Code Mode) returned in tool responses.
- **Audit Resource**: Use the `postgres://audit` resource to review session-level token consumption and identify high-cost operations.
- **Proactive Efficiency**: If operations are consuming high token counts, prefer code mode and proactively use `limit` parameters.

## 🚀 Quick Start

### Prerequisites

- PostgreSQL 12-18 (tested with PostgreSQL 18.7)
- **Docker** (recommended) or Node.js 24+ (LTS)

### Docker (Recommended)

```bash
docker pull writenotenow/postgres-mcp:latest
```

Add to your `~/.cursor/mcp.json` or Claude Desktop config:

```json
{
  "mcpServers": {
    "postgres-mcp": {
      "command": "docker",
      "args": [
        "run",
        "--rm",
        "-i",
        "-e",
        "POSTGRES_HOST",
        "-e",
        "POSTGRES_PORT",
        "-e",
        "POSTGRES_USER",
        "-e",
        "POSTGRES_PASSWORD",
        "-e",
        "POSTGRES_DATABASE",
        "-e",
        "ALLOWED_IO_ROOTS",
        "writenotenow/postgres-mcp:latest",
        "--tool-filter",
        "codemode",
        "--audit-log",
        "/var/lib/postgres-mcp-audit/audit.jsonl"
      ],
      "env": {
        "POSTGRES_HOST": "host.docker.internal",
        "POSTGRES_PORT": "5432",
        "POSTGRES_USER": "your_username",
        "POSTGRES_PASSWORD": "your_password",
        "POSTGRES_DATABASE": "your_database",
        "ALLOWED_IO_ROOTS": "/var/lib/postgres-mcp-audit"
      }
    }
  }
}
```

> **Note for Docker**: Use `host.docker.internal` to connect to PostgreSQL running on your host machine.

📖 **Full Docker guide:** [DOCKER_README.md](DOCKER_README.md) · [Docker Hub](https://hub.docker.com/r/writenotenow/postgres-mcp)

### npm

```bash
npm install -g @neverinfamous/postgres-mcp
postgres-mcp --transport stdio --postgres postgres://user:password@localhost:5432/database
```

### From Source

```bash
git clone https://github.com/neverinfamous/postgres-mcp.git
cd postgres-mcp
pnpm install
pnpm run build
node dist/cli.js --transport stdio --postgres postgres://user:password@localhost:5432/database
```

---

## Code Mode: Maximum Efficiency

Code Mode (`pg_execute_code`) dramatically reduces token usage (70–90%) and is included automatically in all 13 workload meta-groups and blacklist filters.

Code executes inside a **memory-isolated, single-use V8 C++ isolate (`isolated-vm`)** pre-validated by an **Acorn strict-mode AST gate**. All `pg.*` API calls cross the isolate boundary as JSON-serialized RPC payloads and execute on the host against the active tool filter and OAuth 2.1 principal context. This provides:

- **True V8 heap & realm isolation** — each execution runs in a fresh `ivm.Isolate` (`128 MB` memory limit) with zero Node.js globals (`process`, `require`, `fs`, `fetch`, `WebAssembly` do not exist)
- **Acorn AST pre-validation** — rejects `with`, dynamic `import()`, `import.meta`, forbidden identifier/member chains, and dynamic computed destructuring before compilation
- **Readonly & scope enforcement** — `readonly: true` enforces a read-only barrier, and every `pg.<group>.<method>()` call re-verifies OAuth scopes and active `--tool-filter` rules
- **Hard timeouts & RPC quotas** — unconditional `isolate.dispose()` teardown on wall-clock timeout, plus `200`-call RPC and hardcoded `100 KB` default result caps
- **Full API access** — enabled tool groups are exposed via `pg.*` (e.g., `pg.core.readQuery()`, `pg.jsonb.extract()`)

### ⚡ Code Mode Only (Maximum Token Savings)

If you control your own setup, you can run with **only Code Mode enabled** — a single tool (`--tool-filter codemode`, or `all` / meta-groups when pairing direct tools with `pg.*`):

```json
{
  "mcpServers": {
    "postgres-mcp": {
      "command": "node",
      "args": [
        "/path/to/postgres-mcp/dist/cli.js",
        "--transport",
        "stdio",
        "--tool-filter",
        "codemode"
      ],
      "env": {
        "POSTGRES_URL": "postgres://user:password@localhost:5432/database"
      }
    }
  }
}
```

This exposes just `pg_execute_code`. The agent writes JavaScript against the typed `pg.*` SDK — composing queries, chaining operations across tool groups, and returning exactly the data it needs — in one execution. This mirrors the [Code Mode pattern](https://blog.cloudflare.com/code-mode-mcp/) pioneered by Cloudflare: fixed token cost regardless of how many capabilities exist.

> [!TIP]
> **Maximize Token Savings:** Instruct your AI agent to prefer Code Mode over individual tool calls:
>
> _"When using postgres-mcp, prefer `pg_execute_code` (Code Mode) for multi-step database operations to minimize token usage."_

## Development
See **[From Source](#from-source)** above for setup. After cloning:

```bash
pnpm run lint && pnpm run typecheck  # Run checks (src/ + scripts/)
pnpm run bench                       # Run performance benchmarks
pnpm run bench:record                # Record sequential baseline to docs/benchmarks.jsonl
node dist/cli.js list-tools [--filter <filter>] [--group <group>] [--json] # List available tools
node dist/cli.js info [--json]       # Show server metadata & capabilities
node dist/cli.js --dump-config       # Inspect redacted effective configuration
```

### Benchmarks

Run `pnpm run bench` to execute the performance benchmark suite (12 files, 160 scenarios) powered by [Vitest Bench](https://vitest.dev/guide/features.html#benchmarking), or `pnpm run bench:verbose` for detailed table output. Use `pnpm run bench:record -- --note "<label>"` to run sequentially (`--no-file-parallelism`), append a compact JSON summary to `docs/benchmarks.jsonl`, print any `>= 10%` shifts vs the previous recorded run, and auto-commit `docs/benchmarks.jsonl` (pass `--no-commit` to skip committing).

**Performance Highlights** (Node.js 26, Windows 11, idle baseline `e4c3486`, recorded in `b04986ba`):

| Area                        | Benchmark                                        | Throughput     |
| --------------------------- | ------------------------------------------------ | -------------- |
| **Tool Dispatch**           | `realRegistry.get()` single tool lookup          | ~10.2M ops/sec |
| **WHERE Validation**        | `validateWhereClause(simple)` (O(N) lexer)       | ~1.62M ops/sec |
| **Identifier Sanitization** | `validateIdentifier()`                           | ~7.3M ops/sec  |
| **Auth — Token Extraction** | `extractBearerToken(valid)`                      | ~4.0M ops/sec  |
| **Auth — Scope Checking**   | `hasScope("read")`                               | ~9.6M ops/sec  |
| **Rate Limiting**           | `checkRateLimit(trusted proxy hit)` (HTTP)       | ~421K ops/sec  |
| **Logger**                  | `logger.debug` (filtered — no-op path)           | ~9.7M ops/sec  |
| **Prompt Discovery**        | `pg_tool_index` (memoized, 260 tools; baseline `e4c3486`) | ~3.13M ops/sec |
| **Schema Parsing**          | `MigrationInitSchema.parse()`                    | ~8.1M ops/sec  |
| **Metadata Cache**          | `getCached()` hit + miss                         | ~6.9M ops/sec  |
| **Sandbox Pool Init**       | `SandboxPool` init (`minInstances=2`, V8 isolate)| ~515 ops/sec   |

> Full benchmark results and methodology are available on the [Performance wiki page](https://github.com/neverinfamous/postgres-mcp/wiki/Performance).

## 🔗 Database Connection Scenarios

| Scenario                       | Host to Use                           | Example Connection String                         |
| ------------------------------ | ------------------------------------- | ------------------------------------------------- |
| **PostgreSQL on host machine** | `localhost` or `host.docker.internal` | `postgres://user:pass@localhost:5432/db`          |
| **PostgreSQL in Docker**       | Container name or network             | `postgres://user:pass@postgres-container:5432/db` |
| **Remote/Cloud PostgreSQL**    | Hostname or IP                        | `postgres://user:pass@db.example.com:5432/db`     |

| Provider           | Example Hostname                                 |
| ------------------ | ------------------------------------------------ |
| AWS RDS PostgreSQL | `your-instance.xxxx.us-east-1.rds.amazonaws.com` |
| Google Cloud SQL   | `project:region:instance` (via Cloud SQL Proxy)  |
| Azure PostgreSQL   | `your-server.postgres.database.azure.com`        |
| Supabase           | `db.xxxx.supabase.co`                            |
| Neon               | `ep-xxx.us-east-1.aws.neon.tech`                 |

## 🛠️ Tool Filtering

> [!IMPORTANT]
> All **13 workload meta-groups** and **blacklist filters** (e.g., `-vector,-postgis`) include **Code Mode** (`pg_execute_code`) automatically. **Raw group whitelists** (e.g., `--tool-filter core`) do **not** auto-inject `codemode` — append `,codemode` explicitly (`--tool-filter core,codemode`) when combining raw group whitelists with Code Mode. To exclude Code Mode from a meta-group or blacklist filter, append `-codemode` (e.g., `--tool-filter starter,-codemode`).

> **💡 Code Mode** (`--tool-filter codemode`) exposes `pg_execute_code` inside a single-use `isolated-vm` V8 isolate sandbox with up to 90% token savings (note: inner `pg.*` calls respect the active `--tool-filter`). Requires the `admin` (or `full`) OAuth scope when OAuth 2.1 is enabled.

**📖 [See Full Tool Filtering Guide →](https://github.com/neverinfamous/postgres-mcp/wiki/Tool-Filtering)**

### Workload Meta-Groups (13 Shortcuts, All `<= 70` Tools) & Built-in Presets

| Meta-Group / Preset | Tools | Included Groups / Scope                                                |
| ------------------- | ----- | ---------------------------------------------------------------------- |
| `starter`           | 65    | `core, transactions, jsonb, schema, codemode`                          |
| `essential`         | 33    | `core, transactions, codemode`                                         |
| `dev-power`         | 64    | `core, schema, transactions, text, introspection, codemode`            |
| `dev-analytics`     | 68    | `core, stats, performance, codemode`                                   |
| `ai-data`           | 67    | `core, jsonb, docstore, text, codemode`                                |
| `ai-vector`         | 54    | `core, vector, text, codemode`                                         |
| `ai-spatial`        | 48    | `core, postgis, transactions, codemode`                                |
| `dba-monitor`       | 65    | `core, monitoring, performance, kcache, codemode`                      |
| `dba-manage`        | 64    | `core, admin, backup, partitioning, cron, codemode`                    |
| `dba-secure`        | 55    | `core, security, roles, pgcrypto, codemode`                            |
| `dba-schema`        | 59    | `core, schema, introspection, migration, partman, codemode`            |
| `extensions`        | 62    | `vector, postgis, kcache, citext, ltree, pgcrypto, codemode`           |
| `ecosystem`         | 39    | `pgbouncer, patroni, pgbackrest, replication, codemode`                |
| `readonly`          | 190   | Built-in preset: all read-scoped tools across every group              |
| `all`               | 320   | Built-in preset: all 320 tools across all 29 groups                    |

### What Can You Filter?

The `--tool-filter` argument accepts **presets**, **meta-groups**, **raw groups**, or **tool names** — mix and match freely:

| Filter Pattern | Example                        | Description                                       |
| -------------- | ------------------------------ | ------------------------------------------------- |
| Meta-group     | `starter` or `dba-monitor`     | Curated workload bundle (includes `codemode`)     |
| Raw groups     | `core,jsonb,transactions`      | Exact group whitelist (add `,codemode` if needed) |
| Tool names     | `pg_read_query,pg_explain`     | Custom tool selection                             |
| Group + Tool   | `core,+pg_stat_statements`     | Extend a group                                    |
| Group - Tool   | `starter,-pg_drop_table`       | Remove specific tools                             |

### Tool Groups (29 Available — 320 Tools Total)

| Group           | Tools | Description                                                                              |
| --------------- | ----- | ---------------------------------------------------------------------------------------- |
| `codemode`      | 1     | Code Mode (`pg_execute_code` — `isolated-vm` V8 isolate) 🌟 **Recommended**              |
| `core`          | 24    | Read/write queries (cursor/streaming), tables, indexes, convenience & 4 OCC tools        |
| `transactions`  | 8     | BEGIN, COMMIT, ROLLBACK, savepoints, atomic batch execute, status                        |
| `jsonb`         | 20    | JSONB manipulation, SQL/JSON path queries, indexing, security scan, pretty-print         |
| `text`          | 13    | Full-text search (sanitized, paginated, optional `includeFacets`), trigram, fuzzy match  |
| `performance`   | 24    | EXPLAIN, query analysis, HypoPG recommendations, diagnostics, anomaly detection          |
| `admin`         | 13    | VACUUM, ANALYZE, REINDEX, insights, `pg_server_config`, `pg_audit_search` (`SystemDb`)   |
| `monitoring`    | 9     | Database sizes, connections, settings, capacity planning, `pg_system_health`             |
| `replication`   | 7     | Physical & logical replication status, lag, slots, WAL, and WAL receiver                 |
| `backup`        | 12    | pg_dump, COPY, restore validation, pre-mutation audit snapshots & semantic diffs         |
| `schema`        | 12    | Schemas, views, sequences, functions, triggers, constraints                              |
| `introspection` | 6     | Dependency graphs, topological sort, cascade simulation, schema snapshots, risk checks   |
| `migration`     | 6     | Schema migration tracking, atomic apply, rollback, and SHA-256 history                   |
| `partitioning`  | 6     | Native RANGE, LIST, and HASH partition management                                        |
| `stats`         | 19    | Descriptive stats, regression, time series, window functions, outlier detection          |
| `vector`        | 16    | pgvector (AI/ML similarity search, HNSW/IVFFlat, hybrid search, clustering)              |
| `postgis`       | 15    | PostGIS (geospatial queries, spatial indexes, transforms, DBSCAN/K-Means clustering)     |
| `cron`          | 8     | pg_cron (job scheduling, cross-DB jobs, execution history)                               |
| `partman`       | 10    | pg_partman (automated partition lifecycle, retention, health analysis)                   |
| `kcache`        | 7     | pg_stat_kcache (OS-level CPU and filesystem I/O metrics)                                 |
| `citext`        | 6     | citext (case-insensitive text columns and schema advisor)                                |
| `ltree`         | 8     | ltree (hierarchical tree label queries and GiST indexing)                                |
| `pgcrypto`      | 9     | pgcrypto (hashing, HMAC, PGP encryption, UUIDs, salts)                                   |
| `security`      | 9     | Security auditing, SSL/TLS, `pg_hba` firewall rules, PII masking, privilege analysis     |
| `roles`         | 12    | Role lifecycle, privileges, memberships, isolated `SET LOCAL ROLE`, RLS policies         |
| `docstore`      | 9     | JSONB document collections (NoSQL-style CRUD and expression indexing)                    |
| `pgbouncer`     | 11    | Opt-in PgBouncer admin console inspection & graceful pool control (`RELOAD`/`PAUSE`)     |
| `patroni`       | 10    | Opt-in Patroni HA REST API status, health, switchover, failover & maintenance mode       |
| `pgbackrest`    | 10    | Opt-in pgBackRest CLI backup inventory, check, verify, expire & guarded PITR restore     |

### Syntax Reference

| Prefix   | Target | Example          | Effect                                      |
| -------- | ------ | ---------------- | ------------------------------------------- |
| _(none)_ | Group  | `core`           | **Whitelist Mode:** Enable ONLY this group  |
| _(none)_ | Tool   | `pg_read_query`  | **Whitelist Mode:** Enable ONLY this tool   |
| `+`      | Group  | `+vector`        | Add tools from this group to current set    |
| `-`      | Group  | `-admin`         | Remove tools in this group from current set |
| `+`      | Tool   | `+pg_explain`    | Add one specific tool                       |
| `-`      | Tool   | `-pg_drop_table` | Remove one specific tool                    |

## 🌐 Streamable HTTP Transport (Remote Access)

For remote access, web-based clients, or HTTP-compatible MCP hosts, use Streamable HTTP (`--transport http`). HTTP transport requires `--allowed-io-roots` (`ALLOWED_IO_ROOTS`), and binding to a non-loopback address (`0.0.0.0`) requires authentication (`--oauth-enabled` or `--auth-token`) unless `--allow-unauthenticated-network` is explicitly passed:

```bash
node dist/cli.js \
  --transport http \
  --port 3000 \
  --allowed-io-roots /var/lib/postgres-mcp-audit \
  --auth-token my-secret \
  --postgres "postgres://user:pass@localhost:5432/db"
```

**Docker:**

```bash
docker run --rm -p 3000:3000 \
  -e POSTGRES_URL=postgres://user:pass@host.docker.internal:5432/db \
  -e ALLOWED_IO_ROOTS=/var/lib/postgres-mcp-audit \
  -e MCP_HOST=0.0.0.0 \
  -e MCP_AUTH_TOKEN=my-secret \
  writenotenow/postgres-mcp:latest \
  --transport http --port 3000
```

### Streamable HTTP (`MCP 2025-11-25`)

Single `/mcp` endpoint supporting stateful session management and serverless stateless execution (legacy `/sse` and `/messages` transports are retired):

| Method   | Endpoint | Purpose                                          |
| -------- | -------- | ------------------------------------------------ |
| `POST`   | `/mcp`   | JSON-RPC requests (initialize, tools/list, etc.) |
| `GET`    | `/mcp`   | SSE stream for server notifications              |
| `DELETE` | `/mcp`   | Session termination                              |

Stateful sessions use the `Mcp-Session-Id` header and are managed by `StreamableSessionManager`: principal-bound (returning `403` on cross-principal reuse), isolated per session, capped at `1,000` global / `50` per-principal sessions, and swept every minute with a **30-minute idle timeout**, **24-hour absolute TTL**, and in-flight request reference counting.

### Stateless Mode

For serverless or horizontal load-balanced deployments where sticky sessions are not needed:

```bash
node dist/cli.js \
  --transport http --port 3000 --stateless \
  --allowed-io-roots /var/lib/postgres-mcp-audit --auth-token my-secret \
  --postgres "postgres://user:pass@localhost:5432/db"
```

In stateless mode: each `POST /mcp` creates an isolated single-request transport, `GET /mcp` returns `405`, and `DELETE /mcp` returns `204`.

### Utility & Metadata Endpoints

| Method | Endpoint                                | Purpose                                                                                   |
| ------ | --------------------------------------- | ----------------------------------------------------------------------------------------- |
| `GET`  | `/health`                               | Health check (bypasses rate limiting, always available for container probes)              |
| `GET`  | `/.well-known/oauth-protected-resource` | RFC 9728 OAuth 2.1 Protected Resource Metadata (when `--oauth-enabled` is active)         |
| `GET`  | `/metrics`                              | Prometheus text exposition endpoint (when `--metrics-export prometheus` is enabled)       |

## 🔐 Authentication

postgres-mcp supports two authentication mechanisms for HTTP transport:

### Simple Bearer Token (`--auth-token`)

Lightweight constant-time SHA-256 bearer authentication for development or single-tenant deployments:

```bash
node dist/cli.js --transport http --port 3000 --allowed-io-roots /var/lib/postgres-mcp-audit --auth-token my-secret --postgres "postgres://..."

# Or via environment variable
export MCP_AUTH_TOKEN=my-secret
export ALLOWED_IO_ROOTS=/var/lib/postgres-mcp-audit
node dist/cli.js --transport http --port 3000 --postgres "postgres://..."
```

Clients must include `Authorization: Bearer my-secret` on protected requests (`/health` and `/` are exempt). Unauthenticated requests receive `401` with `WWW-Authenticate: Bearer` headers per RFC 6750.

### OAuth 2.1 (Enterprise)

Full OAuth 2.1 with RFC 9728/8414 compliance for production multi-tenant deployments:

```bash
node dist/cli.js \
  --transport http \
  --port 3000 \
  --allowed-io-roots /var/lib/postgres-mcp-audit \
  --postgres "postgres://user:pass@localhost:5432/db" \
  --oauth-enabled \
  --oauth-issuer http://localhost:8080/realms/postgres-mcp \
  --oauth-audience postgres-mcp-client
```

> **Additional flags:** `--oauth-jwks-uri <url>` (auto-discovered via RFC 8414 if omitted), `--oauth-clock-tolerance <seconds>` (default: 60), and optional `OAUTH_RESOURCE_URI`. When `--oauth-enabled` / `OAUTH_ENABLED=true` is set, startup fails closed if `issuer`, `audience`, or a reachable `jwksUri` is missing. Outbound discovery and JWKS fetches enforce HTTPS + DNS-pinned SSRF protection (plaintext `http://localhost:...` is allowed automatically for local development), validate JWT `typ` (`jwt`, `at+jwt`, `application/at+jwt`) and finite `exp`, and support `sub`-less `client_credentials` tokens via `client_id` fallback.

### OAuth Scopes

Access control is managed through OAuth scopes:

| Scope                    | Access Level                        |
| ------------------------ | ----------------------------------- |
| `read`                   | Read-only queries (SELECT, EXPLAIN) |
| `write`                  | Read + write operations             |
| `admin`                  | Full administrative access          |
| `full`                   | Grants all access                   |
| `db:{name}`              | Access to specific database         |
| `schema:{name}`          | Access to specific schema           |
| `table:{schema}:{table}` | Access to specific table            |

### RFC Compliance

This implementation follows:

- **RFC 9728** — OAuth 2.1 Protected Resource Metadata
- **RFC 8414** — OAuth 2.1 Authorization Server Metadata
- **RFC 7591** — OAuth 2.1 Dynamic Client Registration

The server exposes metadata at `/.well-known/oauth-protected-resource`.

> **Note for Keycloak users:** Add an **Audience mapper** to your client (Client → Client scopes → dedicated scope → Add mapper → Audience) to include the correct `aud` claim in tokens. Reviewed against Keycloak 26.8.4; in dev mode on Keycloak 26.6+ use `--http-host=0.0.0.0` if running in a container. For a turnkey local Keycloak 26.8.4 Compose stack, see [`examples/oauth-keycloak/`](examples/oauth-keycloak/README.md).

> [!NOTE]
> **Per-tool scope enforcement:** Scopes are enforced at the tool level — each tool group maps to a required scope (`read`, `write`, or `admin`). When OAuth is enabled, every tool invocation checks the calling token's scopes before execution. When OAuth is not configured, scope checks are skipped entirely.

For non-loopback HTTP deployments (`0.0.0.0`), always pair the server with `--oauth-enabled` or `--auth-token`:

> [!WARNING]
> **HTTP without authentication:** Loopback `--transport http` (`127.0.0.1`) runs without authentication if neither OAuth nor `--auth-token` is set, whereas non-loopback binds (`0.0.0.0`) fail closed unless `--oauth-enabled`, `--auth-token`, or `--allow-unauthenticated-network` is provided. Always enable authentication for network HTTP deployments. See [SECURITY.md](SECURITY.md) for details.

> **Priority:** When both `--auth-token` and `--oauth-enabled` are set, OAuth 2.1 takes precedence.

## 🔧 Configuration

### Environment Variables

| Variable                           | Default     | Description                                                                                 | CLI Flag                           |
| ---------------------------------- | ----------- | ------------------------------------------------------------------------------------------- | ---------------------------------- |
| `MCP_CONFIG_FILE`                  | —           | YAML (`.yaml`/`.yml`) or JSON (`.json`) configuration file path                             | `--config`                         |
| `POSTGRES_HOST`                    | `localhost` | Database host                                                                               | `--host`                           |
| `POSTGRES_PORT`                    | `5432`      | Database port                                                                               | `--pg-port`                        |
| `POSTGRES_USER`                    | `postgres`  | Database username                                                                           | `--user`                           |
| `POSTGRES_PASSWORD`                | _(empty)_   | Database password                                                                           | `--password`                       |
| `POSTGRES_DATABASE`                | `postgres`  | Database name                                                                               | `--database`                       |
| `POSTGRES_URL`                     | —           | Connection string (overrides the individual `PG*` / `POSTGRES_*` vars; `--postgres` and explicit connection flags win) | `--postgres`                       |
| `MCP_TRANSPORT`                    | `stdio`     | Transport type: `stdio`, `http`                                                             | `--transport`                      |
| `MCP_HOST`                         | `127.0.0.1` | Server bind host for `http` transport (`0.0.0.0` for containers; `stdio` stays on `127.0.0.1` unless `--server-host` is explicit) | `--server-host`                    |
| `PORT`                             | `3000`      | HTTP port for `http` transport                                                              | `--port`                           |
| `ALLOWED_IO_ROOTS`                 | —           | Comma-separated/JSON absolute directory roots for host file I/O (required for `http`)       | `--allowed-io-roots`               |
| `MCP_ALLOWED_HOSTS`                | —           | Comma-separated allowed `Host` header hostnames for HTTP transport (also `ALLOWED_HOSTS`)   | `--allowed-hosts`                  |
| `MCP_ALLOW_UNAUTHENTICATED_NETWORK`| `false`     | Permit non-loopback HTTP (without OAuth or `MCP_AUTH_TOKEN`) or stdio `/metrics` (without `MCP_AUTH_TOKEN`) bind | `--allow-unauthenticated-network`  |
| `ALLOW_COPY_PROGRAM`               | `false`     | Permit PostgreSQL `COPY ... TO/FROM PROGRAM` statements                                     | `--allow-copy-program`             |
| `MCP_AUTH_TOKEN`                   | —           | Simple bearer token for HTTP (and stdio `/metrics`) auth                                    | `--auth-token`                     |
| `LOG_LEVEL`                        | `info`      | RFC 5424 level: `debug`, `info`, `notice`, `warning`, `error`, `critical`, `alert`, `emergency` | `--log-level`                  |
| `METADATA_CACHE_TTL_MS`            | `30000`     | Schema cache TTL (ms)                                                                       | —                                  |
| `POSTGRES_TOOL_FILTER`             | —           | Tool filter preset, meta-group, or +/- rules (also `MCP_TOOL_FILTER`)                       | `--tool-filter`                    |
| `MCP_RATE_LIMIT_MAX`               | `100`       | Rate limit per IP per 1-minute (`60000` ms) window                                          | —                                  |
| `MCP_REQUEST_TIMEOUT`              | `120000`    | HTTP request timeout (ms, 120s) for Slowloris protection                                    | —                                  |
| `MCP_HEADERS_TIMEOUT`              | `66000`     | HTTP headers timeout (ms, 66s)                                                              | —                                  |
| `TRUST_PROXY`                      | `false`     | Trust `X-Forwarded-For` for client IP                                                       | `--trust-proxy`                    |
| `TRUST_PROXY_HOPS`                 | —           | Trusted reverse-proxy hop count (`1`–`100`) for right-to-left `X-Forwarded-For` clamping    | `--trust-proxy-hops`               |
| `MCP_ENABLE_HSTS`                  | `false`     | Enable `Strict-Transport-Security` header on HTTP responses                                 | `--enable-hsts`                    |
| `OAUTH_ENABLED`                    | `false`     | Enable OAuth 2.1 authentication                                                             | `--oauth-enabled`                  |
| `OAUTH_ISSUER`                     | —           | Authorization server URL                                                                    | `--oauth-issuer`                   |
| `OAUTH_AUDIENCE`                   | —           | Expected token audience                                                                     | `--oauth-audience`                 |
| `OAUTH_JWKS_URI`                   | _(auto)_    | JWKS URI (auto-discovered from issuer)                                                      | `--oauth-jwks-uri`                 |
| `OAUTH_RESOURCE_URI`               | —           | Public RFC 9728 protected resource identifier URI                                           | `--oauth-resource-uri`             |
| `OAUTH_CLOCK_TOLERANCE`            | `60`        | Clock tolerance in seconds                                                                  | `--oauth-clock-tolerance`          |
| `MCP_OPENTELEMETRY`                | `false`     | Enable MCP SDK OpenTelemetry spans, metrics, and `_meta` trace propagation                  | `--opentelemetry`                  |
| `MCP_METRICS_EXPORT`               | —           | Expose Prometheus `/metrics` endpoint (`prometheus` or `true`)                              | `--metrics-export`                 |
| `MCP_METRICS_PORT`                 | `9464`      | Standalone Prometheus `/metrics` port in `stdio` mode (binds to `127.0.0.1` or `--server-host`) | `--metrics-port`                   |
| `AUDIT_LOG_PATH`                   | —           | Audit log file path (`stderr` for container logs; `audit.jsonl` → `audit.sqlite`, otherwise `<path>.sqlite` `SystemDb`) | `--audit-log`                      |
| `AUDIT_READ_PATH`                  | —           | Separate read-only JSONL audit path for Split-Path exporter delta ingestion                 | `--audit-read-path`                |
| `AUDIT_REDACT`                     | `false`     | Omit tool arguments from audit entries                                                      | `--audit-redact`                   |
| `AUDIT_BACKUP`                     | `false`     | Enable pre-mutation DDL snapshots                                                           | `--audit-backup`                   |
| `AUDIT_BACKUP_DATA`                | `false`     | Include sample data rows in snapshots                                                       | `--audit-backup-data`              |
| `AUDIT_BACKUP_MAX_AGE`             | `30`        | Maximum snapshot age in days                                                                | `--audit-backup-max-age`           |
| `AUDIT_BACKUP_MAX_COUNT`           | `1000`      | Maximum number of snapshots to retain                                                       | `--audit-backup-max-count`         |
| `AUDIT_BACKUP_MAX_DATA_SIZE`       | `52428800`  | Maximum table size for data capture (bytes)                                                 | `--audit-backup-max-data-size`     |
| `AUDIT_READS`                      | `false`     | Log read-scoped tool calls (compact entries)                                                | `--audit-reads`                    |
| `AUDIT_LOG_MAX_SIZE`               | `10485760`  | Max log file size before rotation (bytes). Keeps up to 5 files.                             | `--audit-log-max-size`             |
| `PG_TRANSACTION_IDLE_TIMEOUT_MS`   | `300000`    | Idle timeout in ms before automatic rollback of inactive explicit transactions              | —                                  |

**Opt-In Ecosystem Integrations (PgBouncer, Patroni, pgBackRest):**

| Variable                     | Default      | Description                                                                        | CLI Flag                         |
| ---------------------------- | ------------ | ---------------------------------------------------------------------------------- | -------------------------------- |
| `PGBOUNCER_URL`              | —            | PgBouncer admin connection URL (virtual `pgbouncer` DB; explicit `--pgbouncer` / connection flags override) | `--pgbouncer`                    |
| `PGBOUNCER_HOST`             | —            | PgBouncer admin host (enables `pgbouncer` group when set)                          | `--pgbouncer-host`               |
| `PGBOUNCER_PORT`             | `6432`       | PgBouncer port                                                                     | `--pgbouncer-port`               |
| `PGBOUNCER_USER`             | `pgbouncer`  | PgBouncer admin username                                                           | `--pgbouncer-user`               |
| `PGBOUNCER_PASSWORD`         | —            | PgBouncer admin password                                                           | `--pgbouncer-password`           |
| `PGBOUNCER_DATABASE`         | `pgbouncer`  | PgBouncer virtual admin database name                                              | `--pgbouncer-database`           |
| `PGBOUNCER_SSL`              | `false`      | Enable TLS (`rejectUnauthorized: true`) for PgBouncer                              | `--pgbouncer-ssl`                |
| `PGBOUNCER_TIMEOUT_MS`       | `5000`       | PgBouncer connect/query timeout (ms, `1000–60000`)                                 | `--pgbouncer-timeout`            |
| `PATRONI_URL` / `PATRONI_URLS` | —          | Single or comma-separated Patroni REST API base URLs                               | `--patroni-url` / `--patroni-urls` |
| `PATRONI_AUTH_TOKEN`         | —            | Patroni REST API Bearer token                                                      | `--patroni-auth-token`           |
| `PATRONI_USERNAME` / `PATRONI_PASSWORD` | — | Patroni HTTP Basic credentials                                                     | `--patroni-username` / `--patroni-password` |
| `PATRONI_TLS_CA_FILE` / `PATRONI_TLS_CERT_FILE` / `PATRONI_TLS_KEY_FILE` | — | mTLS PEM files (read at startup via `O_NOFOLLOW`) | `--patroni-tls-ca` / `--patroni-tls-cert` / `--patroni-tls-key` |
| `PATRONI_ALLOW_HTTP`         | `false`      | Allow plaintext HTTP for non-loopback Patroni endpoints                            | `--patroni-allow-http`           |
| `PATRONI_ALLOW_PRIVATE_IPS`  | `false`      | Allow RFC1918/ULA cluster IPs (metadata/link-local always blocked)                 | `--patroni-allow-private-ips`    |
| `PATRONI_TIMEOUT_MS`         | `10000`      | Patroni HTTP request timeout (ms, `1000–60000`)                                    | `--patroni-timeout`              |
| `PGBACKREST_PATH`            | `pgbackrest` | Path to pgBackRest binary (`shell: false`)                                         | `--pgbackrest-path`              |
| `PGBACKREST_CONFIG`          | —            | Path to `pgbackrest.conf`                                                          | `--pgbackrest-config`            |
| `PGBACKREST_STANZA`          | —            | Default pgBackRest stanza name                                                     | `--pgbackrest-stanza`            |
| `PGBACKREST_REPO_PATH`       | —            | Repository path override (`--repo1-path`)                                          | `--pgbackrest-repo-path`         |
| `PGBACKREST_DOCKER_CONTAINER`| —            | Optional container name for Docker/WSL2 `pgbackrest` exec bridge                   | `--pgbackrest-docker-container`  |
| `PGBACKREST_DOCKER_USER`     | —            | Optional Docker exec user (`-u`, e.g., `postgres`); requires `--pgbackrest-docker-container` | `--pgbackrest-docker-user`       |
| `PGBACKREST_TIMEOUT_MS`      | `60000`      | pgBackRest CLI timeout (ms, `1000–600000`)                                         | `--pgbackrest-timeout`           |
| `ALLOW_PGBACKREST_RESTORE`   | `false`      | Permit live `pg_backrest_restore` (requires `confirm: true` + `ALLOWED_IO_ROOTS`)  | `--allow-pgbackrest-restore`     |

Example `mcpServers` snippet enabling opt-in ecosystem integrations alongside `--tool-filter codemode` (or use `--tool-filter ecosystem` for the 39 direct HA/ecosystem tools):

```json
{
  "mcpServers": {
    "postgres-mcp": {
      "command": "node",
      "args": ["/path/to/postgres-mcp/dist/cli.js", "--transport", "stdio", "--tool-filter", "codemode"],
      "env": {
        "POSTGRES_URL": "postgresql://postgres:your_password@127.0.0.1:5432/postgres",
        "PGBOUNCER_URL": "postgresql://postgres:your_password@127.0.0.1:6432/pgbouncer",
        "PATRONI_URL": "https://patroni-1.internal:8008",
        "PATRONI_ALLOW_PRIVATE_IPS": "true",
        "PGBACKREST_STANZA": "main"
      }
    }
  }
}
```

> **Aliases:** `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` (and `HOST` for `MCP_HOST`) are also supported.

> **Pool Tuning for IAM Auth:** For cloud-managed databases with IAM authentication (e.g., AWS RDS, Google Cloud SQL), use `--pool-max` to control pool size.

### CLI Reference

> **Opt-In Ecosystem CLI Flags:** See the [Opt-In Ecosystem Integrations](#environment-variables) table directly above for `--pgbouncer*`, `--patroni*`, and `--pgbackrest*` flags.

| Flag                                   | Description                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--config <path>`                      | Load configuration from a YAML (`.yaml`/`.yml`) or JSON (`.json`) file                                                                            |
| `--dump-config`                        | Print effective secret-redacted configuration as JSON and exit                                                                                    |
| `--postgres <url>`                     | Connection string (cannot be combined with `--host`, `--pg-port`, `--user`, `--password`, or `--database`; `--ssl` and `--pool-max` remain allowed) |
| `--host <host>`                        | PostgreSQL host (default: `localhost`)                                                                                                            |
| `--pg-port <port>`                     | PostgreSQL port (default: `5432`)                                                                                                                 |
| `--user <user>`                        | Username                                                                                                                                          |
| `--password <pw>`                      | Password (prefer `PGPASSWORD`)                                                                                                                    |
| `--database <db>`                      | Database name                                                                                                                                     |
| `--ssl`                                | Enable SSL                                                                                                                                        |
| `--pool-max <n>`                       | Max pool connections (default: `10`)                                                                                                              |
| `-t, --transport <type>`               | `stdio` \| `http` (default: `stdio`)                                                                                                              |
| `-p, --port <n>`                       | HTTP port (default: `3000`)                                                                                                                       |
| `--server-host <host>`                 | Server bind host for HTTP and stdio `/metrics` (default: `127.0.0.1`)                                                                             |
| `--allowed-io-roots <roots>`           | Allowed absolute directory roots for host file I/O (required for `--transport http`)                                                              |
| `--allowed-hosts <hosts>`              | Comma-separated allowed `Host` header hostnames for HTTP transport                                                                                |
| `--allow-unauthenticated-network`      | Permit non-loopback HTTP (without OAuth or `--auth-token`) or stdio `/metrics` (without `--auth-token`) bind                                      |
| `--allow-copy-program`                 | Permit PostgreSQL `COPY ... TO/FROM PROGRAM` statements (disabled by default)                                                                     |
| `--auth-token <token>`                 | Simple bearer token for HTTP (and stdio `/metrics`) authentication                                                                                |
| `--stateless`                          | Stateless HTTP mode (no sessions, no SSE)                                                                                                         |
| `--enable-hsts`                        | Enable HSTS header for HTTP transport                                                                                                             |
| `--tool-filter <filter>`               | Tool filter preset, meta-group, or group/tool rules                                                                                               |
| `--log-level <level>`                  | RFC 5424 log verbosity (`debug`..`emergency`, default: `info`)                                                                                    |
| `--opentelemetry`                      | Enable MCP SDK OpenTelemetry spans, metrics, and `_meta` trace propagation                                                                        |
| `--metrics-export [format]`            | Expose Prometheus `/metrics` endpoint (`prometheus`)                                                                                              |
| `--metrics-port <port>`                | Standalone Prometheus HTTP port in `stdio` mode (default: `9464`)                                                                                 |
| `-o, --oauth-enabled`                  | Enable OAuth 2.1                                                                                                                                  |
| `--oauth-issuer <url>`                 | Authorization server URL (issuer)                                                                                                                 |
| `--oauth-audience <aud>`               | Expected token audience                                                                                                                           |
| `--oauth-jwks-uri <url>`               | JWKS URI (auto-discovered from issuer if omitted)                                                                                                 |
| `--oauth-resource-uri <url>`           | Public RFC 9728 protected resource identifier URI                                                                                                 |
| `--oauth-clock-tolerance <seconds>`    | Clock tolerance in seconds (default: `60`)                                                                                                        |
| `--trust-proxy`                        | Trust reverse proxy headers                                                                                                                       |
| `--trust-proxy-hops <hops>`            | Trusted reverse-proxy hop count (`1`–`100`) for `X-Forwarded-For` clamping                                                                        |
| `--audit-log <path>`                   | Enable JSONL audit trail + `SystemDb` sidecar (`stderr` for container logs)                                                                       |
| `--audit-read-path <path>`             | Override read-only JSONL audit tail path (Split-Path `:ro` exporter mounts)                                                                       |
| `--audit-redact`                       | Omit tool arguments from audit entries                                                                                                            |
| `--audit-backup`                       | Enable pre-mutation DDL snapshots                                                                                                                 |
| `--audit-backup-data`                  | Include sample data rows in snapshots                                                                                                             |
| `--audit-backup-max-age <days>`        | Maximum snapshot age in days (default: `30`)                                                                                                      |
| `--audit-backup-max-count <count>`     | Maximum number of snapshots to retain (default: `1000`)                                                                                           |
| `--audit-backup-max-data-size <bytes>` | Maximum table size for data capture (default: `52428800`)                                                                                         |
| `--audit-reads`                        | Log read-scoped tool calls (compact entries)                                                                                                      |
| `--audit-log-max-size <bytes>`         | Max log file size before rotation (default: 10MB). System retains up to 5 rotated historical archives before oldest deletion (`.1` through `.5`). |
| `-h, --help`                           | Print CLI help and exit                                                                                                                           |
| `-V, --version`                        | Print package version and exit                                                                                                                    |

## 🤖 AI-Powered Prompts

Prompts provide step-by-step guidance for complex database tasks. Instead of figuring out which tools to use and in what order, simply invoke a prompt and follow its workflow — great for learning PostgreSQL best practices or automating repetitive DBA tasks.

This server includes **25 intelligent prompts** for guided workflows:

| Prompt                     | Description                                        | Required Groups               |
| -------------------------- | -------------------------------------------------- | ----------------------------- |
| `pg_query_builder`         | Construct queries with CTEs and window functions   | core                          |
| `pg_schema_design`         | Design schemas with constraints and indexes        | core                          |
| `pg_performance_analysis`  | Analyze queries with EXPLAIN and optimization      | core, performance             |
| `pg_migration`             | Generate migration scripts with rollback support   | core                          |
| `pg_tool_index`            | Lazy hydration - compact index of all tools        | —                             |
| `pg_quick_query`           | Quick SQL query guidance for common operations     | core                          |
| `pg_quick_schema`          | Quick reference for exploring database schema      | core                          |
| `pg_database_health_check` | Comprehensive database health assessment           | core, performance, monitoring |
| `pg_backup_strategy`       | Enterprise backup planning with RTO/RPO            | core, monitoring, backup      |
| `pg_index_tuning`          | Index analysis and optimization workflow           | core, performance             |
| `pg_extension_setup`       | Extension installation and configuration guide     | core                          |
| `pg_setup_pgvector`        | Complete pgvector setup for semantic search        | core, vector                  |
| `pg_setup_postgis`         | Complete PostGIS setup for geospatial operations   | core, postgis                 |
| `pg_setup_pgcron`          | Complete pg_cron setup for job scheduling          | core, cron                    |
| `pg_setup_partman`         | Complete pg_partman setup for partition management | core, partman                 |
| `pg_setup_kcache`          | Complete pg_stat_kcache setup for OS monitoring    | core, kcache                  |
| `pg_setup_citext`          | Complete citext setup for case-insensitive text    | core, citext                  |
| `pg_setup_ltree`           | Complete ltree setup for hierarchical data         | core, ltree                   |
| `pg_setup_pgcrypto`        | Complete pgcrypto setup for cryptographic funcs    | core, pgcrypto                |
| `pg_safe_restore_workflow` | 6-step safe restore playbook with `restoreAs`      | backup                        |
| `pg_setup_docstore`        | Complete docstore setup for document collections   | core, docstore                |
| `pg_setup_replication`     | Streaming & logical replication inspection guide   | core, replication             |
| `pg_setup_pgbouncer`       | Opt-in PgBouncer admin console configuration guide | core, pgbouncer               |
| `pg_setup_patroni`         | Opt-in Patroni HA REST API configuration guide     | core, patroni                 |
| `pg_setup_pgbackrest`      | Opt-in pgBackRest CLI backup & PITR setup guide    | core, pgbackrest              |

## 📦 Resources, Templates & Bundled Skills

Resources give agents instant snapshots of database state, runtime metrics, and reference guides with SEP-2549 cache hints.

This server provides **25 static `postgres://` resources**, **2 `ResourceTemplate`s**, **`resources/subscribe`** live notifications, and **3 bundled SEP-2640 `skill://` skills**:

| Resource              | URI                       | Description                                                        |
| --------------------- | ------------------------- | ------------------------------------------------------------------ |
| Schema                | `postgres://schema`       | Full database schema (subscribable)                                |
| Tables                | `postgres://tables`       | Table listing with sizes (subscribable)                            |
| Settings              | `postgres://settings`     | PostgreSQL configuration                                           |
| Statistics            | `postgres://stats`        | Database statistics with stale detection                           |
| Activity              | `postgres://activity`     | Current connections (nonce-fenced peer queries)                    |
| Pool                  | `postgres://pool`         | Connection pool status                                             |
| Capabilities          | `postgres://capabilities` | Server version, extensions, tool categories                        |
| Performance           | `postgres://performance`  | pg_stat_statements query metrics                                   |
| Health                | `postgres://health`       | Comprehensive database health status (subscribable)                |
| Extensions            | `postgres://extensions`   | Extension inventory with recommendations                           |
| Indexes               | `postgres://indexes`      | Index usage with unused detection                                  |
| Replication           | `postgres://replication`  | Replication status and lag monitoring                              |
| Vacuum                | `postgres://vacuum`       | Vacuum stats and wraparound warnings                               |
| Locks                 | `postgres://locks`        | Lock contention detection                                          |
| Cron                  | `postgres://cron`         | pg_cron job status and execution history                           |
| Partman               | `postgres://partman`      | pg_partman partition configuration and health                      |
| Kcache                | `postgres://kcache`       | pg_stat_kcache CPU/I/O metrics summary                             |
| Vector                | `postgres://vector`       | pgvector columns, indexes, and recommendations                     |
| PostGIS               | `postgres://postgis`      | PostGIS spatial columns and index status                           |
| Crypto                | `postgres://crypto`       | pgcrypto availability and security recommendations                 |
| Docstore              | `postgres://docstore`     | JSONB document collection overview                                 |
| Insights              | `postgres://insights`     | AI-appended business insights (per-principal, pull-only)           |
| Help Index            | `postgres://help`         | Filter-aware directory of enabled tool groups and workflow topics  |
| Audit                 | `postgres://audit`        | Audit trail with token summary and top tools (`admin` OAuth scope) |
| Metrics               | `postgres://metrics`      | In-process `MetricsRegistry` counters, latencies, and pool stats   |
| Help Topic (Template) | `postgres://help/{group}` | `ResourceTemplate`: group-specific help and `gotchas` reference    |
| Table DDL (Template)  | `postgres://table/{name}` | `ResourceTemplate`: single-table schema (`schema.table`, subscribable) |
| Bundled Skills (3)    | `skill://{name}/SKILL.md` | SEP-2640 agent skills: `postgres`, `opentelemetry`, `datadog`      |

> **Subscriptions (`resources/subscribe`):** Clients can subscribe to `postgres://health`, `postgres://schema`, `postgres://tables`, and `postgres://table/{name}` (`resources/unsubscribe` to stop) for `notifications/resources/updated` change events. (`postgres://insights` is strictly pull-only and per-principal isolated.)

## 🔧 Extension Support

| Extension            | Purpose                        | Tools                      |
| -------------------- | ------------------------------ | -------------------------- |
| `pg_stat_statements` | Query performance tracking     | `pg_stat_statements`       |
| `pg_trgm`            | Text similarity                | `pg_trigram_similarity`    |
| `fuzzystrmatch`      | Fuzzy matching                 | `pg_fuzzy_match`           |
| `hypopg`             | Hypothetical indexes           | `pg_index_recommendations` |
| `pgvector`           | Vector similarity search       | 16 vector tools            |
| `PostGIS`            | Geospatial operations          | 15 postgis tools           |
| `pg_cron`            | Job scheduling                 | 8 cron tools               |
| `pg_partman`         | Automated partition management | 10 partman tools           |
| `pg_stat_kcache`     | OS-level CPU/memory/I/O stats  | 7 kcache tools             |
| `citext`             | Case-insensitive text          | 6 citext tools             |
| `ltree`              | Hierarchical tree labels       | 8 ltree tools              |
| `pgcrypto`           | Hashing, encryption, UUIDs     | 9 pgcrypto tools           |

> Extension tools gracefully handle cases where extensions are not installed and include `create_extension` helpers matching the native counts in the [Tool Groups](#-tool-filtering) table above.

## Contributing

Contributions are welcome! Please read our [Contributing Guidelines](CONTRIBUTING.md) before submitting a pull request.

## Security

For security concerns, please see our [Security Policy](SECURITY.md).

> **⚠️ Never commit credentials** - Store secrets in environment variables

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## Code of Conduct

Please read our [Code of Conduct](CODE_OF_CONDUCT.md) before participating in this project.
