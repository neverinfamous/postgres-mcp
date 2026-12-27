# postgres-mcp Code Mode Testing: [patroni]

> **Instructions**: Execute all checks in a single `pg_execute_code` script using `pg.patroni.*`.

1. Unconfigured fail-closed check: `pg.patroni.status()` → `{ success: false, code: "PATRONI_NOT_CONFIGURED" }`
2. Configured read checks: `pg.patroni.status()`, `pg.patroni.cluster()`, `pg.patroni.health({ check: "primary" })`, `pg.patroni.config()` (verify DCS credentials redacted), `pg.patroni.history()` and verify `metrics.tokenEstimate`
3. Configured admin checks: `pg.patroni.pause()`, `pg.patroni.resume()` → `{ success: true }` (or structured `PATRONI_*` error)
4. 🔴 `pg.patroni.failover({ candidate: "node2" })` (no `confirm: true`) → structured error `{ success: false, error, code, category, recoverable }`
5. 🔴 `pg.patroni.reinitialize({ force: false })` (no `confirm: true`) → structured error `{ success: false, error, code, category, recoverable }`
6. 🔴 `pg.patroni.switchover({})` → structured error `{ success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false }`
