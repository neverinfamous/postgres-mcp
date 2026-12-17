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
3. `pg_replication_lag({limit: 10})` → verify `{role}` and lag fields
4. `pg_replication_slots({slotType: "all"})` → verify `{slots, count, activeCount, inactiveCount}`
5. `pg_wal_status({})` → verify `{inRecovery, wal, archiver, settings}`
6. `pg_wal_receiver({})` → verify `{active: boolean, receiver}` and zero plaintext passwords in `conninfo`
7. `pg_logical_replication({})` → verify `{publications, subscriptions, publicationCount, subscriptionCount}` and redacted `subconninfo`
8. 🔴 `pg_replication_slots({slotType: "invalid"})` → verify structured handler error `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}`
9. 🔴 `pg_replication_lag({limit: -1})` → verify structured handler error `{success: false, error, code, category, recoverable}` (Zod bounds check; `{}` defaults cleanly on optional tools)
