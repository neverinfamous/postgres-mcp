# Monitoring Tools

Code Mode: `pg.monitoring.*` — `databaseSize()`, `tableSizes()`, `connectionStats()`, `showSettings()`, `capacityPlanning()`, `uptime()`, `serverVersion()`, `systemHealth()`, `alertThresholdSet()` (legacy `replicationStatus()` / `recoveryStatus()` aliases delegate to `pg.replication.*`)

- `databaseSize()`: Returns `{success: true, bytes: number, size: string, error?}`. Optional `database` param for specific db
- `tableSizes({ limit?, schema?, pattern? })`: Clamped to a maximum of 100 rows to prevent unmanageable token bloat. Default limit 10. Accepts `pattern`, `table`, or `name` for table wildcard matching (e.g., `%orders%` or exact). Returns `{success: true, tables: [...], count, truncated?, totalCount?, error?}`. `truncated: true` + `totalCount` when limited. Must be >= 1 (max 100); `0` and invalid types return `VALIDATION_ERROR`.
- `connectionStats({ database? })`: Verifies database existence upfront. Returns `{success: true, byDatabaseAndState, totalConnections: number, maxConnections: number, error?}`
- `showSettings({ setting?, limit? })`: Clamped to a maximum of 100 rows. Default limit 15 when no pattern. Accepts `pattern`, `setting`, `name`, or `like`. Exact names auto-match; `%` for LIKE patterns. Returns `{success: true, settings: [...], count, totalCount?, truncated?, error?}`. Must be >= 1 (max 100); `0` and invalid types return `VALIDATION_ERROR`.
- `capacityPlanning({days: 90})`: `days` = `projectionDays`. Returns `{success: true, current, growth, projection, recommendations, error?}` with numeric fields. ⛔ Negative days yield a structured validation error.
- `uptime()`: Returns `{success: true, start_time: string, uptime: {days, hours, minutes, seconds, milliseconds}, error?}`
- `serverVersion()`: Returns `{success: true, full_version: string, version: string, version_num: number, error?}`
- `systemHealth()`: Returns `{success: true, backgroundWriter, checkpoints, connectionDistribution, bufferUsage, activity, analysis, error?}`
- `alertThresholdSet({metric?, warningThreshold?, criticalThreshold?})`: Enforces strict threshold percentage bounds. Omit `metric` (e.g. `{}`) to return a comprehensive list of all threshold recommendations. Accepts snake_case parameter aliases (`warning_threshold`, `critical_threshold`). Returns `{success: true, metric?, threshold?, thresholds?, note?, error?}`. Valid metrics: connection_usage, cache_hit_ratio, replication_lag, dead_tuples, long_running_queries, lock_wait_time

> **Note**: All tools return structured errors (`{success: false, error, code, category, suggestion, recoverable}`) upon failure rather than throwing raw MCP exceptions. Invalid types or out-of-range values for `limit` and `days` return `VALIDATION_ERROR`.

📦 **AI-Optimized Payloads**: Tools return limited results by default to reduce context size:

- `tableSizes({ limit? })`: Default 10 rows (range 1–100). Returns `truncated: true` + `totalCount` when limited.
- `showSettings({ limit? })`: Default 15 rows when no pattern specified (range 1–100). Specify a pattern or explicit limit up to 100.

Aliases: `connections`/`activeConnections`→`connectionStats`, `tables`→`tableSizes`, `settings`/`config`→`showSettings`, `alerts`/`thresholds`→`alertThresholdSet`, `systemHealth`→`resourceUsageAnalyze`

**Top-Level Aliases**: `pg.databaseSize()`, `pg.tableSizes()`, `pg.connectionStats()`, `pg.activeConnections()`, `pg.serverVersion()`, `pg.uptime()`, `pg.showSettings()`, `pg.recoveryStatus()`, `pg.replicationStatus()`, `pg.capacityPlanning()`, `pg.resourceUsageAnalyze()`, `pg.systemHealth()`, `pg.alertThresholdSet()`
