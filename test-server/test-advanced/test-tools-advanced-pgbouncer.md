# Advanced Stress Test: PgBouncer (`pgbouncer`)

Execute exclusively in Code Mode (`pg_execute_code`) via `pg.pgbouncer.*` (shorthand aliases `pools`, `stats`, `clients`, `servers`, `databases`, `lists`, `config`, `reload`, `pause`, `resume`, `reconnect` → canonical `bouncer*`):
1. 🔴 Verify fail-closed `{success: false, error, code: "PGBOUNCER_NOT_CONFIGURED", category, recoverable}` when unset and clean structured error recovery when PgBouncer is unreachable.
2. Verify `pg.pgbouncer.config()` redacts `auth_file`, `auth_query`, and `*password*`/`*key*` keys, and verify `pg.pgbouncer.pools()`, `pg.pgbouncer.stats()`, `pg.pgbouncer.clients()`, `pg.pgbouncer.servers()`, `pg.pgbouncer.databases()`, and `pg.pgbouncer.lists()` return bounded structured payloads without leaking client/server credentials.
3. 🔴 Verify command injection payloads in `database` (`"app; SHUTDOWN"`, `"app\nRELOAD"`) are rejected with structured validation errors across `pg.pgbouncer.pause()`, `pg.pgbouncer.resume()`, and `pg.pgbouncer.reconnect()` (`pg.pgbouncer.reload()` takes no `database` parameter).
4. 🔴 Verify `pg_execute_code({ readonly: true, code: "return await pg.pgbouncer.reload()" })` (as well as `pg.pgbouncer.pause()`, `pg.pgbouncer.resume()`, and `pg.pgbouncer.reconnect()`) is blocked by the `AsyncLocalStorage` readonly barrier.
