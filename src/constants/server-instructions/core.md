# Core PostgreSQL Tools (`core`)

Core CRUD, parameterized SQL query execution with cursor pagination and MCP progress streaming, optimistic concurrency control (OCC), table/index DDL, object introspection, and database health diagnostics (24 tools).

## Key Usage Patterns

- **Read vs. Write SQL**:
  - `pg_read_query`: Parameterized `SELECT` / `WITH ... SELECT` / `EXPLAIN` (`{ sql, params?, limit?, cursor?, stream?, chunkSize? }`). Supports opaque base64 cursor pagination (`nextCursor`) and incremental `notifications/progress` streaming (`stream: true`). Enforced read-only across 4 boundary layers.
  - `pg_write_query`: Parameterized `INSERT` / `UPDATE` / `DELETE` / DDL (`{ sql, params? }`). Rejects bare `SELECT` statements (`ValidationError`).
- **Optimistic Concurrency Control (OCC)**:
  - `pg_enable_versioning` / `pg_disable_versioning`: Provision or remove an integer `_version` column and `BEFORE UPDATE` auto-increment trigger on a table.
  - `pg_check_version`: Read current integer row version via parameterized `filter` (e.g., `{ id: 42 }`).
  - `pg_conditional_update`: Atomically update a row only when `_version = expectedVersion`; returns recoverable `VERSION_CONFLICT` (`expectedVersion`, `currentVersion`) on concurrent modification or `ROW_NOT_FOUND` if absent.
- **Schema & Object Discovery**:
  - `pg_list_tables`: Lightweight table inventory (`{ schema?, limit?, exclude? }`).
  - `pg_describe_table`: Full columns, primary keys, indexes, constraints, and foreign keys (`{ table, schema? }` or `'myschema.users'`). Also available via `postgres://table/{name}`.
  - `pg_list_objects` / `pg_object_details`: Filter or inspect tables, views, materialized views, sequences, functions, and indexes.
- **Convenience CRUD & DDL**:
  - `pg_upsert`: `INSERT ... ON CONFLICT DO UPDATE` (`conflictColumns`, `data`, optional explicit `returning` column list — `'*'` wildcard not allowed).
  - `pg_batch_insert`: Multi-row parameterized insert (`rows: [...]`, optional `returning`).
  - `pg_count` / `pg_exists`: Parameterized `where` + `params` helpers.
  - `pg_create_table` / `pg_drop_table` / `pg_truncate` / `pg_create_index` / `pg_drop_index` / `pg_get_indexes`.
- **Health & Index Advisors**:
  - `pg_analyze_db_health`, `pg_analyze_workload_indexes`, `pg_analyze_query_indexes`, `pg_list_extensions`.
