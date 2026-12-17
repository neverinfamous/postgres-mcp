# Replication Tools

Code Mode: `pg.replication.*` — `status()`, `recoveryStatus()`, `lag()`, `slots()`, `walStatus()`, `walReceiver()`, `logicalReplication()` (all 7 tools are read-only, OAuth `read` scope).

- `status()` (`pg_replication_status`): Primary `pg_stat_replication` standbys or replica receive/replay LSN and replay lag.
- `recoveryStatus()` (`pg_recovery_status`): `pg_is_in_recovery()` and `last_replay_timestamp`.
- `lag({ applicationName? })` (`pg_replication_lag`): Byte lag (`pg_wal_lsn_diff`) and duration lag (`write_lag`, `flush_lag`, `replay_lag`) per standby or local replica.
- `slots({ slotType?, activeOnly?, limit? })` (`pg_replication_slots`): Physical/logical replication slots, active status, `wal_status`, `safe_wal_size`, and `retained_wal_bytes`.
- `walStatus()` (`pg_wal_status`): Current/received WAL LSN, active WAL segment file, `pg_stat_wal`, and `pg_stat_archiver`.
- `walReceiver()` (`pg_wal_receiver`): Replica `pg_stat_wal_receiver` upstream connection diagnostics (`conninfo` credentials redacted).
- `logicalReplication({ includeTables?, limit? })` (`pg_logical_replication`): `pg_publication`, `pg_publication_tables`, `pg_subscription` (`subconninfo` redacted), and `pg_stat_subscription` workers.

Aliases: `replicationStatus`→`status`, `replicationLag`→`lag`, `replicationSlots`→`slots`, `logical`→`logicalReplication`.
Top-Level Aliases: `pg.replicationStatus()`, `pg.recoveryStatus()`, `pg.replicationLag()`, `pg.replicationSlots()`, `pg.walStatus()`, `pg.walReceiver()`, `pg.logicalReplication()`.
