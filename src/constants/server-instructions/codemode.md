# Code Mode Sandbox (`codemode`)

Sandboxed JavaScript execution inside an `isolated-vm` V8 isolate (`pg_execute_code`) binding enabled `postgres-mcp` tools under `pg.<group>.<method>()`.

## Key Usage Patterns

- **Namespace & Method Mapping**:
  - `pg_<group>_<action>` maps to `pg.<group>.<camelCaseAction>()` (e.g., `pg_jsonb_extract` → `pg.jsonb.extract()`).
  - Top-level convenience aliases on `pg.*`: `pg.readQuery()`, `pg.writeQuery()`, `pg.listTables()`, `pg.describeTable()`, `pg.upsert()`, `pg.batchInsert()`, `pg.count()`, `pg.exists()`.
  - Discovery inside sandbox: `pg.help()` lists all enabled groups and methods; `pg.<group>.help()` lists group methods.
- **Security & Isolation Guarantees**:
  - Runs inside a memory-capped (`128 MB`) `isolated-vm` V8 isolate with wall-clock + CPU timeouts (`30s` default) and zero access to `process`, `require`, `fetch`, timers, filesystem, or network.
  - Strictly honors `--tool-filter` and `readonly: true` (`enforceReadonly()` strips write bindings and enforces a 4-layer read-only SQL barrier).
- **Return Values**:
  - Return plain JSON-serializable values from the async body (e.g., `const rows = await pg.core.readQuery("SELECT ..."); return rows;`).
