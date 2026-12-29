# PgBouncer Tools (Opt-In)

Code Mode: `pg.pgbouncer.*` — `pools()`, `stats()`, `clients()`, `servers()`, `databases()`, `lists()`, `config()`, `reload()`, `pause()`, `resume()`, `reconnect()`.

Requires opt-in configuration (`--pgbouncer <url>` / `PGBOUNCER_URL` or `--pgbouncer-host` / `PGBOUNCER_HOST`). Returns `PGBOUNCER_NOT_CONFIGURED` when unconfigured.

- **Read-Only (`read` scope)**:
  - `pools()` (`pg_bouncer_pools`): `SHOW POOLS` (`cl_active`, `cl_waiting`, `sv_active`, `sv_idle`, `maxwait`).
  - `stats({ mode?: "all"|"totals"|"averages" })` (`pg_bouncer_stats`): Throughput & query/transaction wait stats.
  - `clients({ database?, user?, state?, limit? })` (`pg_bouncer_clients`): Connected clients (default limit 50, max 200).
  - `servers({ database?, state?, limit? })` (`pg_bouncer_servers`): Backend PostgreSQL connections.
  - `databases()` (`pg_bouncer_databases`): Configured pools, sizes, and paused/disabled state.
  - `lists()` (`pg_bouncer_lists`): Combined `SHOW LISTS`, `SHOW MEM`, and `SHOW VERSION`.
  - `config({ pattern? })` (`pg_bouncer_config`): Active settings with auth/password/key values redacted. Pass `pattern` (case-insensitive substring on `key`) to avoid large (~15K-token) unfiltered responses.
- **Admin Control (`admin` scope, blocked in `readonly`)**:
  - `reload()` (`pg_bouncer_reload`): `RELOAD` config from disk.
  - `pause({ database? })` (`pg_bouncer_pause`): Gracefully pause a pool or all pools.
  - `resume({ database? })` (`pg_bouncer_resume`): Resume paused pool(s).
  - `reconnect({ database? })` (`pg_bouncer_reconnect`): Gracefully cycle backend server connections.
