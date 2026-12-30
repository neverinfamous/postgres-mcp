# postgres-mcp Tool Group Testing: [pgbouncer]

**ESSENTIAL INSTRUCTIONS**: Execute every numbered test using direct MCP tool calls (**NOT** Code Mode). Requires opt-in `--pgbouncer` / `PGBOUNCER_URL` (verify `PGBOUNCER_NOT_CONFIGURED` when unset).

### pgbouncer Group-Specific Testing (11 tools + 1 codemode)

1. `pg_bouncer_pools` | 2. `pg_bouncer_stats` | 3. `pg_bouncer_clients` | 4. `pg_bouncer_servers`
5. `pg_bouncer_databases` | 6. `pg_bouncer_lists` | 7. `pg_bouncer_config`
8. `pg_bouncer_reload` | 9. `pg_bouncer_pause` | 10. `pg_bouncer_resume` | 11. `pg_bouncer_reconnect`

#### Deterministic Checklist
1. Without `--pgbouncer`: `pg_bouncer_pools({})` → `{success: false, code: "PGBOUNCER_NOT_CONFIGURED"}`
2. With `--pgbouncer`: `pg_bouncer_pools({})`, `pg_bouncer_stats({mode: "totals"})`, `pg_bouncer_clients({limit: 10})`, `pg_bouncer_servers({limit: 10})`, `pg_bouncer_databases({})`, `pg_bouncer_lists({})`
3. `pg_bouncer_config({pattern: "auth"})` → verify `auth_file` / `auth_query` values are `"********"` (note: unfiltered `{}` returns ~15K tokens due to per-cell nonce fencing)
4. `pg_bouncer_reload({})` → `{success: true, command: "RELOAD"}`
5. `pg_bouncer_pause({})` & `pg_bouncer_resume({})` & `pg_bouncer_reconnect({})` → verify `{success: true}` (or structured `CONNECTION_ERROR`, e.g. when pooler is not paused/suspended; always resume in `finally`)
6. 🔴 `pg_bouncer_pause({database: "bad; SHUTDOWN"})` → structured validation error `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}`
7. 🔴 `pg_bouncer_clients({limit: "abc"})` → structured validation error `{success: false, error, code, category, recoverable}` (no raw `-32602` leak; `{}` defaults cleanly on optional tools)
8. Under `--readonly`: `pg_bouncer_reload({})` → blocked with structured read-only error `{success: false, error, code, category, recoverable}`
