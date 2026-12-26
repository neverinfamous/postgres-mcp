# Backup Tools

Core: `dumpTable()`, `dumpSchema()`, `copyExport()`, `copyImport()`, `createBackupPlan()`, `restoreCommand()`, `physical()`, `restoreValidate()`, `scheduleOptimize()`, `auditListBackups()`, `auditDiffBackup()`, `auditRestoreBackup()`

Response Structures:

- `dumpTable`: `{ddl, type, note, insertStatements?, truncated?, partial?, warning?}` — `insertStatements` only with `includeData: true` (separate field from `ddl`), `truncated: true` when `insertStatements` hits the 100KB byte cap, `partial`/`warning` on degraded fallback
- `copyExport`: `{data, rowCount, truncated?, limit?}` — `data` contains CSV/text content. `truncated: true` + `limit` when rows returned equals applied limit (indicating more rows likely exist)
- `copyImport`: `{command, stdinCommand, notes}` — Both file and stdin COPY commands
- `createBackupPlan`: `{strategy: {fullBackup, walArchiving}, estimates}`
- `restoreCommand`: `{command, warnings?, notes}` — Warnings when `database` omitted
- `restoreValidate`: `{note?, validationSteps: [{step, name, command?, commands?, note?}], recommendations}` — Top-level `note` when `backupType` omitted (defaults to pg_dump). Step-level `note` for non-command steps
- `physical`: `{command, notes, requirements}`
- `scheduleOptimize`: `{analysis, recommendation, commands}`

📦 **AI-Optimized Payloads**: `copyExport` limits results to 500 rows by default (hard `10,000`-row cap; `limit: 0` uses the `10,000`-row cap and `limit > 10000` is rejected), and implements a hard 50,000-character safe payload truncation ceiling to protect context window limits.

- `pg_copy_export`: Use `query`/`sql` OR `table`. ⚠️ If both provided, `query` takes precedence with warning. Supports `schema.table` format (auto-parsed when `schema` is unset; conflicting explicit `schema` and qualified `schema.table` values are rejected). Format: `csv` (default, comma-delimited), `text` (tab-delimited). Both formats support `header: true` (default). ⛔ `binary` not supported via MCP—use `pg_dump_schema` for binary exports. Default `limit: 500` (max: `10000`; `0` uses `10000`-row cap). Optional `delimiter` to customize
- `pg_dump_table`: Returns `ddl` + `insertStatements` when `includeData: true` (`limit`: default `500`, max `10000`, `0` uses `10000`-row cap; 100KB egress cap on `ddl` and `insertStatements`, with `truncated?: true` set when `insertStatements` hits the cap). Supports sequences (`type: 'sequence'`), views (`type: 'view'`), materialized views (`type: 'materialized_view'`), and partitioned tables (`type: 'partitioned_table'` with `PARTITION BY` clause). **PRIMARY KEYS, INDEXES, CONSTRAINTS NOT included**—use `pg_get_indexes`/`pg_list_constraints`. Supports `schema.table` format
- `pg_dump_schema`: Generates pg_dump command. Optional `schema`, `table`, `filename`
- `pg_copy_import`: Generates COPY FROM command. Supports `schema.table` format (auto-parsed when `schema` is unset; conflicting explicit `schema` and qualified `schema.table` values are rejected). `columns` array, `filePath`, `format`, `header`, `delimiter`
- `pg_restore_command`: Use `filename` (alias for `backupFile`). Include `database` parameter for complete command. Optional `schemaOnly`, `dataOnly`
- `pg_create_backup_plan`: Generates backup strategy with cron schedule. `frequency`: 'hourly'|'daily'|'weekly', `retention` count
- `pg_backup_physical`: Generates pg_basebackup command. Required `targetDir`. `format`: 'plain'|'tar' (default: 'tar'), `checkpoint`: 'fast'|'spread', `compress`: 0-9
- `pg_restore_validate`: Generates validation commands. Use `filename` (alias for `backupFile`). `backupType`: 'pg_dump' (default)|'pg_basebackup'
- `pg_backup_schedule_optimize`: Analyzes database activity patterns and recommends optimal backup schedule
- `pg_audit_list_backups`: Reads `.snapshot.json.gz` files from backup dir. Optional `tool?`/`target?`/`limit?`/`compact?` filters. Returns `{success, snapshots, count, limit, compact?, truncated?}` (default `compact: true` entries: `{filename, timestamp, tool, target, type, rowCount?}`) — requires `--audit-log <path> --audit-backup`. Destructive operations executed in Code Mode are automatically intercepted and appear as `tool: 'pg_execute_code'`.
- `pg_audit_diff_backup({filename})`: Shows DDL + `volumeDrift` (row/size delta vs. live table). `volumeDrift` fields are conditional — only present when data exists. Note: Unanalyzed tables (`reltuples = -1`) automatically execute a fallback `SELECT COUNT(*)` for accurate data volume tracking. Defaults to `compact: true` to bypass redundant full DDL blocks and conserve tokens. Returns `{success, hasDrift, metadata, objectExists, diff?, snapshotDdl?, currentDdl?, volumeDrift?: {rowCountSnapshot?, rowCountCurrent?, sizeBytesSnapshot?, sizeBytesCurrent?, summary}}` (`diff` omitted when no schema drift).
- `pg_audit_restore_backup({filename, dryRun?, restoreAs?, confirm})`: Transaction-wrapped restore.
  - Use `dryRun: true` to preview (`{success, dryRun, metadata, ddl, dataStatements?, restoreAs?}`, where `dataStatements?` is a statement count number).
  - `restoreAs` creates a side-by-side copy instead of overwriting. ⚠️ `confirm: true` is strictly REQUIRED for destructive in-place restores.
  - `nextval()` defaults fail on restore only when the snapshot DDL omits the dropped sequence (`prepareRestoreSql` drops legacy `*_seq` and rewrites `CREATE SEQUENCE` to `CREATE SEQUENCE IF NOT EXISTS`).
  - Returns `{success, restored, metadata, ddlExecuted, dataRowsInserted, restoreAs?, hint?}`.

**Top-Level Aliases**: `pg.dumpTable()`, `pg.dumpSchema()`, `pg.copyExport()`, `pg.copyImport()`, `pg.createBackupPlan()`, `pg.restoreCommand()`, `pg.restoreValidate()`, `pg.physical()`, `pg.backupPhysical()`, `pg.scheduleOptimize()`, `pg.backupScheduleOptimize()`, `pg.auditListBackups()`, `pg.auditDiffBackup()`, `pg.auditRestoreBackup()`
