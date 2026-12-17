# Advanced Stress Test: PgBouncer (`pgbouncer`)

Execute exclusively in Code Mode (`pg_execute_code`) via `pg.pgbouncer.*`:
1. Verify fail-closed `PGBOUNCER_NOT_CONFIGURED` when unset and clean error recovery when PgBouncer is unreachable.
2. Verify `pg.pgbouncer.config()` redacts `auth_file`, `auth_query`, and `*password*`/`*key*` keys.
3. Verify command injection payloads in `database` (`"app; SHUTDOWN"`, `"app\nRELOAD"`) are rejected with structured validation errors.
4. Verify `pg_execute_code({ readonly: true, code: "return await pg.pgbouncer.reload()" })` is blocked by the `AsyncLocalStorage` readonly barrier.
