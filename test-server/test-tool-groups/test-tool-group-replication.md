# postgres-mcp Tool Group Testing: [replication]

**ESSENTIAL INSTRUCTIONS**: Execute every numbered test using direct MCP tool calls (**NOT** Code Mode). Report ❌ failures, ⚠️ issues, and 📦 oversized payloads.

### replication Group-Specific Testing (7 tools + 1 codemode)

1. `pg_replication_status`
2. `pg_recovery_status`
3. `pg_replication_lag`
4. `pg_replication_slots`
5. `pg_wal_status`
6. `pg_wal_receiver`
7. `pg_logical_replication`

#### Deterministic Checklist
1. `pg_replication_status({})` → verify `{role: "primary"|"replica"}`
2. `pg_recovery_status({})` → verify `{in_recovery: boolean}`
3. `pg_replication_lag({})` → verify `{role, replicas, maxReplayLagBytes}` on primary (or `{role, replayLagSeconds, maxReplayLagBytes, receiveLsn, replayLsn}` on replica; optional filter is `applicationName`, not `limit`)
4. `pg_replication_slots({})` → verify `{slots, count, activeCount, inactiveCount}` (omit `slotType` for all; valid `slotType` values are `"physical" | "logical"`)
5. `pg_wal_status({})` → verify `{role, currentLsn, currentWalFile, walStats, archiverStats}`
6. `pg_wal_receiver({})` → verify `{inRecovery: boolean, configured: boolean, receiver}` and zero plaintext passwords in `conninfo`
7. `pg_logical_replication({})` → verify `{publications, publicationTables, subscriptions, subscriptionStats}` and redacted `subconninfo`
8. 🔴 `pg_replication_slots({slotType: "invalid"})` → verify structured handler error `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}` (`ReplicationSlotsSchemaBase` types `slotType` as `z.string().optional()`; enum constraint `"physical" | "logical"` runs in `ReplicationSlotsSchema`)
9. 🔴 `pg_replication_slots({limit: -1})` → verify structured handler error `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}` (Zod bounds check; `{}` defaults cleanly on optional tools)
