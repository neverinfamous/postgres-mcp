# Basic PostgreSQL + Datadog Example

Lightweight single-node PostgreSQL 18.7 + `postgres-mcp-exporter` + Datadog Agent (`7.87.0`) stack with Docker Autodiscovery v2 (`postgres` DBM + `openmetrics` for `postgres_mcp*`, `gen_ai*`, `nodejs*`).

## Quick Start
```bash
cp .env.example .env
# Replace every CHANGE_ME_* placeholder in .env (including DD_API_KEY)
docker compose up -d
```

Point your MCP client at `postgresql://postgres:<POSTGRES_PASSWORD>@127.0.0.1:5432/postgres` with `--audit-log ../../logs/mcp-audit.jsonl --audit-reads` (or `./logs/mcp-audit.jsonl` when run from the repository root). Import dashboards from `../dashboards/`.

> **Datadog Secret Handles (`ENC[...]`)**: Autodiscovery labels intentionally use `ENC[...]` placeholders instead of plaintext passwords or bearer tokens so credentials never appear in `docker inspect`. Configure `DD_SECRET_BACKEND_COMMAND` on `datadog-agent` (or substitute your secret manager backend) before enabling live Datadog checks.
