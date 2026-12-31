# postgres-mcp Tool Group Testing: [patroni]

**ESSENTIAL INSTRUCTIONS**: Execute every numbered test using direct MCP tool calls (**NOT** Code Mode). Requires live 2-node Patroni HA (`--patroni-urls` / `PATRONI_URLS`). Any `PATRONI_NOT_CONFIGURED` response is a blocking **Infrastructure Absent** failure.

### patroni Group-Specific Testing (10 tools + 1 codemode)

1. `pg_patroni_status` | 2. `pg_patroni_cluster` | 3. `pg_patroni_health` | 4. `pg_patroni_config` | 5. `pg_patroni_history`
6. `pg_patroni_switchover` | 7. `pg_patroni_failover` | 8. `pg_patroni_reinitialize` | 9. `pg_patroni_pause` | 10. `pg_patroni_resume`

#### Deterministic Checklist
1. With `--patroni-urls`: `pg_patroni_status({})`, `pg_patroni_cluster({})` (verify 2 members: 1 leader + 1 replica), `pg_patroni_health({check: "primary"})` (200 or 503 parsed cleanly), `pg_patroni_history({})`
2. `pg_patroni_config({})` → verify `authentication`/`superuser`/`replication`/`password` keys are `[REDACTED]`
3. `pg_patroni_pause({})` & `pg_patroni_resume({})` → verify `{success: true}` (always resume in `finally`)
4. Live 2-node switchover: `pg_patroni_switchover({leader: "<current_leader>", candidate: "<current_replica>"})` → verify leadership swaps, then switch back
5. 🔴 `pg_patroni_failover({candidate: "node2"})` (missing `confirm`) → structured handler error `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}`; `pg_patroni_failover({candidate: "node2", confirm: false})` → structured handler error `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}`
6. 🔴 `pg_patroni_reinitialize({})` (missing `confirm`; schema accepts `force`, `confirm`, `memberIndex` — no `member` param) → structured handler error `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}`; `pg_patroni_reinitialize({confirm: false})` → structured handler error `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}`
7. 🔴 `pg_patroni_switchover({})` (missing `leader`) → structured handler error `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}`
