# postgres-mcp Tool Group Testing: [pgbackrest]

**ESSENTIAL INSTRUCTIONS**: Execute every numbered test using direct MCP tool calls (**NOT** Code Mode). Requires live pgBackRest config (`--pgbackrest-docker-container postgres-server --pgbackrest-docker-user postgres --pgbackrest-stanza main` or env `PGBACKREST_DOCKER_CONTAINER` / `PGBACKREST_DOCKER_USER` / `PGBACKREST_STANZA`). Any `PGBACKREST_NOT_CONFIGURED` response is a blocking **Infrastructure Absent** failure.

### pgbackrest Group-Specific Testing (10 tools + 1 codemode)

1. `pg_backrest_version` | 2. `pg_backrest_info` | 3. `pg_backrest_check` | 4. `pg_backrest_verify` | 5. `pg_backrest_archive_status`
6. `pg_backrest_backup` | 7. `pg_backrest_expire` | 8. `pg_backrest_stanza_create` | 9. `pg_backrest_stanza_upgrade` | 10. `pg_backrest_restore`

#### Deterministic Checklist
1. With config: `pg_backrest_version({})`, `pg_backrest_info({})`, `pg_backrest_check({})`, `pg_backrest_verify({})`, `pg_backrest_archive_status({})`
2. `pg_backrest_backup({type: "incr"})`, `pg_backrest_expire({})`, `pg_backrest_stanza_create({})`, `pg_backrest_stanza_upgrade({})` → verify structured response (or `PGBACKREST_*` error)
3. `pg_backrest_restore({})` → defaults to `{success: true, stanza, command: "restore", dryRun: true, plannedArgs: [...]}`
4. 🔴 `pg_backrest_restore({dryRun: false, confirm: true})` without `--allow-pgbackrest-restore` → `{success: false, error, code: "AUTHORIZATION_ERROR", category: "authorization", recoverable: false}`
5. 🔴 `pg_backrest_info({stanza: "--config=/etc/passwd"})` → structured validation error `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}` (and `{}` defaults cleanly on optional tools)
