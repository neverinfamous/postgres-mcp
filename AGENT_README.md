# Agent Quick Reference: postgres-mcp

> PostgreSQL MCP Server binding the Model Context Protocol (MCP SDK v2.5.0) to a secure PostgreSQL backend with connection pooling, smart tool filtering & meta-groups across 25 tool groups (284 tools), `isolated-vm` V8 isolate Code Mode, OAuth 2.1, `ALLOWED_IO_ROOTS` filesystem sandboxing, SEP-2640 bundled skills (`skill://`), SEP-2549 cache hints, `ResourceTemplate` URIs (`postgres://help/{group}`, `postgres://table/{name}`), `resources/subscribe`, `MetricsRegistry` (`postgres://metrics` + Prometheus `/metrics`), `SystemDb` SQLite sidecar (`pg_audit_search`), opt-in OpenTelemetry, and first-class extension ecosystems (`pgvector`, `PostGIS`, `pg_cron`, `pgcrypto`, `citext`, `ltree`, `pg_stat_kcache`, `HypoPG`).

## Key Commands (`pnpm`)

Run static validation gates **sequentially** (never concurrently):

```bash
pnpm run lint              # ESLint over src/
pnpm run typecheck         # tsc --noEmit
pnpm run build             # Clean & compile TypeScript to dist/
pnpm test                  # Vitest unit/integration suite
pnpm run test:e2e          # Playwright E2E suite (serial workers recommended)
```

## Architecture & Conventions

- **Package Manager**: `pnpm` (Node.js >= 24, strict TypeScript ESM). Never commit secrets or `.env` files.
- **Code Mode & Token Visibility**: Prefer Code Mode when orchestrating multi-step workflows; inspect `_meta.tokenEstimate` / `metrics.tokenEstimate` and `postgres://audit` for token consumption.
- **Generated / Test Reference Docs**:
  - Architectural and tool code map: [test-server/code-map.md](test-server/code-map.md)
  - Public documentation wiki: companion `postgres-mcp.wiki` repository
  - Server instructions generator: `pnpm run generate:instructions` (`scripts/generate-server-instructions.ts`)
  - Security policy & changelog: [SECURITY.md](SECURITY.md) • [CHANGELOG.md](CHANGELOG.md)

## Repository Map

<!-- BEGIN: REPO_TREE -->
```text
postgres-mcp/
├── .github/ (16 files)                        # GitHub Actions CI, E2E, CodeQL, Docker, and Dependabot workflows
├── examples/                                  # Runnable local deployment templates
│   └── oauth-keycloak/ (3 files)              # Local Keycloak 26.8.2 OAuth 2.1 Compose stack and realm export
├── releases/ (17 files)                       # Release notes archive
├── scripts/                                   # Build and documentation generation scripts
│   ├── generate-server-instructions.ts        # Compiles markdown help into server-instructions.ts
│   ├── update-badges-commit.ts                # Release-branch check and commit runner for badge updates
│   ├── update-badges-metrics.ts               # Zod-validated coverage and Playwright metrics loader
│   ├── update-badges.ts                       # Updates README test and coverage badges after test runs
│   └── update-code-map.ts                     # Regenerates tool-group tables in test-server/code-map.md
├── skills/                                    # SEP-2640 bundled agent skills (postgres, opentelemetry, datadog)
├── src/                                       # PostgreSQL MCP Server TypeScript source
│   ├── __tests__/ (16 files)                  # Co-located adapter, CLI, and server unit tests
│   ├── adapters/ (310 files)                  # PostgreSQL adapter, 25 tool groups, extensions, and schemas
│   ├── audit/ (9 files)                       # JSONL audit logging and snapshot/diff tracking
│   ├── auth/ (20 files)                       # OAuth 2.1, JWT/JWKS validation, and scope enforcement
│   ├── cli/ (7 files)                         # CLI argument parsing, subcommands, audit options, and server starters
│   ├── codemode/ (23 files)                   # isolated-vm V8 isolate sandboxed Code Mode engine
│   ├── constants/ (31 files)                  # Compiled and markdown server instructions and defaults
│   ├── filtering/ (3 files)                   # Dynamic tool-group filter parser and registry
│   ├── pool/ (2 files)                        # PostgreSQL pg connection pool management
│   ├── server/ (11 files)                     # MCP v2.5.0 server, SdkLogger, bundled skills, templates, and subscriptions
│   ├── transports/ (11 files)                 # stdio and Streamable HTTP (stateful + stateless) transports + RPC scope guard
│   ├── types/ (10 files)                      # Core adapter, tool, and protocol TypeScript interfaces
│   ├── utils/ (23 files)                      # SQL identifier quoting, error formatting, and token estimation
│   ├── cli.ts                                 # CLI binary entrypoint
│   └── index.ts                               # Library and server programmatic entrypoint
├── test-server/                               # Manual agent QA matrices, schemas, and code maps
│   ├── scripts/ (5 files)                     # Prompt/annotation validation and test helper scripts
│   ├── test-advanced/ (31 files)              # Second-pass stress and edge-case test prompts
│   ├── test-tool-groups/ (31 files)           # Direct tool-group deterministic checklists
│   ├── test-tool-groups-codemode/ (31 files)  # Code Mode deterministic tool-group checklists
│   ├── code-map.md                            # Architecture and handler-to-tool code map
│   ├── README.md                              # Agent testing protocol and Postgres connection guide
│   ├── reset-database.ps1                     # PowerShell script to reset Docker PostgreSQL test DB
│   ├── test-database.sql                      # Core seed SQL for test_* tables
│   ├── test-preflight.md                      # Pre-flight slim instructions and resource validation
│   ├── test-resources.sql                     # Seed SQL for resource test data
│   └── Tool-Reference.md                      # Complete reference of 284 MCP tools by group
├── tests/                                     # Integration and Playwright E2E test suites
│   ├── e2e/ (55 files)                        # Playwright MCP protocol, auth, and HTTP transport specs
│   └── README.md                              # Test suite organization and execution guide
├── AGENT_README.md                            # Agent-optimized repository quick reference
├── CHANGELOG.md                               # Version changelog
├── DOCKER_README.md                           # Docker Hub image overview
├── Dockerfile                                 # Multi-stage container build
├── eslint.config.js                           # ESLint flat configuration
├── package.json                               # Dependencies, bin entrypoint, and pnpm scripts
├── playwright.config.ts                       # Playwright E2E runner configuration
├── README.md                                  # Human-readable project documentation
├── SECURITY.md                                # Security policy and vulnerability disclosure
├── tsconfig.json                              # TypeScript strict configuration
└── vitest.config.ts                           # Vitest unit/coverage test configuration
```
<!-- END: REPO_TREE -->
