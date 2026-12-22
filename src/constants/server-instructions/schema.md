# Schema Tools

Core: `listSchemas()`, `createSchema()`, `dropSchema()`, `listViews()`, `createView()`, `dropView()`, `listSequences()`, `createSequence()`, `dropSequence()`, `listFunctions()`, `listTriggers()`, `listConstraints()`

Response Structures:

- `listSchemas()`: `{schemas: string[], count}`
- `listViews({ includeMaterialized?, truncateDefinition?, limit?, schema?, exclude? })`: `{views: [{schema, name, type, definition, definitionTruncated?}], count, hasMatViews, truncatedDefinitions?, truncated, totalCount?, note?}`. Default `limit: 50` (`0` = up to 10,000). Default `truncateDefinition: 100` chars (`0` = up to 4096 chars; definitions are nonce-fenced). `truncated` always included (`true`/`false`). `totalCount` included when truncated. ⚠️ Validates schema existence—nonexistent schema returns `{success: false, error: "..."}`
- `listSequences({ schema?, limit? })`: `{sequences: [{schema, name, owned_by}], count, truncated, totalCount?, note?}`. Default `limit: 50` (`0` = up to 10,000). Returns `truncated: true` + `totalCount` when results are limited. ⚠️ Validates schema existence—nonexistent schema returns `{success: false, error: "..."}`. Note: `owned_by` omits the schema prefix for all schemas (e.g., `users.id`).
- `listFunctions({ schema?, limit?, exclude? })`: `{functions: [{schema, name, arguments, returns, language, volatility}], count, limit}`. Default `limit: 50`. ⚠️ Validates schema existence—nonexistent schema returns `{success: false, error: "..."}`
- `listTriggers({ schema?, table?, limit? })`: `{triggers: [{schema, table_name, name, timing, events, function_name, enabled}], count, limit}`. Default `limit: 50`. ⚠️ Validates schema/table existence—nonexistent object returns `{success: false, error: "..."}`
- `listConstraints({ schema?, table?, type?, limit? })`: `{constraints: [{schema, table_name, name, type, definition}], count, limit}`. Default `limit: 50`. Type filter values: `primary_key`, `foreign_key`, `unique`, `check`, `exclusion`. Returned `type` field uses matching human-readable names. ⚠️ Validates schema/table existence—nonexistent object returns `{success: false, error: "..."}`
- `dropSchema/dropView/dropSequence`: All return `{existed: true/false}` to indicate if object existed before drop
- `createSchema/createSequence` (with `ifNotExists`) and `createView` (with `orReplace`): Return `{alreadyExists: true/false}` when the flag is set. Without `ifNotExists`/`orReplace`, the field is omitted

- `pg_create_view`: Supports `schema.name` format (auto-parsed). Use `orReplace: true` for CREATE OR REPLACE. `checkOption`: 'cascaded', 'local', 'none'. For non-materialized views, `orReplace: true` automatically falls back to an atomic drop-and-recreate (`recreateViewAtomically`) on column-drop/type-change `42P16` errors.
- `pg_create_sequence`: Supports `schema.name` format. Parameters: `start`, `increment`, `minValue`, `maxValue`, `cache`, `cycle`, `ownedBy`, `ifNotExists`
- `pg_list_functions`: Default limit=50. Use `schema: 'public'`, `limit: 500`, or `exclude: ['postgis', 'pg_trgm', 'ltree', 'citext', 'fuzzystrmatch', 'pg_stat_statements', 'hypopg', 'unaccent', 'pg_stat_kcache', 'pgcrypto', 'partman', 'vector', 'topology']` to filter. ⚠️ `exclude` filters by **schema name** AND extension-owned functions. The `language` filter does NOT exclude extension functions—use `exclude` alongside `language` for clean results. Note: Aggressive `exclude` may return 0 results if all functions belong to excluded extensions

📦 **AI-Optimized Payloads**: `listViews`, `listSequences`, `listFunctions`, `listTriggers`, and `listConstraints` all default to a 50-row limit. Returns `truncated: true` + `totalCount` when applicable (for views and sequences) or `limit` parameter to indicate sizing. Use `limit: 0` for up to 10,000 rows

**Discovery**: `pg.schema.help()` returns `{methods, methodAliases, examples}` object
