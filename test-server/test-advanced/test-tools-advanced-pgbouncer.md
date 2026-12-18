# Advanced Stress Test: PgBouncer (`pgbouncer`)

Execute exclusively in Code Mode (`pg_execute_code`) via `pg.pgbouncer.*`:
1. Verify fail-closed `PGBOUNCER_NOT_CONFIGURED` when unset and clean error recovery when PgBouncer is unreachable.
2. Verify `pg.pgbouncer.config()` redacts `auth_file`, `auth_query`, and `*password*`/`*key*` keys, and verify `pools()`, `stats()`, `clients()`, `servers()`, `databases()`, and `lists()` return bounded structured payloads without leaking client/server credentials.
3. Verify command injection payloads in `database` (`"app; SHUTDOWN"`, `"app\nRELOAD"`) are rejected with structured validation errors across `pause`, `resume`, `reconnect`, and `reload`.
4. Verify `pg_execute_code({ readonly: true, code: "return await pg.pgbouncer.reload()" })` (as well as `pause`, `resume`, and `reconnect`) is blocked by the `AsyncLocalStorage` readonly barrier.
