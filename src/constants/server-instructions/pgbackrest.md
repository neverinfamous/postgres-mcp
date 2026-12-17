# pgBackRest Tools (Opt-In)

Code Mode: `pg.pgbackrest.*` — `version()`, `info()`, `check()`, `verify()`, `archiveStatus()`, `backup()`, `expire()`, `stanzaCreate()`, `stanzaUpgrade()`, `restore()`.

Requires opt-in configuration (`--pgbackrest-stanza` / `PGBACKREST_STANZA`, `--pgbackrest-config` / `PGBACKREST_CONFIG`, or `--pgbackrest-path` / `PGBACKREST_PATH`). Executes via `spawn` (`shell: false`, minimal env allowlist, 5 MiB output cap).

- **Read-Only (`read` scope)**:
  - `version()` (`pg_backrest_version`): Binary version check.
  - `info({ stanza?, set? })` (`pg_backrest_info`): `info --output=json` backup inventory & WAL archive range.
  - `check({ stanza? })` (`pg_backrest_check`): Validate stanza & WAL archiving pipeline.
  - `verify({ stanza?, set? })` (`pg_backrest_verify`): Verify repository backup/WAL checksums.
  - `archiveStatus({ stanza? })` (`pg_backrest_archive_status`): Correlate pgBackRest archive range + latest backup with PG `pg_stat_archiver`.
- **Lifecycle & Guarded PITR Restore (`admin` scope, blocked in `readonly`)**:
  - `backup({ stanza?, type?: "full"|"diff"|"incr" })` (`pg_backrest_backup`): Execute physical backup.
  - `expire({ stanza?, dryRun? })` (`pg_backrest_expire`): Apply retention expiration.
  - `stanzaCreate({ stanza? })` / `stanzaUpgrade({ stanza? })`: Initialize or upgrade stanza metadata.
  - `restore({ stanza?, set?, targetType?, target?, targetAction?, targetPath?, delta?, dryRun?, confirm? })` (`pg_backrest_restore`): Defaults to `dryRun: true` (plan only). Live restore (`dryRun: false`) requires `--allow-pgbackrest-restore`, `confirm: true`, and `targetPath` inside `ALLOWED_IO_ROOTS`.
