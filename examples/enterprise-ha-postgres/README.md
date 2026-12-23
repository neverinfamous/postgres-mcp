# Enterprise HA PostgreSQL & Ecosystem Example (`E1`)

PostgreSQL 18.7 Primary (`127.0.0.1:5432`) + Hot-Standby Streaming Replica (`127.0.0.1:5433`) + PgBouncer Connection Pooler (`127.0.0.1:6432`) + `postgres-mcp-exporter` (`127.0.0.1:3004`) + Datadog Agent (`7.87.0`).

## Features
- Native PostgreSQL 18 streaming replication with `replication` tool group (`pg_replication_status`, `pg_recovery_status`, `pg_replication_lag`, `pg_replication_slots`, `pg_wal_status`, `pg_wal_receiver`, `pg_logical_replication`)
- PgBouncer transaction pooler wired to `postgres-mcp` via `PGBOUNCER_URL` (the `--pgbouncer` CLI flag is also supported; enables the `pgbouncer` tool group) and Datadog Autodiscovery v2 (`pgbouncer` check)
- Optional opt-in Patroni (`--patroni-url` / `PATRONI_URL`) and pgBackRest (`--pgbackrest-stanza` / `PGBACKREST_STANZA`) environment hooks; import `../dashboards/datadog-ha-ecosystem.json` for full HA & ecosystem telemetry.

## Quick Start
```bash
cp .env.example .env
# Set DD_API_KEY in .env (required; compose fails closed without it).
# Override POSTGRES_PASSWORD, METRICS_EXPORTER_PASSWORD, PGBOUNCER_AUTH_PASSWORD,
# REPLICATION_PASSWORD, and MCP_EXPORTER_AUTH_TOKEN in .env for non-local deployments.
docker compose up -d
```

> **Datadog Secret Handles (`ENC[...]`)**: Autodiscovery labels intentionally use `ENC[...]` placeholders instead of plaintext passwords or bearer tokens so credentials never appear in `docker inspect`. Configure `DD_SECRET_BACKEND_COMMAND` on `datadog-agent` (or substitute your secret manager backend) before enabling live Datadog checks.
