# Enterprise HA PostgreSQL Streaming Replication Example

Native PostgreSQL 18.7 Primary (`127.0.0.1:5432`) + Hot-Standby Streaming Replica (`127.0.0.1:5433`) + `postgres-mcp-exporter` (`127.0.0.1:3004`) + Datadog Agent (`7.86.1`).

> **Note**: Uses native PostgreSQL streaming replication with zero external cluster-manager dependencies. External ecosystem poolers/orchestrators (PgBouncer, Patroni, pgBackRest) are tracked as future enhancements.

## Quick Start
```bash
cp .env.example .env
docker compose up -d
```
