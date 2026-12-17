# postgres-mcp Code Mode Testing: [patroni]

Execute all checks in a single `pg_execute_code` script using `pg.patroni.*`.

1. Unconfigured fail-closed check: `pg.patroni.status()` → `{ success: false, code: "PATRONI_NOT_CONFIGURED" }`
2. Configured read checks: `status()`, `cluster()`, `health({ check: "primary" })`, `config()` (verify DCS credentials redacted), `history()`
3. 🔴 `pg.patroni.failover({ candidate: "node2" })` (no `confirm: true`) → structured error `{ success: false }`
4. 🔴 `pg.patroni.reinitialize({ member: "node2" })` (no `confirm: true`) → structured error `{ success: false }`
5. 🔴 `pg.patroni.switchover({})` → structured error `{ success: false }`
