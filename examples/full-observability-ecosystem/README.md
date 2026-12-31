# Full Observability Ecosystem Template (`postgres-mcp`)

Turnkey observability stack combining PostgreSQL 18.7 (`jsonlog` + least-privilege `metrics_exporter` `pg_monitor` role), `postgres-mcp-exporter` (`:3004`), `postgres_exporter` (`:9187` internal), Prometheus (`:9092`, remote-write receiver enabled), Grafana (`:3003`, 5 auto-provisioned dashboards), Loki (`:3103`, `512m` / `GOMEMLIMIT=400MiB`), Grafana Alloy (WSL2 `9p` `file_watch` on `mcp-audit.jsonl` + PG `jsonlog` + OTLP `:4317`/`:4318`), Dozzle (`:8083`), Adminer (`:8084`), and Datadog Agent (`7.87.0`).

## Quick Start
```bash
cp .env.example .env
# Replace every CHANGE_ME_* placeholder in .env (DD_API_KEY, POSTGRES_PASSWORD, METRICS_EXPORTER_PASSWORD, GF_ADMIN_PASSWORD, and MCP_EXPORTER_AUTH_TOKEN are all required by docker compose up -d).
# Compose mounts secrets/mcp_exporter_auth_token as uid/gid 65534 (nobody) mode 0400 for Prometheus.
mkdir -p secrets && (umask 077 && set -a && . ./.env && set +a && printf '%s' "${MCP_EXPORTER_AUTH_TOKEN:?Set MCP_EXPORTER_AUTH_TOKEN in .env}" > secrets/mcp_exporter_auth_token) && chmod 0400 secrets/mcp_exporter_auth_token
docker compose up -d
```

> **Datadog Secret Handles (`ENC[...]`)**: Autodiscovery labels intentionally use `ENC[...]` placeholders instead of plaintext passwords or bearer tokens so credentials never appear in `docker inspect`. Configure `DD_SECRET_BACKEND_COMMAND` on `datadog-agent` (or substitute your secret manager backend) before enabling live Datadog checks.

## Auto-Provisioned Grafana Dashboards (`5`)
- **Postgres-MCP Tool, Pool & Cache Telemetry** (`grafana-dashboard.json`)
- **Postgres-MCP AI Token & Cost Efficiency** (`grafana-ai-dashboard.json`)
- **Postgres-MCP Logs (Loki)** (`grafana-logs.json`)
- **PostgreSQL 18 Engine & Extension Telemetry** (`grafana-postgresql.json`)
- **PostgreSQL HA & Ecosystem Telemetry** (`grafana-ha-ecosystem.json`)

## Optional Extensions & OpenTelemetry (`OTLP`)
- **Custom PG Extensions (`pg_stat_kcache` / `pg_cron`)**: `config/postgres-exporter/queries.yaml` runs PG 18 built-in catalog queries safely on stock `postgres:18.7`; merge `config/postgres-exporter/queries-extensions.yaml` when running a custom PostgreSQL image with those extensions enabled.
- **OTLP Telemetry**: Alloy listens on `127.0.0.1:4317` (gRPC) and `127.0.0.1:4318` (HTTP) and forwards `gen_ai.server.*` metrics (histograms and counters) to Prometheus remote-write.

## Local UIs (Loopback-Bound)
- **Grafana**: `http://127.0.0.1:3003` (`admin` / `GF_ADMIN_PASSWORD` set in `.env` from `.env.example`)
- **Prometheus**: `http://127.0.0.1:9092`
- **Dozzle**: `http://127.0.0.1:8083`
- **Adminer**: `http://127.0.0.1:8084` (Server: `postgres-server`, User: `postgres`, DB: `postgres`)
- **Metrics**: `http://127.0.0.1:3004/metrics`
- **Alloy OTLP**: `127.0.0.1:4317` (gRPC) / `127.0.0.1:4318` (HTTP)
