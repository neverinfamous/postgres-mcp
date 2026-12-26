---
name: postgres
metadata:
  version: "2.0.1"
  tags: "agent-skill"
compatibility: "PostgreSQL 17-19, Node.js >=24, pg >=8.23"
description: |
  PostgreSQL 17-19 and node-postgres (pg 8.23+) production standards: parameterized queries, connection pooling, TLS/SCRAM, query pipelining, composite/partial/HNSW indexes, JSONB/SQL-JSON, UUIDv7, Async I/O, RLS, and zero-downtime migrations. Use when designing PostgreSQL schemas, queries, pools, indexes, or migrations; triggers on PostgreSQL, postgres, pg, psql, pgvector. Require explicit PostgreSQL engine name; Do NOT use for SQLite, MySQL, Redis, ProxySQL (proxysql), or ORM migrations (e.g., Drizzle ORM).
---

# PostgreSQL Production Standards

Operational and security standards for PostgreSQL (`17`–`19`) and `node-postgres` (`pg >=8.23`), balancing query safety, low-lock migrations, driver correctness, and modern storage/indexing features.

## 1. Security & HITL Gates

- **Explicit Engine Confirmation**: Require the user to name PostgreSQL explicitly before designing schemas or queries; never assume PostgreSQL on generic "database" requests.
- **HITL Destructive & Privileged Operations Gate**: Require explicit user confirmation before executing `DROP TABLE`, `TRUNCATE TABLE`, `DROP DATABASE`, `DROP SCHEMA ... CASCADE`, `ALTER TABLE ... DROP COLUMN`, `ALTER ROLE`/`GRANT SUPERUSER`, `DISABLE ROW LEVEL SECURITY`, `ALTER SYSTEM`, or unguarded `UPDATE`/`DELETE` statements.
- **Strict Parameterization**: Use positional query parameters (`$1, $2, ...`) for every data value; never interpolate variables into SQL strings. Validate dynamic table, column, or schema identifiers against an explicit allowlist and quote with `quote_ident()` / `format('%I', ...)`.
- **Row-Level Security (RLS)**: Enable default-deny isolation on multi-tenant tables with both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` (without `FORCE`, table owners bypass policies). Pin `SET search_path = pg_catalog, <owning_schema>, pg_temp` (with `pg_temp` explicitly last, or `SET search_path = ''` with schema-qualified references) on `SECURITY DEFINER` functions to prevent search-path hijacking.
- **Read-Only & MCP Hygiene**: Enforce fail-closed read-only checks (rejecting mutating CTEs, DDL, `COPY`, `ANALYZE`, and `VACUUM` in read-only sessions) and redact inline connection credentials from logs and error payloads. Prefer structured `postgres-mcp` tools or Code Mode over raw `psql` shell piping when available.

## 2. Querying & Transaction Discipline

- **Explicit Columns**: Select only the columns you need instead of `SELECT *` so schema changes do not break consumers or inflate network/TOAST I/O.
- **N+1 Avoidance**: Batch lookups via `JOIN`, `= ANY($1::type[])`, `unnest($1::...)`, or `DataLoader` rather than issuing per-row queries inside loops.
- **Guarded Mutations**: Include a deterministic `WHERE` predicate on every `UPDATE` and `DELETE`.
- **Bounded Transactions & Timeouts**: Keep `BEGIN; ... COMMIT;` transactions short to minimize lock contention. Set a defensive `statement_timeout` (e.g., `30_000` ms default), `idle_in_transaction_session_timeout`, and a tight `lock_timeout` during migrations so stalled queries cannot wedge application pools.
- **Plan Verification**: Run `EXPLAIN (ANALYZE, BUFFERS)` on non-trivial queries locally to catch sequential scans, bad row estimates, and temp disk spills early.

## 3. Node.js `pg` Driver & Connection Pooling (`v8.21–8.23+`)

- **Pool Lifecycle**: Use a shared `pg.Pool` with explicit `max`, `idleTimeoutMillis`, `connectionTimeoutMillis`, `statement_timeout`, and `application_name`. Always attach a `pool.on('error', ...)` listener so idle backend disconnects do not crash Node.js, release checked-out `PoolClient` handles in `finally` (passing `err` to `client.release(err)` when broken or holding dirty transaction state), and drain via `await pool.end()` on shutdown.
- **TLS & SASL Hardening**: Enforce `ssl: { rejectUnauthorized: true }` in production (`pg@8.23.1` also validates server certificates against the host when connecting by IP). On PostgreSQL `17+`, enable `sslnegotiation: 'direct'` (or `PGSSLNEGOTIATION=direct`, `pg@8.22+`) to start TLS immediately with `postgresql` ALPN and skip the extra `SSLRequest` round-trip. Keep `scramMaxIterations` bounded (`pg@8.21+`, default `100000`) to prevent PBKDF2 CPU exhaustion from untrusted servers.
- **Opt-In Query Pipelining (`pg@8.23+`)**: Pass `pipeline: true` to `new Client({ pipeline: true })` or `new Pool({ pipeline: true })` (which configures each created `PoolClient`; check out a client via `await pool.connect()` for concurrent `client.query()` batches, since `pool.query()` acquires a separate client per call) for `2–3x` throughput.
  - Portal-based queries (`pg-cursor`, `pg-query-stream`, or `rows`-limited portals) are rejected in pipeline mode, and un-awaited sequential `client.query()` queuing on a single client is deprecated for removal in `pg@9.0` (always `await` or pipeline explicitly).
- **Client State & Date Hygiene**: Inspect `client.getTransactionStatus()` (`'I'` idle, `'T'` in transaction, `'E'` failed transaction; `pg@8.21+`) before reusing pooled clients after custom helpers. Never serialize invalid `Date` objects (`Number.isNaN(d.getTime())`) into query parameters (deprecated in `pg@8.23.1`).

## 4. Indexing & Zero-Downtime Migrations

- **Partial & Composite Indexes**: Index selectively based on workload cardinality. Use partial indexes (`CREATE INDEX idx_active_users ON users(email) WHERE active = true;`) for skewed predicates, place equality columns ahead of sort/range columns in composite indexes, and add `INCLUDE (...)` columns for index-only scans.
- **Zero-Downtime Index Builds**: Run `CREATE INDEX CONCURRENTLY` (outside a `BEGIN ... COMMIT` block) on live tables to avoid blocking writes with `SHARE` locks. Because a failed concurrent build leaves an `INVALID` index behind, verify and `DROP INDEX CONCURRENTLY` before retrying.
- **Low-Lock DDL**: Set `lock_timeout` before `ALTER TABLE` on busy tables. Adding columns with non-volatile `DEFAULT` values is metadata-only in modern PostgreSQL; add `CHECK` or `FOREIGN KEY` constraints with `NOT VALID` first, then run `VALIDATE CONSTRAINT` in a separate transaction.

## 5. Modern PostgreSQL (`17`–`19`), JSONB & `pgvector`

- **SQL/JSON (`PostgreSQL 17+`)**: Prefer ISO SQL/JSON functions (`JSON_TABLE`, `JSON_VALUE`, `JSON_QUERY`) over nested `->`/`->>` chains when projecting JSON into relational columns or views.
- **JSONB Indexing & TOAST Avoidance**: Standard GIN indexes accelerate containment (`@>`), not `->>` equality — create `B-tree` expression indexes for `->>` lookups or `jsonb_path_ops` GIN for containment. To avoid TOAST decompression overhead on hot fields inside large JSONB blobs, expose them as generated columns.
- **Virtual Generated Columns (`PostgreSQL 18+`)**: `GENERATED ALWAYS AS (...) VIRTUAL` is the default generated column mode (`18+`), computing values on read without disk storage, while `STORED` or indexed expression/generated columns persist hot derivations.
- **Native `uuidv7()` (`PostgreSQL 18+`)**: Prefer time-ordered `uuidv7()` (RFC 9562; supports optional `shift interval`, `uuid_extract_timestamp()`, and `uuid_extract_version()`) over random `uuidv4()` (`gen_random_uuid()`) for B-tree primary keys to prevent page splits and index bloat.
- **Asynchronous I/O (`PostgreSQL 18–19`)**: Tune `io_method` (`io_uring` on Linux kernels with support, or `worker` fallback; inspect `pg_aios`) to accelerate sequential scans, bitmap heap scans, and `VACUUM`; PostgreSQL `19` replaces static `io_workers` (removed — fatal startup error if left in `postgresql.conf`) with auto-scaling (`io_min_workers` / `io_max_workers`).
- **`pgvector` & High Availability**: Default to `HNSW` indexes for vector/RAG search, raise `maintenance_work_mem` (`1–2 GB+`) during HNSW index builds to avoid disk spills, and use `halfvec` / binary quantization to cut index memory. Standardize HA stacks around **Patroni + etcd + PgBouncer + HAProxy**.
