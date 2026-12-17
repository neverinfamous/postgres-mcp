# postgres-mcp Code Mode Testing: [pgbouncer]

Execute all checks in a single `pg_execute_code` script using `pg.pgbouncer.*` (and shorthand aliases `pools`, `stats`, `clients`, `servers`, `databases`, `lists`, `config`, `reload`, `pause`, `resume`, `reconnect`).

1. Unconfigured fail-closed check: `pg.pgbouncer.pools()` → `{ success: false, code: "PGBOUNCER_NOT_CONFIGURED" }`
2. Configured read checks: `pools()`, `stats({ mode: "totals" })`, `clients({ limit: 10 })`, `servers({ limit: 10 })`, `databases()`, `lists()`, `config()` (verify `auth_file` / `auth_query` redacted)
3. Configured admin check: `pg.pgbouncer.reload()` → `{ success: true, command: "RELOAD" }`
4. 🔴 `pg.pgbouncer.pause({ database: "bad; SHUTDOWN" })` → structured error `{ success: false }`
