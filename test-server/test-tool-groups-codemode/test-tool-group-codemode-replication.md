# postgres-mcp Code Mode Testing: [replication]

> **Instructions**: Execute all checks in a single `pg_execute_code` script using `pg.replication.*` and return `{ failures, success: failures.length === 0 }`.

1. `pg.replication.replicationStatus()` and backward-compatible `pg.monitoring.replicationStatus()`
2. `pg.replication.recoveryStatus()` and backward-compatible `pg.monitoring.recoveryStatus()`
3. `pg.replication.replicationLag({})`
4. `pg.replication.replicationSlots({})`
5. `pg.replication.walStatus()`
6. `pg.replication.walReceiver()` (verify `conninfo` redaction when active)
7. `pg.replication.logicalReplication()` (verify `subconninfo` redaction when subscriptions exist)
8. 🔴 `pg.replication.replicationSlots({ slotType: "invalid" })` → structured error `{ success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false }`
9. 🔴 `pg.replication.replicationSlots({ limit: -1 })` → structured error `{ success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false }` (Zod bounds check)
