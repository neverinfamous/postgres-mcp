# postgres-mcp codemode Re-Testing: [backup]

**ESSENTIAL INSTRUCTIONS**

- Conduct an exhaustive test of the tool group listed below using ONLY code mode (`pg_execute_code`).
- Do not use scripts or terminal to replace planned tests.
- Do not modify or skip tests.
- Ensure your validation script returns an aggregated array of failures if any exist.
- Group multiple tests into a single script to save context window tokens.
- Do not run test-server/test-advanced/ checklists during this pass.
- All changes MUST be consistent with other postgres-mcp tools and `code-map.md`.

## Reporting Format

- ❌ Fail: Tool errors or produces incorrect results (include error message)
- ⚠️ Issue: Unexpected behavior or improvement opportunity
- 📦 Payload: Unnecessarily large response that should be optimized — **blocking, equally important as ❌ bugs**. Oversized payloads waste LLM context window tokens and degrade downstream tool-calling quality. **You MUST monitor `metrics.tokenEstimate` for every operation**. Report the response size in tokens/KB and suggest a concrete optimization (e.g., filter system tables, add `compact` option, omit empty arrays).

> **Token estimates**: Every tool response includes `_meta.tokenEstimate` in its `content[].text` payload (approximate content-type-aware token count: ~3 bytes/token JSON, ~3.5 bytes/token SQL, ~4 bytes/token prose). Code Mode responses include `metrics.tokenEstimate` instead. These are injected automatically by the adapter — no per-tool assertions needed, but report as ⚠️ if absent.

## Test Database Schema

The test database (`postgres`) contains these tables:

| Table               | Rows | Key Columns                                                                        | JSONB Columns            | Tool Groups           |
| ------------------- | ---- | ---------------------------------------------------------------------------------- | ------------------------ | --------------------- |
| `test_products`     | 15   | id, name, description, price, created_at                                           | —                        | Core, Stats           |
| `test_orders`       | 20   | id, product_id (FK), quantity, total_price, status                                 | —                        | Core, Stats, Trans    |
| `test_jsonb_docs`   | 3    | id                                                                                 | metadata, settings, tags | JSONB (20 tools)      |
| `test_articles`     | 3    | id, title, body, search_vector (TSVECTOR)                                          | —                        | Text                  |
| `test_measurements` | 640  | id, sensor_id (INT 1-6), temperature, humidity, pressure                           | —                        | Stats (19 tools)      |
| `test_embeddings`   | 75   | id, content, category, embedding (vector 384d)                                     | —                        | Vector (16 tools)     |
| `test_locations`    | 25   | id, name, location (GEOMETRY POINT SRID 4326)                                      | —                        | PostGIS (15 tools)    |
| `test_users`        | 3    | id, username (CITEXT), email (CITEXT)                                              | —                        | Citext (6 tools)      |
| `test_categories`   | 6    | id, name, path (LTREE)                                                             | —                        | Ltree (8 tools)       |
| `test_secure_data`  | 0    | id, user_id, sensitive_data (BYTEA), created_at                                    | —                        | pgcrypto (9 tools)    |
| `test_events`       | 100  | id, event_type, event_date, payload (JSONB) — PARTITION BY RANGE                   | payload                  | Partitioning, Partman |
| `test_logs`         | 50   | id, log_level, message, created_at — PARTITION BY RANGE                            | —                        | Partman               |
| `test_departments`  | 3    | id, name, budget                                                                   | —                        | Introspection         |
| `test_employees`    | 5    | id, name, department_id (FK CASCADE), manager_id (FK self-ref SET NULL), hire_date | —                        | Introspection         |
| `test_projects`     | 2    | id, name, lead_id (FK SET NULL), department_id (FK RESTRICT)                       | —                        | Introspection         |
| `test_assignments`  | 3    | id, employee_id (FK CASCADE), project_id (FK CASCADE), role — UNIQUE(emp,proj)     | —                        | Introspection         |
| `test_audit_log`    | 3    | entry_id (no PK!), employee_id (FK, no index!), action, created_at                 | —                        | Introspection         |
| `test_documents`    | 5    | _id (TEXT PK), doc (JSONB)                                                         | doc                      | Docstore (9 tools)    |

Schema objects: `test_schema`, `test_schema.order_seq` (starts at 1000), `test_order_summary` (view), `test_get_order_count()` (function).
Indexes: `idx_orders_status`, `idx_orders_date`, `idx_articles_fts` (GIN), `idx_locations_geo` (GIST), `idx_categories_path` (GIST), HNSW on `test_embeddings.embedding`.

## Testing Requirements

1. Use existing `test_*` tables for read operations (SELECT, COUNT, EXISTS, etc.)
2. Create temporary tables with `temp_*` prefix for write operations (CREATE, INSERT, DROP, etc.)
3. Test each tool with realistic inputs based on the schema above
4. Clean up any `temp_*` tables after testing
5. Report all failures, broken contracts, or deviations from defined standards (e.g., P154 object-existence, Split Schema validation leaks, or unoptimized payloads). Do NOT report or implement subjective "improvement opportunities" beyond these objective criteria. If the tool group meets all standards perfectly, state that 0 changes are required and stop
6. Do not mention what already works well or issues well documented in ServerInstructions and runtime hints which are already optimal
7. **Error path testing**: For **every** tool, test at least **two** invalid inputs: (a) a domain error (nonexistent table, invalid column, bad parameter value) and (b) a **Zod validation error** (call the tool with `{}` empty params if it has required parameters, or pass the wrong type). Both must return a **structured handler error** (`{success: false, error: "..."}`) — NOT a raw MCP error frame. See the "Structured Error Response Pattern" section below for how to distinguish the two. This is the most common deficiency found across tool groups.
8. **Code Mode Strict Coverage Matrix**: You must create a markdown table tracking your progress in an agent scratch file (outside the repository). For EVERY tool in the group, you must explicitly log: Code Mode (Happy Path) and Code Mode (Domain Error). Do not proceed to the final summary until every cell in this matrix is marked with a ✅.
9. **Scripting Efficiency**: You should bundle multiple tool checks into a single `pg_execute_code` call to save LLM context window tokens. Use conditional checks to aggregate errors and return a `failures` array.
10. **Pacing**: Test up to an entire tool group in a single script if feasible, but limit scripts to ~10-15 steps to remain manageable. Report the aggregated results, update your matrix, and move to the next group.
11. **Deterministic checklist first**: Complete ALL items in the Deterministic Checklist below using Code Mode before moving to the Strict Coverage Matrix exploration.
12. **Audit backup tools**: The 3 `pg_audit_*` tools require `--audit-backup` to be enabled on the test server. When enabled, destructive operations (`pg_truncate`, `pg_drop_table`, `pg_vacuum`, etc.) create gzip-compressed `.snapshot.json.gz` files alongside the audit log. **V2 features to verify**: `pg_audit_diff_backup` now returns a `volumeDrift` field (row count + size changes); `pg_audit_restore_backup` supports `restoreAs` for side-by-side non-destructive restore; and Code Mode calls through `pg_execute_code` that trigger destructive operations are also captured by the interceptor. When disabled, all 3 tools return `{success: false, error: "Audit backup not enabled"}`.

Note: The isError flag propagation issue has been fixed. P154 structured errors (`{success: false, error: "..."}`) return as parseable JSON objects. During error path testing, verify this: if an invalid Code Mode call returns a raw error string instead of a JSON object with `success` and `error` fields, report it as ❌.

## Structured Error Response Pattern

All tools must return errors as structured objects instead of throwing. A thrown error propagates as a raw MCP error, which is unhelpful to clients. The expected pattern:

```json
{
  "success": false,
  "error": "Human-readable error message",
  "code": "QUERY_ERROR",
  "category": "query",
  "recoverable": false
}
```

The enriched `ErrorResponse` from `formatHandlerErrorResponse` always includes `success`, `error`, `code`, `category`, and `recoverable`. Optional fields `suggestion` and `details` may also be present. Some tools include additional context fields (e.g., `pg_transaction_execute` includes `statementsExecuted`, `failedStatement`, `autoRolledBack`). These are acceptable as long as `success: false` and `error` are always present.

### Handler Error vs MCP Error — How to Distinguish

There are two kinds of error responses. Only one is correct:

| Type                 | Source                                                             | What you see                                                                                                          | Verdict            |
| -------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ------------------ |
| **Handler error** ✅ | Handler catches error and returns `{success: false, error: "..."}` | Parseable JSON object with `success` and `error` fields                                                               | Correct            |
| **MCP error** ❌     | Uncaught throw propagates to MCP framework                         | Raw text error string, often prefixed with `Error:`, wrapped in an `isError: true` content block — no `success` field | Bug — report as ❌ |

**Concrete examples:**

```
✅ Handler error (correct):
{"success": false, "error": "Table \"public.nonexistent\" does not exist"}

❌ MCP error (bug — handler threw instead of catching):
content: [{type: "text", text: "Error: relation \"nonexistent\" does not exist"}]
isError: true
```

The MCP error case means the handler is missing a `try/catch` block. When testing, if you see a raw error string (especially one containing PostgreSQL internal messages like `relation "..." does not exist` without a `success` field), report it as ❌.

### Zod Validation Errors

Calling a tool with wrong parameter types or missing required fields triggers a Zod validation error. If the handler has no outer `try/catch`, this surfaces as a raw MCP error. Test every tool with `{}` (empty params) if it has required parameters — the response must be a handler error, not an MCP error.

**Error message format matters:** Zod `.refine()` failures produce a `ZodError` whose `.message` property is a **raw JSON array** of Zod issues (e.g., `[{"code":"custom","message":"..."}]`). If the handler catches the error with `error.message` instead of routing through `formatHandlerErrorResponse`, this raw JSON leaks as the error string. All handlers must route through `formatHandlerErrorResponse`, which duck-types the `.issues` array and produces clean `Validation error: name (or table alias) is required; Validation error: columns must not be empty` messages. If you see a raw JSON array in an error message, report it as ❌.

**Zod refinement leak pattern:** The Split Schema pattern uses `.partial()` on input schemas so the SDK accepts `{}`. But `.partial()` only makes keys **optional** — it does NOT strip refinements like `.min(1)`, `.max(90)`, or `.min(-90).max(90)`. This applies to **ALL types** — strings, arrays, AND numbers:

- `z.string().min(1)` + empty `""` → SDK rejects with raw MCP `-32602`
- `z.array().min(1)` + empty `[]` → SDK rejects with raw MCP `-32602`
- `z.number().min(-90).max(90)` + value `91` → SDK rejects with raw MCP `-32602`

**Fix:** Remove `.min(N)` / `.max(N)` refinements from general Base schemas and validate inside the handler instead. Exception (`AGENTS.md` Rule 3): scalar numeric loop/allocation/`LIMIT` parameters keep explicit `.int().min(1).max(...)` + `Number.isSafeInteger` caps on Base schemas. Optional fields with `.default()` are safe because the default satisfies the constraint.

**Required enum coercion pattern:** For **optional** enum params with defaults, `z.preprocess(coercer, z.enum([...]).optional().default(...))` works — the coercer returns `undefined` for invalid values → the `.default()` kicks in. For **required** enum params (no `.optional().default(...)`), this pattern **fails**: the SDK's `.partial()` wraps the preprocess in `.optional()`, but the inner `z.enum()` still rejects `undefined` → raw MCP `-32602`. **Fix:** Use `z.string()` in the schema and validate the enum inside the handler's `try/catch`, returning a structured error.

**What to report:**

- If a tool call returns a raw MCP error (no JSON body with `success` field), report it as ❌ with the tool name and the raw error message
- If a tool returns `{success: false, error: "..."}` but the error string is a raw Zod JSON array (starts with `[{`), report as ❌ (handler uses `error.message` instead of `formatHandlerErrorResponse`)
- If a tool returns `{success: false, error: "Validation error: ..."}` with clean human-readable text, that is the correct behavior — do not report it as a failure
- If a tool returns a successful response for an obviously invalid input (e.g., nonexistent table returns `{success: true}`), report it as ⚠️

## Split Schema Pattern Verification

All tools use the Split Schema pattern: a plain `z.object()` Base schema for MCP parameter visibility (used as `inputSchema`), and handler-side parsing via `z.preprocess()`, `.default({})`, or direct `.parse()` inside `try/catch`. Verify:

1. **JSON Schema visibility**: Before testing tool behavior, call `tools/list` (or inspect the MCP server's tool definitions) and confirm each tool's `inputSchema` exposes its parameters. Tools with optional parameters (e.g., `schema`, `limit`, `direction`) must show non-empty `properties` in the JSON Schema. If a tool's `inputSchema` is empty or missing `properties`, report as a Split Schema violation.
2. **Parameter visibility**: For tools with optional parameters (e.g., `schema`, `limit`), make a Code Mode call using those parameters. If the tool ignores or rejects documented parameters, report as a Split Schema violation.
3. **Alias acceptance**: For tools with documented parameter aliases (e.g., table/tableName/name, sql/query), verify that Code Mode calls correctly accept the aliases—not just the primary parameter name. If a call using only an alias fails with a validation error like "X is required", report it as a Split Schema violation requiring a fix.
4. **`z.preprocess()` as `inputSchema`**: If a tool uses `z.preprocess()` directly as its `inputSchema` (instead of a plain `SchemaBase`), parameter metadata is stripped from JSON Schema generation, making MCP tooling unable to see or use those parameters. Report as a Split Schema violation.

## P154 Object Existence Verification

All tools should return structured error responses for nonexistent tables/schemas (via `formatHandlerErrorResponse`). The 5 core convenience tools (pg_count, pg_exists, pg_upsert, pg_batch_insert, pg_truncate) implement explicit pre-checks and serve as canonical verification targets. Beyond those, **every tool group must have at least one nonexistent-table test in its checklist** — see the error-path items (marked 🔴) in each group's checklist in this checklist.

For each P154 test, verify that calling with a nonexistent table (e.g., `table: "nonexistent_table_xyz"`) returns a handler error like `{success: false, error: "Table \"public.nonexistent_table_xyz\" does not exist"}` rather than a raw MCP error. Also verify that a nonexistent schema (e.g., `table: "fake_schema.users"`) produces a similarly clear handler error.

Key PostgreSQL error codes that should be intercepted by `formatHandlerErrorResponse` (not leaked as raw errors):

| PG Error Code | Meaning             | Expected Structured Message       |
| ------------- | ------------------- | --------------------------------- |
| 42P01         | Undefined table     | `Table "X" does not exist`        |
| 42P06         | Duplicate schema    | `Schema "X" already exists`       |
| 42P07         | Duplicate table     | `Table "X" already exists`        |
| 42701         | Duplicate column    | `Column "X" already exists`       |
| 42703         | Undefined column    | `Column "X" does not exist`       |
| 23505         | Unique violation    | `Duplicate key: ...`              |
| 23503         | FK violation        | `Foreign key constraint violated` |
| 42601         | Syntax error        | `SQL syntax error: ...`           |
| 3F000         | Invalid schema name | `Schema "X" does not exist`       |
| XX000         | Internal error      | `Internal error: ...`             |

## Error Consistency Audit

During testing, check for these inconsistencies across tool groups:

1. **Throw-vs-return**: If a tool throws a raw error instead of returning `{success: false}`, report as ❌. Document which tool groups have the worst raw-error leakage.
2. **Error field name**: All `{ success: false }` error responses should use `error` as the field name. If a tool uses a different field name for error context in a failure response, report as ⚠️.
3. **Zod validation leaks**: If calling a tool with an invalid enum value or missing required field produces a raw MCP `-32602` Zod validation error instead of a structured response, report as ❌. This indicates the Zod schema is rejecting the input at the MCP framework level before the handler's `try/catch` can intercept.
4. **Missing `formatHandlerErrorResponse` wrapping**: postgres-mcp has a centralized `formatHandlerErrorResponse` helper. If a handler catches errors but returns ad-hoc messages instead of using the centralized formatter, report which handler and the ad-hoc message pattern.
5. **Orphaned output schemas**: If a schema is exported from `src/adapters/postgresql/schemas/` but the corresponding tool definition does not reference it via `outputSchema`, report as ⚠️. Use `rg` to check whether the schema name appears in any tool file. Defined-but-unwired schemas provide zero enforcement.
6. **Inline output schemas**: If any tool defines `outputSchema: z.object({...})` inline in the handler file instead of importing a named schema from the `schemas/` directory, report as ⚠️. All output schemas must live in the appropriate `schemas/` directory with named exports.

## Error Path Testing Checklist

For each tool group under test, verify at least one scenario from each applicable row:

| Error Scenario                    | Tool Groups to Test                   | Example Input                                                           |
| --------------------------------- | ------------------------------------- | ----------------------------------------------------------------------- |
| Nonexistent table                 | All table-accepting tools             | `table: "nonexistent_xyz"`                                              |
| Nonexistent schema                | Core, introspection, schema           | `schema: "fake_schema"` or `table: "fake_schema.users"`                 |
| Invalid SQL syntax                | Core (`read_query`, `write_query`)    | `sql: "SELECTT * FROM"`                                                 |
| Invalid column name               | Stats, JSONB, text, vector, PostGIS   | `column: "nonexistent_col"`                                             |
| Duplicate table/index             | Core (`create_table`, `create_index`) | Create existing table                                                   |
| Empty required array              | Transactions                          | `statements: []`                                                        |
| Missing required field via alias  | Core, transactions                    | `sql` alias instead of `query`                                          |
| **Zod validation (empty params)** | **Every tool with required params**   | `{}` (empty object — must return handler error, not MCP `-32602` error) |
| **Zod validation (wrong type)**   | **Tools with typed params**           | Pass string where number expected, etc.                                 |

## Cleanup Conventions

During testing, use these naming conventions:

- **Temporary tables**: Prefix with `temp_` (e.g., `temp_analysis_results`)
- **Test views**: Prefix with `test_view_` (e.g., `test_view_order_summary`)
- **Test functions**: Prefix with `test_func_` (e.g., `test_func_calculate`)
- **Test schemas**: Prefix with `test_schema_` (e.g., `test_schema_temp`)

After testing, clean up:

```sql
-- List temp tables
SELECT tablename FROM pg_tables
WHERE schemaname = 'public' AND tablename LIKE 'temp_%';

-- Drop temp table
DROP TABLE IF EXISTS temp_my_test_table;
```

## Post-Test Procedures

### Reporting Rules

- Use ✅ only in inline notes during testing; omit from Final Summary
- Do not mention what already works well or issues already documented in src/constants/server-instructions/*.md and runtime hints

### After Testing

1. **Cleanup**: Confirm all `temp_*` tables and temporary testing data are removed
2. **Fix EVERY finding** — not just ❌ Fails, but also ⚠️ Issues including behavioral improvements, missing warnings, error code consistency, 📦 Payload problems (responses that should be truncated or offer a `limit` param) and files listed below. All changes MUST be consistent with other postgres-mcp tools and `code-map.md`
3. **Scope of fixes** includes corrections to any of:
   - Handler code
   - `src/constants/server-instructions/*.md`
   - Test database (`test-database.sql`)
   - This checklist
4. Update the changelog with any changes made (being careful not to create duplicate headers), and commit without pushing.
5. **Token Audit**: Before concluding, call `read_resource` on `postgres://audit` to retrieve the `summary.totalTokenEstimate` (total token usage) for your testing session. Include this "Total Token Usage" in your final test report and session summary. Highlight the single most expensive Code Mode execution block.
6. Stop and briefly summarize the testing results and fixes, ensuring the total token count is prominently displayed.

---

## Group Focus: backup

### backup Group-Specific Testing

backup Tool Group (12 tools +1 for code mode)

1. 'pg_dump_table'
2. 'pg_dump_schema'
3. 'pg_copy_export'
4. 'pg_copy_import'
5. 'pg_create_backup_plan'
6. 'pg_restore_command'
7. 'pg_backup_physical'
8. 'pg_restore_validate'
9. 'pg_backup_schedule_optimize'
10. 'pg_audit_list_backups'
11. 'pg_audit_restore_backup'
12. 'pg_audit_diff_backup'
13. 'pg_execute_code' (codemode, auto-added)

> **Instructions**: Construct a single `pg_execute_code` script to execute the numbered checklist items below. Use the `pg.*` namespace to call the corresponding methods with the exact inputs shown. Compare responses against the expected results within your script, and push any deviations or errors to a `failures` array. Return the `failures` array at the end of the script. Report any issues logged.

1. `pg.backup.dumpTable({table: "test_products"})` → verify `ddl` contains `CREATE TABLE`
2. `pg.backup.dumpTable({table: "test_products", includeData: true})` → verify `insertStatements` present
3. `pg.backup.copyExport({table: "test_products", limit: 3})` → verify `{data: "...", rowCount: 3}`
4. `pg.backup.copyExport({table: "test_products", format: "text"})` → verify tab-delimited output
5. `pg.backup.createBackupPlan({frequency: "daily", retention: 7})` → verify `{strategy}` present
6. `pg.backup.restoreCommand({filename: "backup.dump", database: "testdb"})` → verify `{command}` present
7. 🔴 `pg.backup.restoreCommand({})` → `{success: false, error: "..."}` (missing required `backupFile`)
8. 🔴 `pg.backup.physical({})` → `{success: false, error: "..."}` (missing required `targetDir`)

**Audit backup tools (require `--audit-backup` enabled on test server):**

> These 3 tools return `{success: false, error: "Audit backup not enabled"}` when `--audit-backup` is not set.

9. Setup: `pg.core.createTable({name: "temp_backup_test", columns: [{name: "id", type: "SERIAL", primaryKey: true}, {name: "name", type: "TEXT"}]})`, then `pg.core.batchInsert({table: "temp_backup_test", rows: [{name: "Alice"}, {name: "Bob"}]})`
10. `pg.core.truncate({table: "temp_backup_test"})` → triggers snapshot creation; verify `{success: true}`
11. `pg.backup.auditListBackups({target: "temp_backup_test"})` → verify `{snapshots: [...], count: N}` where `count >= 1`; each snapshot has `timestamp`, `tool`, `target`, `filename`
12. `pg.backup.auditListBackups({tool: "pg_execute_code"})` → verify filter returns snapshots created via Code Mode (Code Mode calls attribute snapshots to `logAs` / `pg_execute_code`, not `pg_truncate`)
13. `pg.backup.auditListBackups()` → verify returns all snapshots; capture a `filename` from results for diff/restore tests

**Audit diff workflow (V2 — volumeDrift):**

14. After item 10: `pg.core.writeQuery({sql: "ALTER TABLE temp_backup_test ADD COLUMN drift_col TEXT"})` → introduces schema drift
15. Also `pg.core.batchInsert({table: "temp_backup_test", rows: [{name: "Carol"}, {name: "Dave"}, {name: "Eve"}]})` → introduces row-count drift (now 3 rows after step 10 truncate vs 2 at snapshot time)
16. `pg.backup.auditDiffBackup({filename: <captured from item 13>})` → verify:
    - `diff.additions` array contains entries for `drift_col` (added)
    - `volumeDrift` object present with `rowCountSnapshot: 2` (omitted if `-1` at snapshot time), `rowCountCurrent: 3` (falls back to `SELECT count(*)::int` when live `reltuples` is `-1`; omitted only if unavailable), `summary: "..."` — row count changed
    - `hasDrift: true`
17. 🔴 `pg.backup.auditDiffBackup({filename: "nonexistent_snapshot_xyz.json"})` → `{success: false, error: "..."}` handler error

**Audit restore workflow (V2 — restoreAs non-destructive):**

18. `pg.backup.auditRestoreBackup({filename: <captured from item 13>, dryRun: true})` → verify dry-run returns DDL preview without executing; `drift_col` still present on live table
19. `pg.backup.auditRestoreBackup({filename: <captured from item 13>, restoreAs: "temp_backup_restored", confirm: true})` → verify:
    - Response `{success: true}` — snapshot DDL applied under new name `temp_backup_restored`
    - `temp_backup_test` still exists with `drift_col` (original unmodified)
    - `pg.core.count({table: "temp_backup_restored"})` → `{count: 0}` (structure restored, data not copied by default)
20. `pg.backup.auditRestoreBackup({filename: <captured from item 13>, confirm: true})` (no `restoreAs`) → verify in-place restore applies DDL (removes `drift_col`)
21. 🔴 `pg.backup.auditRestoreBackup({filename: "nonexistent_snapshot_xyz.json", confirm: true})` → `{success: false, error: "..."}` handler error
22. 🔴 `pg.backup.auditRestoreBackup({filename: <valid filename>})` without `confirm` → `{success: false, error: "..."}` (confirm required)

**Code Mode audit coverage (Audit Interceptor integration):**

23. `await pg.core.dropTable({table: 'temp_codemode_audit', ifExists: true}); await pg.core.createTable({name: 'temp_codemode_audit', columns: [{name: 'id', type: 'SERIAL', primaryKey: true}]}); await pg.core.dropTable({table: 'temp_codemode_audit', ifExists: true});` → verify destructive ops succeed then:
24. `pg.backup.auditListBackups({tool: "pg_execute_code"})` → verify `count >= 1`; snapshots from Code Mode sandbox should appear with `tool: "pg_execute_code"` and a `target` matching `temp_codemode_audit`

**Handler validation / disabled-state error paths (🔴):**

25. 🔴 `pg.backup.auditDiffBackup({})` → `{success: false, error: "..."}` (handler validation — missing required `filename`)
26. 🔴 `pg.backup.auditRestoreBackup({})` → `{success: false, error: "..."}` (handler validation — missing required `filename`)

**Code mode parity:**

27. `await pg.backup.help()` → verify shorthand aliases (`listBackups`, `diffBackup`, `restoreBackup`) appear in `methodAliases` and canonical names (`auditListBackups`, `auditDiffBackup`, `auditRestoreBackup`) appear in `methods`
28. `await pg.backup.listBackups()` → verify same structure as item 13

**Cleanup:**

29. `pg.core.dropTable({table: "temp_backup_test", ifExists: true})` → cleanup
30. `pg.core.dropTable({table: "temp_backup_restored", ifExists: true})` → cleanup restoreAs target

31. `pg.backup.copyImport({table: "test_products", filePath: "/tmp/test_products.csv"})` → verify generated `COPY FROM` command payload (`pg_copy_import` generates SQL without checking filesystem existence)
32. 🔴 `pg.backup.copyImport({})` → verify structured `VALIDATION_ERROR` (missing required `table`; `filePath` is optional and defaults to `/path/to/file.<ext>`)
33. `pg.backup.dumpSchema()` → verify `{success: true, command: "..."}` (`pg_dump` command output)
34. 🔴 `pg.backup.dumpSchema({schema: "nonexistent_schema_xyz"})` → `{success: false, error, code, category, suggestion, recoverable}` handler error
35. `pg.backup.restoreValidate({backupFile: "/tmp/test_backup.dump"})` → verify generated validation command payload (`pg_restore_validate` does not access the filesystem)
36. 🔴 `pg.backup.restoreValidate({})` → verify structured `VALIDATION_ERROR` (missing required `backupFile`)
37. `pg.backup.scheduleOptimize()` → verify `{success: true}` schedule recommendations (`BackupScheduleOptimizeSchema` takes `{}`)
38. 🔴 `pg.backup.scheduleOptimize({unknownKey: true})` → `{success: false, error, code: "VALIDATION_ERROR", category: "validation", recoverable: false}` (`BackupScheduleOptimizeStrictSchema` is `.strict()` in Code Mode)
