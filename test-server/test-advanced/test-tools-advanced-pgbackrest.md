# Advanced Stress Test: pgBackRest (`pgbackrest`)

Execute exclusively in Code Mode (`pg_execute_code`) via `pg.pgbackrest.*` (shorthand aliases `version`, `info`, `check`, `verify`, `archiveStatus`, `backup`, `expire`, `stanzaCreate`, `stanzaUpgrade`, `restore` → canonical `backrest*`):
1. 🔴 Verify fail-closed `{success: false, error, code: "PGBACKREST_NOT_CONFIGURED", category, recoverable}` when unset across `pg.pgbackrest.version()`, `pg.pgbackrest.info()`, `pg.pgbackrest.check()`, `pg.pgbackrest.verify()`, `pg.pgbackrest.archiveStatus()`, `pg.pgbackrest.backup()`, `pg.pgbackrest.expire()`, `pg.pgbackrest.stanzaCreate()`, `pg.pgbackrest.stanzaUpgrade()`, and `pg.pgbackrest.restore()`.
2. 🔴 Verify option-injection strings in `stanza`, `set`, `target`, and `targetPath` are rejected before process spawn.
3. Verify `pg.pgbackrest.restore({})` defaults to `dryRun: true` (`command: "restore"`, `plannedArgs: [...]`) and live restore is blocked unless `--allow-pgbackrest-restore`, `confirm: true`, and an `ALLOWED_IO_ROOTS`-confined `targetPath` are all satisfied.
4. 🔴 Verify readonly Code Mode blocks `pg.pgbackrest.backup()`, `pg.pgbackrest.expire()`, `pg.pgbackrest.stanzaCreate()`, `pg.pgbackrest.stanzaUpgrade()`, and live `pg.pgbackrest.restore()`.
