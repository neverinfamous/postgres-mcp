# Core PostgreSQL Tools (`core`)

Core CRUD, parameterized SQL query execution, table/index DDL, object introspection, and database health diagnostics (20 tools).

## Key Usage Patterns

- **Read vs. Write SQL**:
  - `pg_read_query`: Parameterized `SELECT` / `WITH ... SELECT` / `EXPLAIN` (`{ query, params?: [...] }`). Enforced read-only across 4 boundary layers.
  - `pg_write_query`: Parameterized `INSERT` / `UPDATE` / `DELETE` / DDL (`{ query, params?: [...] }`). Rejects bare `SELECT` statements (`ValidationError`).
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
