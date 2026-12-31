# postgres-mcp Test Database — Agent Testing Instructions

> **This README is optimized for AI agent consumption.** It serves as the primary orchestration document for running manual MCP functionality tests against the local PostgreSQL database (`postgres`).

## Files

| File                                         | Size        | Purpose                                                                                                                                                                                                     | When to Read                                                                                       |
| -------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `test-tool-groups/*.md`                      | ~24 KB ea   | Per-group **deterministic checklists** (`34` checklists + `README.md`) across all 29 tool groups. Each section has numbered items with exact inputs/outputs, 🔴 error path items, alias tests, and create→use→drop lifecycles.                 | When running a specific tool group                                                                 |
| `test-tool-groups-codemode/*.md`             | ~23 KB ea   | Per-group **Code Mode checklists** (`34` checklists + `README.md`) executed exclusively via `pg_execute_code` (`pg.<group>.*`).                                                                                                              | When testing Code Mode parity                                                                      |
| `test-advanced/*.md`                         | 1-29 KB ea  | **Second-pass stress tests (`34` checklists + `README.md`)** — 8 categories: boundary values, state pollution, alias matrix, error quality, concurrency/transactions, extension edge cases, payload truncation, code mode parity.            | After basic checklist passes                                                                       |
| `test-preflight.md`                          | ~2KB        | **Pre-flight check** — validates slim instructions, help resources, data resources, and tool-filter alignment in 5 steps                                                                                    | Before any test pass                                                                               |
| `test-resources.sql`                         | 10 KB       | Seed SQL for resource-specific test data (`resource_test_job` cron, vacuum stats, etc.)                                                                                                                     | Run before resource testing                                                                        |
| `Tool-Reference.md`                          | ~70 KB      | **Complete Tool Reference** — Detailed list of all 320 tools mapped to their specific tool groups.                                                                                                          | Reference                                                                                          |
| [`code-map.md`](code-map.md)                 | ~116 KB     | **Source Code Map** — Directory tree, handler→tool mapping, type/schema locations, error hierarchy, constants, architecture patterns.                                                                       | When debugging source code or making changes                                                       |
| `test-database.sql`                          | ~11 KB      | Core seed SQL for all `test_*` tables                                                                                                                                                                       | Reference only — reset script uses this                                                            |
| `reset-database.ps1`                         | ~24 KB      | PowerShell script to reset Docker container DB from seed data. Handles `_mcp_schema_versions`, partman cleanup, cron jobs, and orphaned test roles (`temp_test_role_*`, `stress_test_role_*`). | After migration/partman testing or data pollution                                                  |

## Connection Details (Docker)

| Property  | Value             |
| --------- | ----------------- |
| Host      | `localhost`       |
| Port      | `5432`            |
| Database  | `postgres`        |
| Container | `postgres-server` (managed in `test-server/infrastructure` alongside `postgres-pgbouncer` on `:6432`, `postgres-etcd`, `postgres-patroni-1` on `:8008`, `postgres-patroni-2` on `:8009`, and `postgres-mcp-exporter` on `:3004`; `pgBackRest` `stanza=main` runs inside `postgres-server`) |
| Password  | `postgres`        |
| User      | `postgres`        |

## Test Database Schema

| Table               | Rows | Key Columns                                                     | Special Types                                        | Primary Tool Groups       |
| ------------------- | ---- | --------------------------------------------------------------- | ---------------------------------------------------- | ------------------------- |
| `test_products`     | 15   | id, name, price                                                 | —                                                    | Core, Stats               |
| `test_orders`       | 20   | product_id FK→products, status                                  | —                                                    | Core, Stats, Transactions |
| `test_jsonb_docs`   | 3    | id                                                              | **metadata, settings, tags** (JSONB)                 | JSONB (20 tools)          |
| `test_articles`     | 3    | title, body, **search_vector**                                  | TSVECTOR + GIN index                                 | Text (13 tools)           |
| `test_measurements` | 500 (640 w/ resources) | sensor_id (INT 1-6), temperature, humidity, pressure            | —                                                    | Stats (19 tools)          |
| `test_embeddings`   | 50 (75 w/ resources)   | content, category, **embedding**                                | vector(384) + HNSW index                             | Vector (16 tools)         |
| `test_locations`    | 5 (25 w/ resources)    | name, **location**                                              | GEOMETRY POINT SRID 4326 + GIST                      | PostGIS (15 tools)        |
| `test_users`        | 3    | **username, email**                                             | CITEXT                                               | Citext (6 tools)          |
| `test_categories`   | 6    | name, **path**                                                  | LTREE + GIST index                                   | Ltree (8 tools)           |
| `test_secure_data`  | 0    | sensitive_data                                                  | BYTEA                                                | pgcrypto (9 tools)        |
| `test_events`       | 100  | event_type, event_date, payload (JSONB)                         | **PARTITION BY RANGE** (4 quarterly)                 | Partitioning, Partman     |
| `test_logs`         | 0 (50 w/ resources) | log_level, message, created_at                                  | **PARTITION BY RANGE** (no partitions — for partman) | Partman                   |
| `test_departments`  | 3    | name, budget                                                    | —                                                    | Introspection             |
| `test_employees`    | 5    | department_id FK CASCADE, manager_id FK self-ref SET NULL       | —                                                    | Introspection             |
| `test_projects`     | 2    | lead_id FK SET NULL, department_id FK RESTRICT                  | —                                                    | Introspection             |
| `test_assignments`  | 3    | employee_id FK CASCADE, project_id FK CASCADE, UNIQUE(emp,proj) | —                                                    | Introspection             |
| `test_audit_log`    | 3    | employee_id FK (**no PK, no index on FK** — intentional)        | —                                                    | Introspection             |
| `test_documents`    | 5    | \_id (TEXT PK), doc (JSONB)                                     | **doc** (JSONB)                                      | Docstore (9 tools)        |
| `test_lock_target`  | 1    | id (SERIAL PK), counter (INT DEFAULT 0), updated_at (TIMESTAMP DEFAULT NOW()) | —                                     | Resources (`test-resources.sql`) |

**Schema objects:** `test_schema`, `test_schema.order_seq` (starts 1000), `test_order_summary` (view), `test_get_order_count()` (function).

**Indexes:** `idx_orders_status`, `idx_orders_date`, `idx_articles_fts` (GIN), `idx_locations_geo` (GIST), `idx_categories_path` (GIST), HNSW on `test_embeddings.embedding`.

## Tool Groups (29 groups, 320 tools)

| Group         | Tools | Key Test Data                                                                                   |
| ------------- | ----- | ----------------------------------------------------------------------------------------------- |
| core          | 24+1  | `test_products`, `test_orders`                                                                  |
| transactions  | 8+1   | temp tables                                                                                     |
| jsonb         | 20+1  | `test_jsonb_docs` (nested paths, arrays), `test_events.payload`                                 |
| text          | 13+1  | `test_articles` (FTS, GIN index)                                                                |
| performance   | 24+1  | system catalogs                                                                                 |
| admin         | 13+1  | `test_products` (vacuum/analyze targets), `pg_server_config`, `pg_audit_search`                 |
| monitoring    | 9+1   | system catalogs                                                                                 |
| backup        | 12+1  | `test_products` (dump targets)                                                                  |
| schema        | 12+1  | `test_schema`, views, sequences, constraints                                                    |
| partitioning  | 6+1   | `test_events` (4 quarterly partitions)                                                          |
| stats         | 19+1  | `test_measurements` (500 rows; 640 w/ resources, 6 sensors)                                     |
| vector        | 16+1  | `test_embeddings` (384-dim, HNSW, 5 categories; 75 w/ resources)                                |
| postgis       | 15+1  | `test_locations` (5 cities: NYC, LA, Chicago, London, Tokyo; 25 w/ resources)                   |
| cron          | 8+1   | schedule/unschedule lifecycle                                                                   |
| partman       | 10+1  | `test_logs` (PARTITION BY RANGE, no child partitions yet, for partman to manage)                |
| kcache        | 7+1   | pg_stat_kcache system stats                                                                     |
| citext        | 6+1   | `test_users` (case-insensitive username/email)                                                  |
| ltree         | 8+1   | `test_categories` (electronics→phones→smartphones hierarchy)                                    |
| pgcrypto      | 9+1   | `test_secure_data`, encrypt/decrypt/hash cycles                                                 |
| security      | 9+1   | system catalogs (`pg_hba_file_rules`, `pg_stat_ssl`, `pg_roles`, `pg_settings`)                 |
| introspection | 6+1   | `test_departments→employees→projects→assignments` FK chain, cascade simulation, schema analysis |
| migration     | 6+1   | Migration tracking, SHA-256 dedup, rollback, history/status                                     |
| roles         | 12+1  | `pg_roles` catalog, role CRUD, privileges, RLS policies                                         |
| docstore      | 9+1   | `test_documents` (JSONB document CRUD, collection management, indexes)                          |
| replication   | 7+1   | `pg_stat_replication`, `pg_stat_wal_receiver`, replication slots, publications/subscriptions    |
| pgbouncer     | 11+1  | Opt-in PgBouncer admin console (`SHOW POOLS/STATS/CLIENTS/SERVERS/DATABASES/LISTS/CONFIG`)     |
| patroni       | 10+1  | Opt-in Patroni REST API (`status`, `cluster`, `health`, `config`, `history`, `switchover`)      |
| pgbackrest    | 10+1  | Opt-in pgBackRest CLI (`version`, `info`, `check`, `verify`, `backup`, `restore`)               |
| codemode      | 1     | `pg_execute_code` (`isolated-vm` V8 isolate sandbox)                                            |

## Conventions & Protocols

| Convention                    | Rule                                                                                                                                                                                                                                         |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Temp tables (basic)**       | `temp_*` prefix → drop after testing                                                                                                                                                                                                         |
| **Temp tables (stress)**      | `stress_*` prefix → drop after testing                                                                                                                                                                                                       |
| **Temp views**                | `test_view_*` prefix                                                                                                                                                                                                                         |
| **Temp schemas**              | `test_schema_*` prefix                                                                                                                                                                                                                       |
| **Temp functions**            | `test_func_*` prefix                                                                                                                                                                                                                         |
| **Reporting**                 | ❌ Fail, ⚠️ Issue, 📦 Payload. ✅ inline only, omit from final summary.                                                                                                                                                                      |
| **Error testing**             | Every tool: (a) domain error + (b) Zod `{}` error. Must return enriched `ErrorResponse` (`{success, error, code, category, suggestion?, recoverable}`), NOT raw MCP error. Zod errors must say `"Validation error: ..."`, NOT raw JSON array. |
| **Error items in checklists** | Marked with 🔴 prefix                                                                                                                                                                                                                        |
| **P154 pattern**              | All tools must return structured errors for nonexistent tables/schemas via `formatHandlerErrorResponse`                                                                                                                                              |
| **Split Schema**              | Verify `inputSchema` exposes parameters; verify aliases work via direct MCP calls                                                                                                                                                            |
| **Code mode**                 | Test both `pg_execute_code` and direct tool calls                                                                                                                                                                                            |
| **Post-test**                 | Clean up → plan fixes → implement → lint+typecheck → changelog → commit (no push) → re-test fixes via live MCP                                                                                                                               |
| **Database reset**            | Run `.\reset-database.ps1` after migration/partman testing or data pollution                                                                                                                                                                 |

## Agent Workflow

1. Read `postgres://help` resource (filter-aware JSON directory of enabled groups/tools) and `postgres://help/gotchas` (critical gotchas), plus relevant group help (`postgres://help/{group}`).
2. Read `test-preflight.md` and `Tool-Reference.md` for pre-flight checks and tool inventory.
3. Open target group from `test-tool-groups/test-tool-group-[name].md` (or `test-tool-groups-codemode/`).
4. Run checklist + explicit 🔴 error path and alias tests.
5. Clean up temp tables (`DROP TABLE IF EXISTS`).
6. Report findings returning proper handler errors (`{success: false, error, code, category, suggestion?, recoverable}`).
7. (Optional) Run stress tests sequentially from `test-advanced/test-tools-advanced-[name].md`.

## Automated Live E2E Coverage

- **Default `api` project (`pnpm run test:e2e`):** Covers **320 / 320** tools across all 29 groups (enforced mechanically by `src/__tests__/e2e-tool-coverage-gate.test.ts` in default Vitest with zero `test.skip()`). Opt-in ecosystem groups (`pgbouncer`, `patroni`, `pgbackrest`) run against deterministic loopback/container protocol stubs so default E2E requires zero extra containers.
- **Live ecosystem project (`pnpm run test:e2e:ecosystem`):** Runs `scripts/run-ecosystem-e2e.ts` to ensure Docker Compose `postgres-pgbouncer` (`127.0.0.1:6432`), `postgres-etcd`, `postgres-patroni-1` (`127.0.0.1:8008`), and `postgres-patroni-2` (`127.0.0.1:8009`) are running and `postgres-server` has `pgBackRest` (`stanza=main`), executes `tests/e2e/ecosystem-live.spec.ts` across all 3 live ecosystem groups (`pgbouncer`, `patroni`, `pgbackrest`), and stops only containers started by the runner (or when `--teardown` is passed).
