# postgres-mcp Code Mode Testing: [patroni]

> **Instructions**: Execute all checks in a single `pg_execute_code` script using `pg.patroni.*`. Any `PATRONI_NOT_CONFIGURED` response is a blocking **Infrastructure Absent** failure.

1. Configured read checks: `pg.patroni.status()`, `pg.patroni.cluster()` (2 members: 1 leader + 1 replica), `pg.patroni.health({ check: "primary" })`, `pg.patroni.config()` (verify DCS credentials redacted), `pg.patroni.history()` and verify `metrics.tokenEstimate`
2. Configured admin checks: `pg.patroni.pause()`, `pg.patroni.resume()` (always resume in `finally`) → `{ success: true }`
3. Live 2-node switchover: `pg.patroni.switchover({ leader: "<current_leader>", candidate: "<current_replica>" })` → verify leadership swaps, then switch back
4. 🔴 `pg.patroni.failover({ candidate: "node2" })` (no `confirm: true`) → structured error `{ success: false, error, code, category, recoverable }`
5. 🔴 `pg.patroni.reinitialize({ force: false })` (no `confirm: true`) → structured error `{ success: false, error, code, category, recoverable }`
6. 🔴 `pg.patroni.switchover({})` → structured error `{ success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false }`
