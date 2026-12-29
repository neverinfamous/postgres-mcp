# PostgreSQL MCP Test Infrastructure

Local PostgreSQL 18.7 (`postgres-hypopg:18.7`) and `postgres-mcp-exporter` stack joining `unified-database-ecosystem-net` for shared Datadog Autodiscovery (`datadog-unified`) and local QA testing.

## Services
- **`postgres-server`** (`127.0.0.1:5432`): PostgreSQL 18.7 with `pg_stat_statements`, `pg_stat_kcache`, `hypopg`, `pgvector`, `PostGIS`, `pg_cron`, `pg_partman`, `citext`, `ltree`, `pgcrypto`, `pg_trgm`, `fuzzystrmatch`, `pgBackRest` (`stanza=main`, `archive_mode=on`; invoke via `--pgbackrest-docker-user postgres` / `PGBACKREST_DOCKER_USER=postgres`), and least-privilege `datadog` (`pg_monitor`) role + Datadog DBM and 6 custom queries.
- **`postgres-mcp-exporter`** (`127.0.0.1:3004` -> `:3000`): Split-Path Prometheus/OpenMetrics v2 exporter mounting `../../logs:/var/log/postgres-mcp:ro` (`AUDIT_READ_PATH=/var/log/postgres-mcp/mcp-audit.jsonl`) while writing its own activity to `/var/lib/postgres-mcp-audit/exporter-audit.jsonl`.
- **`pgbouncer`** (`postgres-pgbouncer`, `127.0.0.1:6432`): PgBouncer connection pooler (transaction mode) with Datadog `pgbouncer` Autodiscovery.
- **`etcd`** (`postgres-etcd`, internal `:2379`): Single-node etcd3 DCS (`quay.io/coreos/etcd:v3.5.21`) backing the Patroni HA cluster.
- **`patroni-1` / `patroni-2`** (`postgres-patroni-1` `127.0.0.1:8008`, `postgres-patroni-2` `127.0.0.1:8009`): 2-node Patroni HA cluster (`postgres-patroni:18.7`) enabling live reads, DCS credential redaction, `pause`/`resume`, and `switchover` testing.

## Common Commands
```bash
docker compose up -d --build
node scripts/ensure-datadog-role.mjs   # idempotent on existing postgres-data-v2 volume
node scripts/init-pgbackrest.mjs       # idempotent stanza-create + initial full backup + check
node scripts/check-status.mjs
```
