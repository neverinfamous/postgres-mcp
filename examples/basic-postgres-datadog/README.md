# Basic PostgreSQL + Datadog Example

Lightweight single-node PostgreSQL 18.7 + `postgres-mcp-exporter` + Datadog Agent (`7.86.2`) stack with Docker Autodiscovery v2 (`postgres` DBM + `openmetrics` for `postgres_mcp*`, `gen_ai*`, `nodejs*`).

## Quick Start
```bash
cp .env.example .env
# Set DD_API_KEY in .env
docker compose up -d
```

Point your MCP client at `postgresql://postgres:postgres@127.0.0.1:5432/postgres` with `--audit-log ./logs/mcp-audit.jsonl --audit-reads`. Import dashboards from `../dashboards/`.
