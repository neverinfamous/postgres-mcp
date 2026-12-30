# Portable Datadog Dashboards (`postgres-mcp`)

Five environment-agnostic Datadog dashboard JSON templates (zero hardcoded dashboard IDs or hostnames):

1. `datadog-tool-performance.json` — Tool latencies (P50/P95/P99), gross latency optimization target, error classification, `pg.Pool` health, schema cache hit ratio, HTTP bandwidth, and Node.js runtime.
2. `datadog-ai-efficiency.json` — `gen_ai_usage_*` prompt/completion tokens, weighted avg tokens/call, resource byte throughput, and 6 frontier model USD cost estimators.
3. `datadog-postgresql.json` — PostgreSQL 18 core throughput/connections/cache/locks/bloat + PG 18 checkpointer/WAL, `pg_stat_kcache` OS CPU/I/O, `pg_cron` jobs, XID wraparound age, replication lag, WAL archiver throughput, and server error logs.
4. `datadog-logs.json` — Live log triage across PostgreSQL server logs and `postgres-mcp` audit/error streams.
5. `datadog-ha-ecosystem.json` — PgBouncer pools & wait times, Patroni HA leader/timeline/health, WAL archiver & connected replicas, ecosystem MCP tool latency/calls (`pg_bouncer_*`, `pg_patroni_*`, `pg_backrest_*`, `pg_replication_*`), and HA error logs.

## Import via Datadog UI or `pup` CLI
```bash
pup dashboards create --file datadog-tool-performance.json -y
pup dashboards create --file datadog-ai-efficiency.json -y
pup dashboards create --file datadog-postgresql.json -y
pup dashboards create --file datadog-logs.json -y
pup dashboards create --file datadog-ha-ecosystem.json -y
```

## Update or Export Existing Dashboards

To update or back up existing Datadog dashboards in place via the `pup` CLI:

```bash
# Push local template changes to an existing dashboard
pup dashboards update --id <dashboard-id> --file datadog-tool-performance.json -y

# Export a live dashboard back to local JSON
pup dashboards get --id <dashboard-id> > datadog-tool-performance.json
```
