# Advanced Stress Test: Patroni (`patroni`)

Execute exclusively in Code Mode (`pg_execute_code`) via `pg.patroni.*`:
1. 🔴 Verify fail-closed `PATRONI_NOT_CONFIGURED` when unset across `pg.patroni.status()`, `pg.patroni.cluster()`, `pg.patroni.history()`, `pg.patroni.health()`, and `pg.patroni.config()`, and verify out-of-range `memberIndex` returns a structured validation error.
2. Verify `pg.patroni.health({ check: "replica" })` handles HTTP `503` cleanly as `{ healthy: false, statusCode: 503 }` without throwing.
3. Verify `pg.patroni.config()` recursively redacts `authentication`, `superuser`, `replication`, `rewind`, `passfile`, `password`, and `token`.
4. 🔴 Verify `pg.patroni.failover()` and `pg.patroni.reinitialize()` refuse execution without `confirm: true`, verify `pg.patroni.switchover()` rejects missing/invalid `leader` or `scheduledAt` with `VALIDATION_ERROR`, and verify readonly Code Mode blocks `pg.patroni.pause()`/`pg.patroni.resume()`/`pg.patroni.switchover()`/`pg.patroni.failover()`/`pg.patroni.reinitialize()`.
