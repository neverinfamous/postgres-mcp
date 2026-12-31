# postgres-mcp (PostgreSQL MCP Server)

## Quick Access

| Purpose          | Action                                |
| ---------------- | ------------------------------------- |
| Database schema  | `postgres://schema` resource          |
| Table schema     | `postgres://table/{name}` template    |
| Server health    | `postgres://health` resource          |
| Capabilities     | `postgres://capabilities` resource    |
| Audit & Tokens   | `postgres://audit` resource           |
| Server Metrics   | `postgres://metrics` resource         |
| Tool directory   | `postgres://help` resource            |

## Built-in Tools

`pg_read_query`, `pg_write_query`, `pg_list_tables`, `pg_describe_table` — core SQL and introspection operations.

## Help Resources & Bundled Skills (SEP-2640)

- Read `postgres://help` for the filter-aware JSON directory of enabled tool groups and tools.
- Read `postgres://help/gotchas` for critical parameter rules, response shapes, and PostgreSQL pitfalls.
- Read `postgres://help/{group}` for per-group parameter summaries and examples.
- Bundled agent skills (`postgres`, `opentelemetry`, `datadog`) are served over MCP via `skills/list`, `skills/get`, and `skill://<name>/SKILL.md`.

## Subscriptions

Supports MCP `resources/subscribe` (stateful HTTP & stdio) for live change notifications:
- `postgres://health`: Polled every 60 seconds when subscribed (notifies on status change).
- `postgres://schema`, `postgres://tables`, `postgres://table/{name}`: Targeted, debounced notifications on DDL changes.
- `postgres://insights`: Pull-only, per-principal isolated business insights memo (non-subscribable).

## Structured Errors

All tools return `{ success: false, error, code, category, suggestion, recoverable }` on failure (`isError: true`) — never raw unhandled exceptions.
