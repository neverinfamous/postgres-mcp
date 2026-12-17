# Full Observability Ecosystem Template (`postgres-mcp`)

Turnkey observability stack combining PostgreSQL 18.7, `postgres-mcp-exporter` (`:3004`), Prometheus (`:9092`), Grafana (`:3003`, 3 auto-provisioned dashboards), Loki (`:3103`, `512m` / `GOMEMLIMIT=400MiB`), Grafana Alloy (WSL2 `9p` `file_watch` strictly on `mcp-audit.jsonl`), Dozzle (`:8083`), Adminer (`:8084`), and Datadog Agent (`7.86.2`).

## Quick Start
```bash
cp .env.example .env
# Set DD_API_KEY in .env (if using Datadog)
docker compose up -d
```

## Local UIs (Loopback-Bound)
- **Grafana**: `http://127.0.0.1:3003` (`admin` / `admin`)
- **Prometheus**: `http://127.0.0.1:9092`
- **Dozzle**: `http://127.0.0.1:8083`
- **Adminer**: `http://127.0.0.1:8084` (Server: `postgres-server`, User: `postgres`, DB: `postgres`)
- **Metrics**: `http://127.0.0.1:3004/metrics`
