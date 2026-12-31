# postgres-mcp Code Mode Testing: [pgbouncer]

> **Instructions**: Execute all checks in a single `pg_execute_code` script using `pg.pgbouncer.*` (shorthand aliases `pools`, `stats`, `clients`, `servers`, `databases`, `lists`, `config`, `reload`, `pause`, `resume`, `reconnect` resolve to canonical `bouncerPools`, `bouncerStats`, `bouncerClients`, `bouncerServers`, `bouncerDatabases`, `bouncerLists`, `bouncerConfig`, `bouncerReload`, `bouncerPause`, `bouncerResume`, `bouncerReconnect`).

1. Unconfigured fail-closed check: `pg.pgbouncer.pools()` → `{ success: false, code: "PGBOUNCER_NOT_CONFIGURED" }`
2. Configured read checks: `pg.pgbouncer.pools()`, `pg.pgbouncer.stats({ mode: "totals" })`, `pg.pgbouncer.clients({ limit: 10 })`, `pg.pgbouncer.servers({ limit: 10 })`, `pg.pgbouncer.databases()`, `pg.pgbouncer.lists()`, `pg.pgbouncer.config({ pattern: "auth" })` (verify `auth_file` / `auth_query` redacted; avoids ~15K-token unfiltered `SHOW CONFIG`)
3. Configured admin checks: `pg.pgbouncer.reload()`, `pg.pgbouncer.pause()` / `pg.pgbouncer.resume()` (wrap in `try { await pg.pgbouncer.pause(); } finally { await pg.pgbouncer.resume(); }` so a mid-script failure never leaves the pooler paused), `pg.pgbouncer.reconnect()` → `{ success: true, command: "..." }` and verify `metrics.tokenEstimate`
4. 🔴 `pg.pgbouncer.pause({ database: "bad; SHUTDOWN" })` → structured error `{ success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false }`
5. 🔴 `pg.pgbouncer.clients({ limit: "abc" })` → structured error `{ success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false }` (Zod validation; `{}` defaults cleanly)
