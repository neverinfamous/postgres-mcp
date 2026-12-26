# postgres-mcp Agent Skills

This directory contains AI agent skills (`agentskills.io` / SEP-2640) for operating `postgres-mcp` safely with PostgreSQL, OpenTelemetry, and Datadog. They are packaged with the npm distribution and Docker image, and `postgres-mcp` serves them read-only over the MCP skills protocol (SEP-2640): clients can call `skills/list` / `skills/get` or read `skill://<name>/SKILL.md` resources (for example `skill://postgres/SKILL.md`). Set `--no-bundled-skills` or `DISABLE_BUNDLED_SKILLS=true` to disable serving them. Over HTTP, skill requests pass through the same authentication as every other request and require `read` scope under OAuth 2.1 (plus matching `db:{name}` when the token carries database scopes without `admin`/`full`).

## Bundled Skills

| Skill | npm Packaged (`package.json`) | Ownership | Description |
| --- | --- | --- | --- |
| **`postgres`** | Yes (`skills/postgres/`) | Mirrored upstream | PostgreSQL 17–19 & `pg` production standards: parameterized queries, connection pooling, TLS/SCRAM, composite/partial/HNSW indexes, JSONB/SQL-JSON, UUIDv7, RLS, and zero-downtime migrations. |
| **`opentelemetry`** | Yes (`skills/opentelemetry/`) | Mirrored upstream | OpenTelemetry OTLP traces/metrics/logs (`db.system.name`, `gen_ai.*`, `params._meta` trace propagation), `--opentelemetry`, and `stderr` stdio framing hygiene. |
| **`datadog`** | Yes (`skills/datadog/`) | Mirrored upstream | Datadog `pup` CLI, OpenMetrics v2 scraping, dashboard backups, and containerized Agent hardening (upstream MIT-licensed `dd-*` sub-skills; see `datadog/LICENSE`). |

## Installation

Copy the desired skill folders into your AI assistant's skills directory (Antigravity, Cursor, Claude Code, etc.):

```bash
cp -r skills/postgres <your-agent-skills-directory>/
cp -r skills/opentelemetry <your-agent-skills-directory>/
cp -r skills/datadog <your-agent-skills-directory>/
```

```powershell
Copy-Item -Recurse skills/postgres <your-agent-skills-directory>/
Copy-Item -Recurse skills/opentelemetry <your-agent-skills-directory>/
Copy-Item -Recurse skills/datadog <your-agent-skills-directory>/
```
