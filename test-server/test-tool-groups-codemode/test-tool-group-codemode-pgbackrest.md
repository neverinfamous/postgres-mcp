# postgres-mcp Code Mode Testing: [pgbackrest]

> **Instructions**: Execute all checks in a single `pg_execute_code` script using `pg.pgbackrest.*` (shorthand aliases `version`, `info`, `check`, `verify`, `archiveStatus`, `backup`, `expire`, `stanzaCreate`, `stanzaUpgrade`, `restore` resolve to canonical `backrestVersion`, `backrestInfo`, `backrestCheck`, `backrestVerify`, `backrestArchiveStatus`, `backrestBackup`, `backrestExpire`, `backrestStanzaCreate`, `backrestStanzaUpgrade`, `backrestRestore`). Requires live config (`--pgbackrest-docker-container postgres-server --pgbackrest-docker-user postgres --pgbackrest-stanza main` / `PGBACKREST_DOCKER_USER=postgres`). Any `PGBACKREST_NOT_CONFIGURED` response is a blocking **Infrastructure Absent** failure.

1. Configured read checks: `pg.pgbackrest.version()`, `pg.pgbackrest.info()`, `pg.pgbackrest.check()`, `pg.pgbackrest.verify()`, `pg.pgbackrest.archiveStatus()` and verify `metrics.tokenEstimate`
2. Configured write/admin checks: `pg.pgbackrest.backup({ type: "incr" })`, `pg.pgbackrest.expire()`, `pg.pgbackrest.stanzaCreate()`, `pg.pgbackrest.stanzaUpgrade()` → structured response (or `PGBACKREST_*` error)
3. Dry-run restore default: `pg.pgbackrest.restore({})` → `{ success: true, stanza, command: "restore", dryRun: true, plannedArgs: [...] }`
4. 🔴 Live restore without `--allow-pgbackrest-restore`: `pg.pgbackrest.restore({ dryRun: false, confirm: true })` → `{ success: false, error, code: "AUTHORIZATION_ERROR", category: "authorization", recoverable: false }`
5. 🔴 Option injection check: `pg.pgbackrest.info({ stanza: "--config=/etc/passwd" })` → structured error `{ success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false }` (and `{}` defaults cleanly)
