# 🔒 Security Policy

The `postgres-mcp` PostgreSQL MCP server (v4.0+) implements defense-in-depth security controls across stdio and Streamable HTTP transports, database query execution, Code Mode V8 isolation, OAuth 2.1 authorization, and forensic audit trails.

## 🛡️ Database & SQL Security

### 4-Layer Read-Only Boundary (`pg_read_query`, `pg_copy_export`, `pg_explain*`, Read-Only Code Mode)

Read-only tools and OAuth `read`-scoped requests enforce four independent boundaries:

1. **PostgreSQL 17–19 Lexical Tokenizer (`src/utils/pg-sql-lexer.ts`)** — single-pass $O(N)$ scanner that parses `--` line comments, nested `/* /* */ */` block comments, standard `'...'` strings, `E'...'` C-escaped strings, `U&'...'` / `U&"..."` Unicode literals (including `UESCAPE`), `B'...'`/`X'...'` bit/hex strings, UTF-8 `$tag$...$tag$` dollar-quoted strings, and `"..."` double-quoted identifiers (normalizing `"pg_read_file"(...)` and `U&"\0070g_read_file"(...)`). Enforces `100 KB` SQL and `10 KB` `WHERE` payload caps, balanced parentheses, and trailing `--` injection rejection.
2. **AST/Token Statement Classifier (`src/utils/pg-sql-classifier.ts`)** — restricts read-only paths strictly to single-statement `SELECT`, `WITH` (rejecting writable CTEs containing `INSERT`/`UPDATE`/`DELETE`/`MERGE`), `VALUES`, `TABLE`, `SHOW`, and `EXPLAIN` (without `ANALYZE`), while blocking `SELECT ... INTO`, locking `FOR UPDATE`/`SHARE` clauses, `COPY`, `DO`, `CALL`, DDL/DML, server file/network I/O functions (`pg_read_file`, `pg_ls_dir`, `lo_import`, `lo_export`, `dblink*`, `query_to_xml*`), and state-mutating/DoS functions (`setval`, `nextval`, `set_config`, `pg_terminate_backend`, `pg_cancel_backend`, `pg_sleep*`, `pg_advisory_lock*`).
3. **Database-Native Read-Only Transaction (`src/pool/connection-pool.ts`)** — `executeReadOnly()` checks out a dedicated `PoolClient`, executes `BEGIN TRANSACTION READ ONLY`, runs the query, and unconditionally issues `ROLLBACK` in `finally`, guaranteeing PostgreSQL rejects any data or schema write at the engine level.
4. **Least-Privilege Role Diagnostics & `COPY ... PROGRAM` Block** — `COPY ... TO/FROM PROGRAM` is blocked unconditionally across **all** tools and OAuth scopes by default (requiring explicit `--allow-copy-program` / `ALLOW_COPY_PROGRAM=true` operator opt-in). At startup, `postgres-mcp` inspects the connected role and emits a security warning if connected as `rolsuper`, `pg_execute_server_program`, or `pg_read_server_files`.

### Connection Pool & Transaction Hygiene

- **Session State Scrubbing**: Pooled connections that encounter an error or execute session-modifying SQL (`SET`, `RESET`, `PREPARE`, `LISTEN`, `DECLARE`, `DO`, `CALL`, `CREATE TEMP`/`TEMPORARY`, `INTO TEMP`/`TEMPORARY`, `set_config`, `pg_advisory_lock`) run `ROLLBACK` + `DISCARD ALL` before returning to the pool (or are destroyed via `client.release(true)` if cleanup fails).
- **Isolated `pg_role_set`**: Role verification executes via `SET LOCAL ROLE` inside a rolled-back transaction on a dedicated connection so shared pool clients are never role-poisoned.
- **Principal-Bound Transactions & Idle Reaper**: Active `transactionId` handles are bound to the originating OAuth/session principal, capped at `70%` of `pool.max`, and automatically rolled back after `5 minutes` of inactivity.

### Identifier, Fragment & Shell Argument Sanitization

- **Identifiers (`src/utils/identifiers.ts`)**: All user-supplied schema, table, column, sequence, view, and index names across all 29 tool groups are validated against `/^[a-zA-Z_][a-zA-Z0-9_$]*$/` and PostgreSQL's **63-byte UTF-8** `NAMEDATALEN - 1` limit (`Buffer.byteLength(name, "utf8") <= 63`). Catalog-sourced identifiers use `quoteCatalogIdentifier()`.
- **Bounded SQL Fragments (`src/utils/pg-sql-fragments.ts`)**: DDL column types (`assertSafeColumnType`), column defaults (`assertSafeColumnDefault`), checks, index expressions, `PARTITION BY` keys, and `FOR VALUES` bounds pass strict lexical validation (enforcing balanced parentheses, zero semicolons, zero comments, zero `SELECT` subqueries, zero server-I/O or mutating/sequence-reading functions (including `currval`, `pg_sequence_last_value`, and `pg_sequence_parameters`), and zero top-level commas or DDL clause smuggling such as `REFERENCES`/`CONSTRAINT`/`CHECK`).
- **CLI Command Builders**: Backup/restore command generators (`pg_dump_schema`, `pg_restore_command`, `pg_backup_physical`, `pg_restore_validate`) validate arguments fail-closed via `sanitizeShellDoubleQuotedArg()`, rejecting control characters, shell expansion metacharacters, and leading `-` option-injection flags.

---

## 🧪 Code Mode V8 Isolate Security (`pg_execute_code`)

Code Mode executes JavaScript exclusively inside **memory-isolated, single-use V8 isolates** via **`isolated-vm`** (`node:vm` and `node:worker_threads` are prohibited in `src/codemode/` via ESLint AST gates):

- **True V8 Heap & Realm Separation**: Each execution creates a fresh `ivm.Isolate({ memoryLimit: 128 })` and `ivm.Context` with zero Node.js globals (`process`, `require`, native Node.js `Buffer`, `fs`, `child_process`, `fetch`, `WebAssembly` do not exist in the isolate; only a pure-JS `Uint8Array`-backed `Buffer` polyfill is provided inside the isolate). Host objects never cross into the isolate; only JSON-serialized RPC arguments and results cross via `ivm.Reference`.
- **Unconditional Teardown**: Wall-clock timeout triggers `isolate.dispose()` immediately, terminating infinite `while(true){}` CPU loops and freeing native V8 memory in `finally`.
- **Acorn Strict-Mode AST Gate (`src/codemode/ast-validator.ts`)**: Parses user scripts with `acorn` (`ecmaVersion: "latest"`) before isolate compilation to perform span-accurate auto-return rewriting and reject `with`, dynamic `import()`, `import.meta`, forbidden identifiers/member chains (including static string-literal folding), and dynamic computed destructuring (`const { [k]: fn } = ...`).
- **RPC Quotas & Tool-Filter / Scope Parity**:
  - `PgApi` only exposes tools enabled by the active `--tool-filter` (preventing sandbox calls from bypassing operator tool filters).
  - Every inner `pg.<group>.<method>()` call re-runs `authorizeToolCall()` against the caller's `AsyncLocalStorage` OAuth context (captured via `AsyncLocalStorage.snapshot()`).
  - Enforces a `200`-call RPC quota, `16` max concurrent RPC calls, `2 MB` serialized RPC argument cap, `32`-level object-revival depth cap (`MAX_REVIVE_DEPTH = 32`), `100`-call `pg.help()` quota with per-group memoization, `25,000`-element inner tool input cap (`exceedsMaxToolInputElements`), `1,000` log line cap, and `100 KB` default serialized result cap (`DEFAULT_SECURITY_CONFIG.maxResultSize`).

---

## 🔑 Authentication (OAuth 2.1) & Scope Authorization

- **Fail-Closed Startup**: Invalid or unreachable OAuth configuration aborts HTTP server startup (`--oauth-issuer` + `--oauth-audience` + `--oauth-jwks-uri` or RFC 8414 discovery).
- **DNS-Pinned SSRF Protection (`src/auth/outbound-fetch.ts`)**: OAuth discovery and JWKS fetches enforce `https:` (allowing `http:` only on explicit loopback for local testing), DNS-pin resolved IPs into a custom dispatcher, block loopback/RFC1918/link-local/CGNAT/cloud-metadata/IPv4-mapped IPv6 ranges (`src/auth/ip-cidr.ts`), disable HTTP redirects, cap responses at `64 KB`, and verify RFC 8414 `metadata.issuer` parity.
- **JWT Verification (`src/auth/token-validator.ts`)**: Pins asymmetric JWS algorithms (`RS256`, `RS384`, `RS512`, `ES256`, `ES384`, `ES512`), requires `exp`, validates `typ` (`JWT` / `at+jwt` / `application/at+jwt`), and requires a non-empty principal (`sub` or `client_id`).
- **Annotation-Bounded Monotonic Scope Floor (`src/auth/scope-map.ts`)**: Every tool's required OAuth tier is bounded below by its MCP annotations (`destructiveHint === true` → `admin`; `readOnlyHint !== true` → at least `write`) and explicit `ToolDefinition.requiredScopes`.
- **Granular Resource Scopes (`src/auth/scope-enforcement.ts`, `src/transports/http/rpc-scope-guard.ts`)**: Enforces `read`, `write`, `admin`, `full`, `db:{name}`, `schema:{name}`, and `table:{schema}:{table}` at execution time across direct MCP `tools/call`, inner Code Mode `pg.*` calls (extracting target relations from raw SQL via `extractSqlRelations()` plus lexical sequence, `regclass` relation-metadata functions including `pg_partition_{tree,ancestors,root}`, `pg_get_serial_sequence`, `pg_relation_filenode`, `pg_{relation,column}_is_updatable`, `has_{table,column,sequence}_privilege`, and PG 16+ `pg_input_{is_valid,error_info}` when targeting `regclass`, and all `regclass` coercion forms (`::regclass`, `CAST(... AS regclass)`, `regclass '...'`, and `regclass(...)`, failing closed on adjacent newline-separated string continuations and non-literal/numeric OID targets) via `src/auth/scope-regclass-targets.ts`; failing closed on `pg_cascade_simulator` under `schema:*`/`table:*:*` tokens), HTTP JSON-RPC methods (`skills/*`, `resources/{subscribe,unsubscribe}`, `prompts/*`, `tools/*`), `resources/read` (`postgres://audit` requires `admin`; `pg_security_firewall_status` and `pg_security_ssl_status` require `admin`; `db:{name}` tokens without `admin`/`full` fail closed on cluster-wide diagnostic resources `postgres://activity`, `postgres://locks`, `postgres://kcache`, `postgres://cron`, `postgres://replication`, `postgres://performance`, and `postgres://settings`, on `DB_FILTERABLE_CLUSTER_TOOLS` [`pg_connection_stats`, `pg_kcache_query_stats`, `pg_kcache_database_stats`, `pg_bouncer_clients`, `pg_bouncer_servers`] when `database`/`dbname` is omitted or conflicting, and on `UNFILTERED_CLUSTER_DB_TOOLS` including `pg_kcache_top_{cpu,io}`, `pg_kcache_resource_analysis`, `pg_stat_activity`, `pg_locks`, `pg_stat_statements`, `pg_query_plan_stats`, `pg_detect_query_anomalies`, `pg_detect_connection_spike`, `pg_analyze_workload_indexes`, `pg_replication_*`, `pg_logical_replication`, `pg_wal_{receiver,status}`, `pg_recovery_status`, `pg_role_{list,grants,attributes}`, `pg_user_roles`, `pg_security_{firewall,ssl}_status`, `pg_show_settings`, `pg_system_health`, `pg_connection_pool_optimize`, `pg_bouncer_{pools,stats,databases,lists,config}`, `pg_patroni_{status,cluster,health,config,history}`, and `pg_backrest_{version,info,check,verify,archive_status}`), and `prompts/get` (`read` scope via `authorizePromptRead`).

---

## 🌐 HTTP Transport & Docker Hardening

- **Safe Network Binding & Filesystem Boundary (`ALLOWED_IO_ROOTS`)**:
  - Binding `--transport http` to a non-loopback address (`0.0.0.0`, `::`, LAN IP) without `--oauth-enabled` or `--auth-token` fails closed at startup unless `--allow-unauthenticated-network` (`MCP_ALLOW_UNAUTHENTICATED_NETWORK=true`) is explicitly set.
  - HTTP transport hard-gates at startup unless `--allowed-io-roots <dirs>` or `ALLOWED_IO_ROOTS` is configured. All host-side file I/O (`--audit-log`, `SystemDb` SQLite sidecar, pre-mutation snapshot `backupDir`, and `pg_copy_import` local `filePath`) resolves ancestor `realpathSync` symlinks and enforces strict `path.relative` root containment (`IoPathError` on traversal, UNC paths, NUL bytes, or Windows ADS streams). CLI file-loading boundaries (`--config`, `--patroni-tls-*`) route through `src/cli/bounded-file-reader.ts` (`lstatSync` → ancestor symlink check → `O_NOFOLLOW` → `fstatSync` `dev`/`ino` parity → bounded `readSync`).
- **Constant-Time Bearer Auth**: Simple `--auth-token` checks compare SHA-256 digests via `crypto.timingSafeEqual`.
- **Strict Host, Body & Session Isolation**:
  - `validateHostHeader()` runs on every HTTP request and rejects path/userinfo/query characters (`@`, `/`, `\`, `?`, `#`).
  - `readBody()` enforces `maxBodySize` (default `1 MB`), JSON nesting depth `<= 32`, and JSON-RPC batch size `<= 16`; `validatePostContentType()` rejects missing, empty, or non-JSON `Content-Type` headers on `POST /mcp` with HTTP `415`.
  - Stateful `Mcp-Session-Id` sessions are managed by `StreamableSessionManager`: bound to the authenticated principal (returning `403` on cross-principal reuse), isolated via per-session `PostgresMcpServer` instances (`bindGlobalLogger: false`), capped at `1,000` global / `50` per-principal sessions, swept every `1 minute` with a `30-minute` idle timeout and `24-hour` absolute TTL, and protected by `inFlightRequests` reference counting so active streaming tools are never evicted mid-call.
  - Rate limiting extracts the rightmost non-private `X-Forwarded-For` hop when `trustProxy: true` (or the exact hop count from the right when `trustProxyHops` is configured behind internal proxies) and caps tracked IP buckets at `10,000`.
- **Docker Container (`Dockerfile`)**: Multi-stage `node:24-alpine` + `pnpm --frozen-lockfile` build running as non-root `appuser` (`UID 1001`) with `/app` hardened read-only (`root:appgroup`, `a-w`), writable audit state isolated to `/var/lib/postgres-mcp-audit` (`0700`), and `ENV HOST=127.0.0.1` by default.

---

## 🔐 Audit Trail, Redaction & Prompt-Injection Defenses

- **Restrictive Audit, `SystemDb` Sidecar & Snapshot Permissions**: Audit log directories and `snapshots/` are created with `0o700` permissions; JSONL audit logs and `.snapshot.json.gz` files use `0o600` permissions, reject symlinks via `lstat()`, and decompress snapshots asynchronously with a bounded `maxOutputLength` (`~52 MB`) to block zip bombs. The `SystemDb` SQLite sidecar (`<auditLogPath>.sqlite`) enforces `PRAGMA trusted_schema = OFF` before `busy_timeout` and `WAL`, `.immediate()` write transactions, `ESCAPE '\'` literal wildcard escaping on `pg_audit_search`, and `setImmediate`-sliced retention pruning.
- **Recursive Secret & SQL Literal Redaction (`src/utils/log-sanitizer.ts`, `src/utils/pg-sql-redactor.ts`)**: Logs, MCP logging notifications, and non-redacted audit entries scrub sensitive keys across nested objects and arrays (including sensitive `pg_settings` values in `postgres://settings` and `pg_show_settings` via `redactPgSettingValue`, `QueryError.details.sql`, and SQL-bearing audit keys matching `SQL_FIELD_KEY_RE` plus `statements: string[]`), redact inline DSNs (`postgres://user:pass@host`), Bearer/Basic tokens, `password=...` pairs, and PostgreSQL SQL string/dollar-quoted/Unicode/bit-hex literals (fail-closed on unterminated literals), and strip C0, `0x7F`, C1 (`0x80–0x9F`), Unicode line separators (`U+2028`/`U+2029`), and BiDi override characters. `postgres://table/{name}` (`src/server/table-resource.ts`) also redacts SQL literals in SQL-expression metadata fields (`defaultValue`, `generatedExpression`, `checkClause`, `definition`, `indexdef`, `partitionKey`, `predicate`, and `indexes[].columns`) before fencing, and wrapped PostgreSQL errors in `QueryError.cause` / `formatHandlerErrorResponse` are sanitized before returning structured MCP error responses.
- **Per-Response Nonce Fencing, Cache Scope & Per-Principal Insights Isolation**: Untrusted peer query strings, job commands, extension/catalog metadata, SQL definitions, and error text surfaced across PostgreSQL resources (including `postgres://activity`, `postgres://locks`, `postgres://cron`, `postgres://kcache`, `postgres://performance`, `postgres://vacuum`, `postgres://table/{name}`, and catalog/extension/metrics/health diagnostics), tool handlers (`pg_list_tables`, `pg_list_views`, `pg_get_indexes`, `pg_object_details`, `pg_dump_table`, `pg_list_extensions`, `pg_schema_snapshot`, `pg_constraint_analysis`, `pg_analyze_workload_indexes`, `pg_list_partitions`, `pg_partition_info`, `pg_cron_list_jobs`, `pg_cron_job_run_details`, `pg_role_rls_policies` including identifiers/roles, `pg_migration_{history,status,rollback}`, `pg_security_ssl_status` `client_dn`, `pg_stat_activity`, `pg_locks`, `pg_kcache_*`, `pg_diagnose_database_performance`, backup diff, performance, schema, and vector management tools), MCP-boundary error messages (`formatToolErrorResult` / `invokeResourceSafely`), and user-supplied memo entries in `postgres://insights` are sanitized (`<untrusted_remote_content` tag-spoofing sequences neutralized and C0/C1/BiDi control characters stripped) and wrapped in per-response 128-bit random `<untrusted_remote_content_<32-hex>>` delimiters (`ttlMs: 0`, `SEP-2549` `cacheScope: "private"` via `src/server/sdk-options.ts`). Dynamic, database, audit, and metrics resources default to `cacheScope: "private"`. `postgres://insights` is strictly partitioned by `[iss, sub, client_id]` (bounded at `4,000` chars/entry, `500` entries / `100,000` chars per principal, `128` principals LRU, `500,000` chars global), is pull-only (non-subscribable), and requires OAuth `write` scope on `pg_append_insight`.
- **Cryptographic Work-Factor Bounds (`src/adapters/postgresql/schemas/extensions/pgcrypto-bounds.ts`)**: `pg_pgcrypto_crypt` caps bcrypt (`$2a$`/`$2b$`/`$2x$`/`$2y$`, cost `4–16`), Extended DES (`xdes`, `<= 100,000`), and PG 18 SHA-crypt (`$5$`/`$6$` `rounds=1000..100,000`); `pg_pgcrypto_encrypt` allowlists PGP option keys and caps `s2k-count` (`1024–65,536`) to prevent `read`-scoped backend CPU exhaustion.
- **Authenticated Observability Endpoint (`/metrics`)**: `GET`/`HEAD /metrics` enforces the same HTTP Bearer/OAuth `read`-scope authentication and `Host` header validation as `/mcp`. On the main HTTP transport, validly authenticated static-Bearer scrapers (or unauthenticated loopback `/metrics` when auth is disabled) are exempt from per-IP rate limiting; on the standalone `stdio` exporter (`startStdioMetricsServer`), only requests presenting a valid static Bearer token bypass per-IP rate limiting (`429` still applies when `authToken` is unset).
- **Opt-In Ecosystem Boundaries (`pgbouncer`, `patroni`, `pgbackrest`)**: All three integrations are disabled by default (fail-closed `*_NOT_CONFIGURED` errors, zero default credentials). PgBouncer uses a dedicated Simple-Query `pg.Pool` with immutable verb allowlisting and `SHOW CONFIG` secret redaction (omitting `SHUTDOWN`/`SUSPEND`/`KILL`). Patroni routes every REST call through DNS-pinned SSRF protection (unconditionally blocking cloud metadata `169.254.0.0/16` / `fe80::/10` and `3xx` redirects, disallowing LLM-supplied URLs, restricting `PATCH /config` to `{ pause }`, and requiring `confirm: true` on `failover`/`reinitialize`). pgBackRest spawns with `shell: false`, minimal `env` allowlist, `5 MiB` output cap, single-token `--key=value` validation, and triple-gated live PITR restores (`--allow-pgbackrest-restore` + `confirm: true` + `ALLOWED_IO_ROOTS` `targetPath`).

---

## 🚨 Reporting Security Issues

| Version | Supported |
| ------- | --------- |
| 4.x.x   | ✅        |
| < 4.0   | ❌        |

If you discover a security vulnerability:

1. **Do not** open a public GitHub issue.
2. Submit a private report via [GitHub Security Advisories](https://github.com/neverinfamous/postgres-mcp/security/advisories/new) or email **admin@adamic.tech**.
3. Include reproduction steps and affected configuration details.

### Response Timeline

- **Initial Response**: Within 48 hours
- **Status Update**: Within 7 days
- **Fix & Coordinated Disclosure**: Prioritized by severity; reporters are credited in GitHub Security Advisories and release notes unless anonymity is requested.
