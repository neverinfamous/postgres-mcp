# postgres-mcp

**PostgreSQL MCP Server** binding the Model Context Protocol to a secure PostgreSQL backend.

Features **Code Mode** (`pg_execute_code`) — executing multi-step operations across all **320 tools** inside a memory-isolated, single-use **`isolated-vm`** V8 C++ isolate with Acorn AST validation, eliminating up to 90% of multi-turn token overhead. Also includes schema introspection, migration tracking, optimistic concurrency control (OCC), cursor pagination & MCP progress streaming, FTS sanitization & facets, smart tool filtering (13 workload meta-groups + `readonly` preset), dedicated `replication` + opt-in `pgbouncer` / `patroni` / `pgbackrest` ecosystem groups, deterministic error handling, connection pooling, Streamable HTTP transport (`MCP 2025-11-25`), OAuth 2.1 authentication, `ALLOWED_IO_ROOTS` filesystem sandboxing, `SystemDb` SQLite audit search (`pg_audit_search`), `postgres://metrics` + Prometheus `/metrics`, opt-in OpenTelemetry, YAML/JSON `--config` files (`--dump-config`), SEP-2640 bundled skills (`skill://`), and extension support for citext, ltree, pgcrypto, pg_cron, pg_partman, pg_stat_kcache, pgvector, PostGIS, HypoPG, pg_stat_statements, pg_trgm, and fuzzystrmatch.

**320 Specialized Tools** · **25 Resources + 2 Templates** · **3 Bundled Skills** · **25 AI-Powered Prompts**

![GitHub Release](https://img.shields.io/github/v/release/neverinfamous/postgres-mcp)
[![Docker Pulls](https://img.shields.io/docker/pulls/writenotenow/postgres-mcp)](https://hub.docker.com/r/writenotenow/postgres-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
![E2E](https://img.shields.io/badge/E2E-717%20passing%20%C2%B7%200%20skipped-blue.svg)
[![MCP](https://img.shields.io/badge/MCP-Registry-green.svg)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.neverinfamous/postgres-mcp)
[![npm](https://img.shields.io/npm/v/@neverinfamous/postgres-mcp)](https://www.npmjs.com/package/@neverinfamous/postgres-mcp)
[![E2E CI Status](https://github.com/neverinfamous/postgres-mcp/actions/workflows/e2e.yml/badge.svg)](https://github.com/neverinfamous/postgres-mcp/actions/workflows/e2e.yml)
[![Coverage](https://img.shields.io/badge/Coverage-86.65%25-green.svg)](https://github.com/neverinfamous/postgres-mcp)

**[GitHub](https://github.com/neverinfamous/postgres-mcp)** • **[npm Package](https://www.npmjs.com/package/@neverinfamous/postgres-mcp)** • **[MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.neverinfamous/postgres-mcp)** • **[Wiki](https://github.com/neverinfamous/postgres-mcp/wiki)** • **[Tool Reference](https://github.com/neverinfamous/postgres-mcp/wiki/Tool-Reference)** • **[Changelog](https://github.com/neverinfamous/postgres-mcp/blob/main/CHANGELOG.md)**

## 🎯 What Sets Us Apart

| Feature | Description |
| --- | --- |
| **Code Mode (`isolated-vm` V8 Isolate)** | Execute multi-step JavaScript against the typed `pg.*` SDK inside a single-use C++ V8 isolate (`isolated-vm`) with Acorn AST validation—reducing multi-turn AI token overhead by up to 90%. |
| **Deterministic Error Handling** | Translates raw PostgreSQL exceptions into structured, typed error responses with actionable remediation hints so agents recover deterministically. |
| **320 Token-Optimized Tools** | Calibrated content-type-aware token estimation (`/3` JSON, `/3.5` SQL, `/4` text), `pg_read_query` cursor pagination & MCP progress streaming, FTS sanitization with `includeFacets`, 4 OCC versioning tools, and opt-in `pgbouncer` / `patroni` / `pgbackrest` ecosystem groups. |
| **OAuth 2.1 + Granular Control** | Authenticate via OAuth 2.1 (DNS-pinned SSRF guard + JWKS validation) and enforce `read`, `write`, `admin`, `full`, `db:*`, `schema:*`, and `table:*:*` scopes across tools, Code Mode RPCs, resources, and prompts. |
| **Audit Trails, `SystemDb` & Snapshots** | JSONL audit logging backed by a `SystemDb` SQLite sidecar (`pg_audit_search`), pre-mutation DDL/data snapshots, and semantic schema/volume drift diffs before safe restore. |
| **25 Resources, 2 Templates & 3 Skills** | 25 static `postgres://` resources (including `postgres://metrics`), 2 `ResourceTemplate`s (`postgres://help/{group}`, `postgres://table/{name}`), `resources/subscribe`, 3 `skill://` skills, and 25 prompts. |
| **Introspection & Migrations** | Simulate cascade impact of schema changes, topologically sort foreign-key DDL, assess migration risks, and track versioned schema migrations with SHA-256 deduplication. |
| **12 PostgreSQL Extensions** | First-class typed API support for **pgvector**, **PostGIS**, **pg_cron**, **pg_partman**, **pg_stat_kcache**, **pgcrypto**, **citext**, **ltree**, **HypoPG**, **pg_stat_statements**, **pg_trgm**, and **fuzzystrmatch**. |
| **Smart Tool Filtering & Meta-Groups** | Choose from 13 workload meta-groups (all `<= 70` tools), `readonly` (190 read-scoped tools), or custom +/- rules across 29 tool groups to stay within IDE tool limits. |
| **Enterprise Infrastructure & Telemetry** | Streamable HTTP (`MCP 2025-11-25`) with `StreamableSessionManager` quotas & `--stateless` mode, mandatory HTTP `ALLOWED_IO_ROOTS` confinement, YAML/JSON `--config` (`--dump-config`), Prometheus `/metrics`, and OpenTelemetry. |

## Suggested Rule (Add to AGENTS.md, GEMINI.md, etc.)

**MCP TOKEN MANAGEMENT**:

- **Token Visibility**: When interacting with `postgres-mcp`, always monitor the `_meta.tokenEstimate` (or `metrics.tokenEstimate` in Code Mode) returned in tool responses.
- **Audit Resource**: Use the `postgres://audit` resource to review session-level token consumption and identify high-cost operations.
- **Proactive Efficiency**: If operations are consuming high token counts, prefer code mode and proactively use `limit` parameters.

## Extension Support

First-class typed tools and graceful availability detection for `pgvector` (16), `PostGIS` (15), `pg_partman` (10), `pgcrypto` (9), `pg_cron` (8), `ltree` (8), `pg_stat_kcache` (7), `citext` (6), `pg_stat_statements`, `pg_trgm`, `fuzzystrmatch`, and `HypoPG`. See the **[Extension Overview Wiki →](https://github.com/neverinfamous/postgres-mcp/wiki/Extension-Overview)**.

## MCP Resources (25 Static + 2 Templates + 3 Bundled Skills)

Real-time database meta-awareness, runtime telemetry, and SEP-2640 bundled skills (`resources/subscribe` supported on `health`, `schema`, `tables`, `table/{name}`):

| Resource | Purpose |
| --- | --- |
| `postgres://schema` | Complete schema with tables, columns, indexes (subscribable) |
| `postgres://health` | Comprehensive health status (subscribable) |
| `postgres://performance` | Query performance metrics (`pg_stat_statements`) |
| `postgres://capabilities` | Server version, features, and installed extensions |
| `postgres://activity` | Current connections and nonce-fenced active queries |
| `postgres://audit` | Audit trail with session token summary (`admin` scope) |
| `postgres://metrics` | In-process `MetricsRegistry` counters, latencies, and pool |
| `postgres://help` | Filter-aware directory of enabled tool groups |
| `postgres://help/{group}` | `ResourceTemplate`: group-specific help and `gotchas` |
| `postgres://table/{name}` | `ResourceTemplate`: single-table schema (subscribable) |
| `skill://{name}/SKILL.md` | 3 bundled SEP-2640 skills: `postgres`, `opentelemetry`, `datadog` |

**[Full resources list →](https://github.com/neverinfamous/postgres-mcp#-resources-templates--bundled-skills)**

## MCP Prompts (25)

Guided workflows for complex operations:

| Prompt | Purpose |
| --- | --- |
| `pg_performance_analysis` | Step-by-step query optimization |
| `pg_index_tuning` | Comprehensive index analysis |
| `pg_database_health_check` | Full health assessment |
| `pg_setup_pgvector` | Complete pgvector setup guide |
| `pg_backup_strategy` | Design backup strategy |
| `pg_tool_index` | Compact tool index reference |

**[Full prompts list →](https://github.com/neverinfamous/postgres-mcp#-ai-powered-prompts)**

## 🚀 Quick Start (2 Minutes)

### 1. Pull the Image

```bash
docker pull writenotenow/postgres-mcp:latest
```

### 2. Add to MCP Config

Add this to your MCP client config (e.g., `~/.cursor/mcp.json` for Cursor):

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

## 🔧 Configuration

### Environment Variables

**PostgreSQL Connection (required):**

```bash
-e POSTGRES_HOST=localhost
-e POSTGRES_PORT=5432
-e POSTGRES_USER=your_user
-e POSTGRES_PASSWORD=your_password
-e POSTGRES_DATABASE=your_database
```

**Or use a connection string:**

```bash
-e POSTGRES_URL=postgres://user:pass@host:5432/database
```

**Server & Tuning:**

| Variable | Default | Description |
| --- | --- | --- |
| `MCP_CONFIG_FILE` | — | YAML (`.yaml`/`.yml`) or JSON (`.json`) configuration file path |
| `POSTGRES_HOST` | `localhost` | Database host |
| `POSTGRES_PORT` | `5432` | Database port |
| `POSTGRES_USER` | `postgres` | Database username |
| `POSTGRES_PASSWORD` | _(empty)_ | Database password |
| `POSTGRES_DATABASE` | `postgres` | Database name |
| `POSTGRES_URL` | — | Connection string (overrides the individual `PG*` / `POSTGRES_*` vars; `--postgres` and explicit connection flags win) |
| `MCP_TRANSPORT` | `stdio` | Transport type: `stdio`, `http` |
| `MCP_HOST` | `127.0.0.1` | Server bind host for `http` transport (`0.0.0.0` for containers; requires auth or unauthenticated opt-in; `stdio` `/metrics` stays on `127.0.0.1` unless `--server-host` is explicit) |
| `PORT` | `3000` | HTTP port for `http` transport |
| `ALLOWED_IO_ROOTS` | — | Allowed absolute directory roots for host file I/O (required for `http` transport) |
| `MCP_ALLOWED_HOSTS` | — | Comma-separated allowed `Host` header hostnames for HTTP transport (also `ALLOWED_HOSTS`) |
| `MCP_ALLOW_UNAUTHENTICATED_NETWORK` | `false` | Permit non-loopback HTTP (without OAuth or `MCP_AUTH_TOKEN`) or standalone stdio `/metrics` (without `MCP_AUTH_TOKEN`) bind |
| `ALLOW_COPY_PROGRAM` | `false` | Permit PostgreSQL `COPY ... TO/FROM PROGRAM` statements |
| `LOG_LEVEL` | `info` | RFC 5424 level: `debug`, `info`, `notice`, `warning`, `error`, `critical`, `alert`, `emergency` |
| `METADATA_CACHE_TTL_MS` | `30000` | Schema cache TTL (ms) |
| `POSTGRES_TOOL_FILTER` | — | Tool filter preset, meta-group, or +/- rules (also `MCP_TOOL_FILTER`) |
| `MCP_RATE_LIMIT_MAX` | `100` | Rate limit per IP per 1-minute window |
| `MCP_REQUEST_TIMEOUT` | `120000` | HTTP request timeout (ms, 120s) for Slowloris protection |
| `MCP_HEADERS_TIMEOUT` | `66000` | HTTP headers timeout (ms, 66s) |
| `MCP_AUTH_TOKEN` | — | Simple bearer token for HTTP (and stdio `/metrics`) auth |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` for client IP |
| `TRUST_PROXY_HOPS` | — | Trusted reverse-proxy hops (`1`–`100`) for `X-Forwarded-For` clamping |
| `MCP_ENABLE_HSTS` | `false` | Enable `Strict-Transport-Security` header on HTTP responses |
| `OAUTH_ENABLED` | `false` | Enable OAuth 2.1 authentication |
| `OAUTH_ISSUER` | — | Authorization server URL |
| `OAUTH_AUDIENCE` | — | Expected token audience |
| `OAUTH_JWKS_URI` | _(auto)_ | JWKS URI (auto-discovered from issuer) |
| `OAUTH_RESOURCE_URI` | — | Public RFC 9728 protected resource identifier URI |
| `OAUTH_CLOCK_TOLERANCE` | `60` | Clock tolerance in seconds |
| `MCP_OPENTELEMETRY` | `false` | Enable MCP SDK OpenTelemetry spans, metrics, and `_meta` trace propagation |
| `MCP_METRICS_EXPORT` | — | Expose Prometheus `/metrics` endpoint (`prometheus` or `true`) |
| `MCP_METRICS_PORT` | `9464` | Standalone Prometheus `/metrics` port in `stdio` mode (binds to `127.0.0.1` or `--server-host`) |
| `AUDIT_LOG_PATH` | — | Audit log file path (`stderr` for container logs; `audit.jsonl` → `audit.sqlite`, otherwise `<path>.sqlite` `SystemDb`) |
| `AUDIT_READ_PATH` | — | Separate read-only JSONL audit path for Split-Path exporter delta ingestion |
| `AUDIT_REDACT` | `false` | Omit tool arguments from audit entries |
| `AUDIT_BACKUP` | `false` | Enable pre-mutation DDL snapshots |
| `AUDIT_BACKUP_DATA` | `false` | Include sample data rows in snapshots |
| `AUDIT_BACKUP_MAX_AGE` | `30` | Maximum snapshot age in days |
| `AUDIT_BACKUP_MAX_COUNT` | `1000` | Maximum number of snapshots to retain |
| `AUDIT_BACKUP_MAX_DATA_SIZE` | `52428800` | Maximum table size for data capture (bytes) |
| `AUDIT_READS` | `false` | Log read-scoped tool calls (compact entries) |
| `AUDIT_LOG_MAX_SIZE` | `10485760` | Max log file size before rotation (bytes). Keeps up to 5 files. |
| `PG_TRANSACTION_IDLE_TIMEOUT_MS` | `300000` | Idle timeout in ms before automatic rollback of inactive explicit transactions |

> **Aliases:** `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` (and `HOST` for `MCP_HOST`) are also supported.

> **Config Files & Diagnostics:** Mount a YAML (`.yaml`/`.yml`) or JSON (`.json`) configuration file and pass `--config /etc/postgres-mcp/config.yaml` (or `-e MCP_CONFIG_FILE=/etc/postgres-mcp/config.yaml`). Run `docker run --rm writenotenow/postgres-mcp:latest --dump-config` to print the effective secret-redacted configuration as JSON and exit.

> **Opt-In Ecosystem Integrations:** `PGBOUNCER_*` (`PGBOUNCER_URL`/`HOST`/`PORT`/`USER`/`PASSWORD`/`DATABASE`/`SSL`/`TIMEOUT_MS`), `PATRONI_*` (`PATRONI_URL`/`URLS`/`AUTH_TOKEN`/`USERNAME`/`PASSWORD`/`TLS_*_FILE`/`ALLOW_HTTP`/`ALLOW_PRIVATE_IPS`/`TIMEOUT_MS`), and `PGBACKREST_*` (`PGBACKREST_PATH`/`CONFIG`/`STANZA`/`REPO_PATH`/`DOCKER_CONTAINER`/`DOCKER_USER`/`TIMEOUT_MS`, `ALLOW_PGBACKREST_RESTORE`) are disabled by default — see the [Configuration Reference](https://github.com/neverinfamous/postgres-mcp#-configuration).

### OAuth 2.1 Scopes

When `OAUTH_ENABLED=true`, tool calls, Code Mode `pg.*` RPCs, resources, and prompts enforce granular scopes: `read` (read-only queries), `write` (read + write), `admin` (administrative, Code Mode, `postgres://audit`), `full` (all access), plus resource-level `db:{name}`, `schema:{name}`, and `table:{schema}:{table}` scopes.

### 🔗 Database Connection Scenarios

| Scenario | Host to Use | Example Connection String |
| --- | --- | --- |
| **PostgreSQL on host machine** | `localhost` or `host.docker.internal` | `postgres://user:pass@localhost:5432/db` |
| **PostgreSQL in Docker** | Container name or network | `postgres://user:pass@postgres-container:5432/db` |
| **Remote/Cloud PostgreSQL** | Hostname or IP | `postgres://user:pass@db.example.com:5432/db` |

### 🛠️ Tool Filtering

> **Note:** All **13 workload meta-groups** and **blacklist filters** (e.g., `-vector,-postgis`) include **Code Mode** (`pg_execute_code`) automatically. **Raw group whitelists** (e.g., `--tool-filter core`) do **not** auto-inject `codemode` — add `,codemode` explicitly (`--tool-filter core,codemode`) if needed, or append `-codemode` to exclude it from a meta-group.

> **Note:** Code Mode (`--tool-filter codemode`) exposes `pg_execute_code` inside a single-use `isolated-vm` V8 isolate sandbox with up to 90% token savings (requires `admin` or `full` OAuth scope when OAuth 2.1 is enabled).

**📖 [See Full Tool Filtering Guide →](https://github.com/neverinfamous/postgres-mcp/wiki/Tool-Filtering)**

### Workload Meta-Groups (13 Shortcuts, All `<= 70` Tools) & Presets

| Meta-Group / Preset | Tools | Included Groups / Scope |
| --- | --- | --- |
| `starter` | 65 | `core, transactions, jsonb, schema, codemode` |
| `essential` | 33 | `core, transactions, codemode` |
| `dev-power` | 64 | `core, schema, transactions, text, introspection, codemode` |
| `dev-analytics` | 68 | `core, stats, performance, codemode` |
| `ai-data` | 67 | `core, jsonb, docstore, text, codemode` |
| `ai-vector` | 54 | `core, vector, text, codemode` |
| `ai-spatial` | 48 | `core, postgis, transactions, codemode` |
| `dba-monitor` | 65 | `core, monitoring, performance, kcache, codemode` |
| `dba-manage` | 64 | `core, admin, backup, partitioning, cron, codemode` |
| `dba-secure` | 55 | `core, security, roles, pgcrypto, codemode` |
| `dba-schema` | 59 | `core, schema, introspection, migration, partman, codemode` |
| `extensions` | 62 | `vector, postgis, kcache, citext, ltree, pgcrypto, codemode` |
| `ecosystem` | 39 | `pgbouncer, patroni, pgbackrest, replication, codemode` |
| `readonly` | 190 | Built-in preset: all read-scoped tools across every group |
| `all` | 320 | Built-in preset: all 320 tools across all 29 groups |

> **Syntax:** Pass presets, meta-groups, raw groups (`core,jsonb`), tool names (`pg_read_query`), or `+group`/`-tool` modifiers to `--tool-filter` — see the [Tool Filtering Wiki](https://github.com/neverinfamous/postgres-mcp/wiki/Tool-Filtering) for all 29 groups.

## 🏷️ Supported Tags & Variants

All tags are multi-arch (`linux/amd64` + `linux/arm64`) built on `node:24-alpine`:

| Tag | Purpose |
| --- | --- |
| `vX.Y.Z` (e.g., `v4.0.0`) | Pinned SemVer release (**recommended for production**) |
| `latest` | Latest stable release from `main` |
| `sha-<short>` | Immutable commit-pinned build for reproducible rollouts |

## 🐳 `docker compose` (`compose.yaml`) Quick Start

```yaml
services:
  postgres-mcp:
    image: writenotenow/postgres-mcp:v4.0.0
    ports:
      - "3000:3000"
    environment:
      POSTGRES_URL: postgres://postgres:secret@postgres:5432/app
      MCP_TRANSPORT: http
      MCP_HOST: 0.0.0.0
      MCP_AUTH_TOKEN: change-me-in-production
      ALLOWED_IO_ROOTS: /var/log/postgres-mcp
      AUDIT_LOG_PATH: /var/log/postgres-mcp/audit.jsonl
    volumes:
      - ./logs:/var/log/postgres-mcp
    command: ["--tool-filter", "starter"]
```

## 📁 Volumes, Persistence & Non-Root Permissions

The container runs as non-root `appuser` (UID `1001`, GID `1001`) with `/app` hardened read-only (`root:appgroup`, `a-w`). Writable audit state defaults to the pre-created `0700` directory `/var/lib/postgres-mcp-audit` (`1001:1001`), and bind-mounted host directories for `--audit-log`, the `SystemDb` SQLite sidecar (`<base>.sqlite` for `.jsonl`, otherwise `<path>.sqlite`), pre-mutation snapshots, or `--config` files must be readable/writable by `1001:1001`:

```bash
mkdir -p ./logs && chown 1001:1001 ./logs
```

## 🌐 Streamable HTTP Transport (Remote Access)

HTTP transport (`MCP 2025-11-25`) requires `ALLOWED_IO_ROOTS` and authentication (`MCP_AUTH_TOKEN` or `OAUTH_ENABLED=true`) when binding to `MCP_HOST=0.0.0.0` (unless `MCP_ALLOW_UNAUTHENTICATED_NETWORK=true` is explicitly set).

**1. Bearer Token HTTP (append `--stateless` for serverless/stateless deployments):**

```bash
docker run --rm -p 3000:3000 \
  -e POSTGRES_URL=postgres://user:pass@host.docker.internal:5432/db \
  -e ALLOWED_IO_ROOTS=/var/lib/postgres-mcp-audit \
  -e MCP_HOST=0.0.0.0 \
  -e MCP_AUTH_TOKEN=my-secret-token \
  writenotenow/postgres-mcp:latest \
  --transport http --port 3000
```

**2. OAuth 2.1 HTTP (recommended for production multi-tenant deployments):**

```bash
docker run --rm -p 3000:3000 \
  -e POSTGRES_URL=postgres://user:pass@host.docker.internal:5432/db \
  -e ALLOWED_IO_ROOTS=/var/lib/postgres-mcp-audit \
  -e MCP_HOST=0.0.0.0 \
  -e OAUTH_ENABLED=true \
  -e OAUTH_ISSUER=https://auth.example.com/realms/postgres-mcp \
  -e OAUTH_AUDIENCE=postgres-mcp-client \
  writenotenow/postgres-mcp:latest \
  --transport http --port 3000
```

> **Note:** `postgres-mcp` enforces HTTPS and DNS-pinned SSRF protection on non-loopback OAuth discovery/JWKS URLs (so container-bridge `http://keycloak:8080/...` URLs are rejected). For turnkey local Docker dev with Keycloak 26.8.4, use [`examples/oauth-keycloak/`](https://github.com/neverinfamous/postgres-mcp/tree/main/examples/oauth-keycloak) (`network_mode: service:keycloak` + `--http-host=0.0.0.0`). When both `MCP_AUTH_TOKEN` and `OAUTH_ENABLED` are set, OAuth 2.1 takes precedence.

### Streamable HTTP (`MCP 2025-11-25`) & Endpoints

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `POST` | `/mcp` | JSON-RPC requests (`initialize`, `tools/list`, `tools/call`, etc.) |
| `GET` | `/mcp` | SSE notification stream (returns `405` in `--stateless` mode) |
| `DELETE` | `/mcp` | Session termination (returns `204` in `--stateless` mode) |
| `GET` | `/health` | Transport-aware container health probe (bypasses rate limiting) |
| `GET` | `/.well-known/oauth-protected-resource` | RFC 9728 OAuth 2.1 Protected Resource Metadata (`OAUTH_ENABLED`) |
| `GET` | `/metrics` | Prometheus metrics exposition (`MCP_METRICS_EXPORT=prometheus`) |

Stateful sessions use `Mcp-Session-Id` and are managed by `StreamableSessionManager` (principal-bound, `1,000` global / `50` per-principal cap, 30-minute idle timeout, 24-hour TTL, and in-flight request ref-counting). Built-in Docker `HEALTHCHECK` validates `/health` in HTTP mode and runtime health in stdio mode.

## 🛡️ Supply Chain & Hardening

- **Non-Root & Stripped Runtime**: Runs as UID `1001` (`appuser`) on `node:24-alpine` with `curl`, `npm`, `npx`, and `corepack` removed from the final image, `/app` hardened read-only (`root:appgroup`, `a-w`), and writable audit state isolated to `/var/lib/postgres-mcp-audit` (`0700`).
- **Attestations & CVE Gates**: Multi-arch builds include BuildKit SBOM + `provenance: mode=max` attestations, gated by Docker Scout and Trivy zero-fixable-CVE checks before release.
- **Automated Hub Sync**: This description is synced to Docker Hub on release tags via `peter-evans/dockerhub-description`.

For reproducible builds, use SHA-pinned images:

```bash
docker pull writenotenow/postgres-mcp@sha256:<manifest-digest>
```

**[Find SHA tags here](https://hub.docker.com/r/writenotenow/postgres-mcp/tags)**

## 📄 License

MIT License - See [LICENSE](https://github.com/neverinfamous/postgres-mcp/blob/main/LICENSE)
