# citext Tools

Core: `createExtension()`, `convertColumn()`, `listColumns()`, `analyzeCandidates()`, `compare()`, `schemaAdvisor()`

- `pg_citext_create_extension`: Enable citext extension (idempotent). Returns `{success, message, usage}`
- `pg_citext_convert_column`: Supports `schema.table` format (auto-parsed). ⛔ Only allows text-based columns (text, varchar, character varying). Supports optional `toType` parameter for pure `text` type conversions (useful for reversion). `tableName` alias for `table` and `col` alias for `column`. Returns `{previousType}` showing original type
- `pg_citext_list_columns`: Default `limit: 50` (max `100`). Returns `{columns: [{table_schema, table_name, column_name, is_nullable, column_default}], count, totalCount, truncated}`. Optional `schema`, `table`, `tableName`, and `limit` filters. Supports `compact` response mode (default: `true`) to structurally omit empty arrays
- `pg_citext_analyze_candidates`: Default `limit: 50` (max `100`). Scans tables for TEXT/VARCHAR columns matching common patterns (email, username, name, etc.) and returns `truncated: true` + `totalCount` when limited.
  - Default `excludeSystemSchemas: true` filters out extension schemas (`cron`, `topology`, `partman`, `tiger`) when no `schema`/`table` filter is specified; set `excludeSystemSchemas: false` to include all.
  - Optional filters: `schema`, `table`, `tableName`, `limit`, `excludeSystemSchemas`, `patterns`. Supports `compact` response mode (default: `true`) to omit empty arrays.
  - Returns `{candidates, count, totalCount, truncated, summary: {highConfidence, mediumConfidence}, recommendation, patternsUsed, excludedSchemas?}`.
- `pg_citext_compare`: Test case-insensitive comparison. Returns `{value1, value2, citextEqual, textEqual, lowerEqual, extensionInstalled}`. Empty strings are handled gracefully natively without throwing validation errors.
- `pg_citext_schema_advisor`: Supports `schema.table` format (auto-parsed). Analyzes specific table. Optional `compact` flag (default: `true`) to omit recommendations to 'keep' current types. Returns `{table, recommendations: [{column, currentType, previousType?, recommendation, confidence, reason}], summary, nextSteps}`. `tableName` alias for `table`. Already-citext columns include `previousType: "text or varchar (converted)"`

**Discovery**: `pg.citext.help()` returns `{methods, methodAliases, examples}` object
