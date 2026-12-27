# Agent Quick Reference: postgres-mcp/test-server/infrastructure

- **Compose Stack**: `docker-compose.yml` (`name: postgres-mcp-infra`, external network `unified-database-ecosystem-net`).
- **Services**: `postgres-server` (`127.0.0.1:5432`, `postgres-hypopg:18.7`), `pgbouncer` (`postgres-pgbouncer`, `127.0.0.1:6432`, `edoburu/pgbouncer:v1.25.1-p0`), `postgres-mcp-exporter` (`127.0.0.1:3004:3000`).
- **Split-Path Invariant**: `postgres-mcp-exporter` mounts `../../logs:/var/log/postgres-mcp:ro` and ingests `AUDIT_READ_PATH=/var/log/postgres-mcp/mcp-audit.jsonl` via `O_NOFOLLOW` JSONL delta tailing; never share SQLite WAL `-shm` files across Windows/WSL2 `9p`.
- **Scripts**: `scripts/ensure-datadog-role.mjs`, `scripts/check-status.mjs`, `scripts/upload-dashboards.mjs`, `scripts/backup-dashboards.mjs` (accept `DD_DASHBOARD_ID_*` env vars or `--resolve-by-title`; zero hardcoded IDs).
