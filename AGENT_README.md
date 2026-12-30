# Agent Quick Reference: postgres-mcp

> PostgreSQL MCP Server binding the Model Context Protocol (MCP SDK v2.6.0) to a secure PostgreSQL backend with connection pooling, smart tool filtering & meta-groups across 29 tool groups (320 tools), `isolated-vm` V8 isolate Code Mode, OAuth 2.1, `ALLOWED_IO_ROOTS` filesystem sandboxing, SEP-2640 bundled skills (`skill://`), SEP-2549 cache hints, `ResourceTemplate` URIs (`postgres://help/{group}`, `postgres://table/{name}`), `resources/subscribe`, `MetricsRegistry` (`postgres://metrics` + Prometheus `/metrics`), `SystemDb` SQLite sidecar (`pg_audit_search`), opt-in OpenTelemetry, opt-in ecosystem integrations (`PgBouncer`, `Patroni`, `pgBackRest`), dedicated `replication` group, and first-class extension ecosystems (`pgvector`, `PostGIS`, `pg_cron`, `pg_partman`, `pgcrypto`, `citext`, `ltree`, `pg_stat_kcache`, `HypoPG`, `pg_stat_statements`, `pg_trgm`, `fuzzystrmatch`).

## Key Commands (`pnpm`)

Run static validation gates **sequentially** (never concurrently):

```bash
pnpm run lint                # ESLint over src/ and scripts/
pnpm run typecheck           # tsgo --noEmit (tsconfig.json + tsconfig.scripts.json)
pnpm run build               # Clean & compile TypeScript to dist/
pnpm test                    # Vitest unit/integration suite
pnpm run test:e2e            # Playwright E2E suite (serial workers recommended)
pnpm run generate:instructions # Compile markdown help into src/constants/server-instructions{,-data-1,-data-2,-data-3}.ts
pnpm run generate:code-map   # Regenerate tool-group tables in test-server/code-map.md
```

## Architecture & Conventions

- **Package Manager**: `pnpm` (Node.js >= 24, strict TypeScript ESM). Never commit secrets or `.env` files.
- **Configuration & HTTP Filesystem Gate**: Supports `--config <path>` (`MCP_CONFIG_FILE`, YAML/JSON) and `--dump-config` (secret-redacted effective JSON). `--transport http` requires explicit `--allowed-io-roots <dirs>` (`ALLOWED_IO_ROOTS`) at startup.
- **Code Mode & Token Visibility**: Prefer Code Mode (`pg_execute_code` via `isolated-vm`) when orchestrating multi-step workflows; inspect `_meta.tokenEstimate` / `metrics.tokenEstimate` and `postgres://audit` for calibrated token consumption.
- **Generated / Test Reference Docs**:
  - Architectural and tool code map: [test-server/code-map.md](test-server/code-map.md) (`pnpm run generate:code-map`)
  - Public documentation wiki: companion `postgres-mcp.wiki` repository
  - Server instructions generator: `pnpm run generate:instructions` (`scripts/generate-server-instructions.ts`)
  - Security policy & changelog: [SECURITY.md](SECURITY.md) • [CHANGELOG.md](CHANGELOG.md)

## Repository Map

<!-- BEGIN: REPO_TREE -->
```text
postgres-mcp/
├── .github/ (18 files)                           # GitHub Actions CI, E2E, CodeQL, Docker, and Dependabot workflows
├── docs/                                         # Architecture references and benchmark history
│   └── benchmarks.jsonl                          # Recorded Vitest benchmark history log
├── examples/                                     # Runnable local deployment templates
│   ├── basic-postgres-datadog/ (4 files)         # Single-node PostgreSQL, exporter, and Datadog Agent Compose stack
│   ├── dashboards/ (6 files)                     # Portable Datadog JSON dashboard templates for postgres-mcp
│   ├── enterprise-ha-postgres/ (5 files)         # Primary/hot-standby PostgreSQL HA replication and Datadog stack
│   ├── full-observability-ecosystem/ (16 files)  # Full Prometheus, Grafana, Loki, Alloy, and Datadog observability stack
│   └── oauth-keycloak/ (3 files)                 # Local Keycloak 26.8.4 OAuth 2.1 Compose stack and realm export
├── releases/ (17 files)                          # Release notes archive
├── scripts/                                      # Build and documentation generation scripts
│   ├── check-comment-hygiene.ts                  # AST comment-hygiene checker for inline audit IDs and path leaks
│   ├── code-map-ts-hook.ts                       # Confined Node TS-resolution hook and bounded file I/O for code-map codegen
│   ├── generate-server-instructions.ts           # Compiles markdown help into server-instructions.ts
│   ├── record-bench.mjs                          # Runs Vitest benchmarks and appends JSONL history to docs/benchmarks.jsonl
│   ├── run-checks.ts                             # Static lint, typecheck, comment-hygiene, and 500-line ceiling verifier
│   ├── run-ecosystem-e2e.ts                      # Automated live ecosystem E2E runner (`pnpm run test:e2e:ecosystem`).
│   ├── update-badges-commit.ts                   # Release-branch check and commit runner for badge updates
│   ├── update-badges-metrics.ts                  # Zod-validated coverage and Playwright metrics loader
│   ├── update-badges.ts                          # Updates README test and coverage badges after test runs
│   ├── update-code-map.ts                        # Regenerates tool-group, prompt, and resource tables in test-server/code-map.md
│   ├── verify-pg18-exporter-queries.ts           # Verifies PG 18 postgres_exporter queries.yaml against live PostgreSQL
│   ├── verify-ssot-checks.ts                     # Checklist slicing, stale-count, unknown-tool, and own-group SSoT checks
│   ├── verify-ssot-io.ts                         # Cohesive formatting and bounded symlink-safe output helpers split
│   ├── verify-ssot-probes.ts                     # Probe-drift regex checks and strict CLI argument parser
│   ├── verify-ssot-types.ts                      # Shared type-only contracts for SSoT verifier modules
│   ├── verify-ssot-wrappers.ts                   # Shared cross-group and hand-wired Code Mode wrapper constants
│   └── verify-ssot.ts                            # Verifies tool, alias, prompt, resource, and test-suite SSoT parity
├── skills/                                       # SEP-2640 bundled agent skills (postgres, opentelemetry, datadog)
│   ├── datadog/ (63 files)                       # Bundled Datadog agent skill & sub-skills
│   ├── opentelemetry/ (1 file)                   # Bundled OpenTelemetry agent skill
│   ├── postgres/ (1 file)                        # Bundled PostgreSQL production standards skill
│   └── README.md                                 # postgres-mcp Agent Skills
├── src/                                          # PostgreSQL MCP Server TypeScript source
│   ├── __tests__/ (52 files)                     # Co-located adapter, CLI, and server unit tests
│   ├── adapters/ (388 files)                     # PostgreSQL adapter, 29 tool groups, extensions, and schemas
│   ├── audit/ (16 files)                         # JSONL audit logging and snapshot/diff tracking
│   ├── auth/ (34 files)                          # OAuth 2.1, JWT/JWKS validation, and scope enforcement
│   ├── cli/ (26 files)                           # CLI argument parsing, config file loader, ecosystem options, and server starters
│   ├── codemode/ (36 files)                      # isolated-vm V8 isolate sandboxed Code Mode engine
│   ├── constants/ (36 files)                     # Compiled and markdown server instructions and defaults
│   ├── filtering/ (3 files)                      # Dynamic tool-group filter parser and registry
│   ├── observability/ (14 files)                 # MetricsRegistry, Prometheus exposition, and SystemDb SQLite sidecar
│   ├── pool/ (3 files)                           # PostgreSQL pg connection pool management
│   ├── server/ (17 files)                        # MCP v2.6.0 server, SdkLogger, bundled skills, templates, and subscriptions
│   ├── transports/ (15 files)                    # stdio and Streamable HTTP (stateful + stateless) transports + RPC scope guard
│   ├── types/ (10 files)                         # Core adapter, tool, and protocol TypeScript interfaces
│   ├── utils/ (38 files)                         # SQL identifier quoting, error formatting, and token estimation
│   ├── cli.ts                                    # CLI binary entrypoint
│   └── index.ts                                  # Library and server programmatic entrypoint
├── test-server/                                  # Manual agent QA matrices, schemas, and code maps
│   ├── infrastructure/ (14 files)                # Test database container & environment setup
│   ├── test-advanced/ (35 files)                 # Second-pass stress and edge-case test prompts
│   ├── test-tool-groups/ (35 files)              # Direct tool-group deterministic checklists
│   ├── test-tool-groups-codemode/ (35 files)     # Code Mode deterministic tool-group checklists
│   ├── code-map.md                               # Architecture and handler-to-tool code map
│   ├── README.md                                 # Agent testing protocol and Postgres connection guide
│   ├── reset-database.ps1                        # PowerShell script to reset Docker PostgreSQL test DB
│   ├── test-database.sql                         # Core seed SQL for test_* tables
│   ├── test-preflight.md                         # Pre-flight slim instructions and resource validation
│   ├── test-resources.sql                        # Seed SQL for resource test data
│   └── Tool-Reference.md                         # Complete reference of 320 MCP tools by group
├── tests/                                        # Integration and Playwright E2E test suites
│   ├── e2e/ (75 files)                           # Playwright MCP protocol, auth, and HTTP transport specs
│   └── README.md                                 # Test suite organization and execution guide
├── AGENT_README.md                               # Agent-optimized repository quick reference
├── AGENTS.md                                     # Agent Engineering & Security Invariants — `postgres-mcp`
├── CHANGELOG.md                                  # Version changelog
├── DOCKER_README.md                              # Docker Hub image overview
├── Dockerfile                                    # Multi-stage container build
├── eslint.config.js                              # ESLint flat configuration
├── package.json                                  # Dependencies, bin entrypoint, and pnpm scripts
├── playwright.config.ts                          # Playwright E2E runner configuration
├── README.md                                     # Human-readable project documentation
├── SECURITY.md                                   # Security policy and vulnerability disclosure
├── tsconfig.build.json                           # Production TypeScript compilation config
├── tsconfig.json                                 # TypeScript strict configuration
├── tsconfig.scripts.json                         # TypeScript config for scripts/ typechecking
└── vitest.config.ts                              # Vitest unit/coverage test configuration
```
<!-- END: REPO_TREE -->
