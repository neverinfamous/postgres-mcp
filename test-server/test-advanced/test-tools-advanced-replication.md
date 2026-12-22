# Advanced Stress Test: Replication (`replication`)

Execute exclusively in Code Mode (`pg_execute_code`) via `pg.replication.*`:
1. Verify `pg.replication.replicationLag({ limit: 1 })` and `pg.replication.replicationSlots({ limit: 1 })` enforce bounded payload caps and `metrics.tokenEstimate`.
2. Verify `pg.monitoring.replicationStatus()` and `pg.monitoring.recoveryStatus()` backward-compatibility aliases return identical payloads to `pg.replication.status()` and `pg.replication.recoveryStatus()`.
3. Verify `pg.replication.walStatus()`, `pg.replication.walReceiver()`, and `pg.replication.logicalReplication()` never expose raw passwords or `sslkey` tokens in `conninfo`/`subconninfo` and handle non-primary/standby roles cleanly.
4. Verify invalid `slotType` and negative `limit` values return structured `{ success: false }` errors.
