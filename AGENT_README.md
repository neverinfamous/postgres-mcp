# Agent Quick Reference: postgres-mcp

> PostgreSQL MCP Server binding the Model Context Protocol to a secure PostgreSQL backend with connection pooling, smart tool filtering across 25 tool groups, V8 isolate Code Mode (`worker_threads`), OAuth 2.1, audit trails, and first-class extension ecosystems (`pgvector`, `PostGIS`, `pg_cron`, `pgcrypto`, `citext`, `ltree`, `pg_stat_kcache`, `HypoPG`).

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
├── .github/ (22 files)                        # GitHub Actions CI, E2E, CodeQL, Docker, and Dependabot workflows
├── releases/ (17 files)                       # Release notes archive
├── scripts/                                   # Build and documentation generation scripts
│   ├── generate-server-instructions.ts        # Compiles markdown help into server-instructions.ts
│   ├── patch-npm-deps.sh                      # Dockerfile helper patching bundled npm dependencies
│   ├── update-badges.ts                       # Updates README test and coverage badges after test runs
│   └── update-code-map.ts                     # Regenerates tool-group tables in test-server/code-map.md
├── src/                                       # PostgreSQL MCP Server TypeScript source
│   ├── __tests__/ (16 files)                  # Co-located adapter, CLI, and server unit tests
│   ├── adapters/ (280 files)                  # PostgreSQL adapter, 25 tool groups, extensions, and schemas
│   ├── audit/ (8 files)                       # JSONL audit logging and snapshot/diff tracking
│   ├── auth/ (20 files)                       # OAuth 2.1, JWT/JWKS validation, and scope enforcement
│   ├── cli/ (5 files)                         # CLI argument parsing and configuration loader
│   ├── codemode/ (18 files)                   # V8 isolate (worker_threads) sandboxed Code Mode engine
│   ├── constants/ (27 files)                  # Compiled and markdown server instructions and defaults
│   ├── filtering/ (3 files)                   # Dynamic tool-group filter parser and registry
│   ├── pool/ (2 files)                        # PostgreSQL pg connection pool management
│   ├── server/ (1 file)                       # MCP server factory and capability registration
│   ├── transports/ (10 files)                 # stdio, Streamable HTTP, and Legacy SSE transports
│   ├── types/ (10 files)                      # Core adapter, tool, and protocol TypeScript interfaces
│   ├── utils/ (21 files)                      # SQL identifier quoting, error formatting, and token estimation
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
│   ├── test-prompts.md                        # Prompt workflow validation checklist
│   ├── test-prompts.sql                       # Seed SQL for prompt_* tables
│   ├── test-resources.md                      # PostgreSQL resource URI validation checklist
│   ├── test-resources.sql                     # Seed SQL for resource test data
│   └── Tool-Reference.md                      # Complete reference of 278 MCP tools by group
├── tests/                                     # Integration and Playwright E2E test suites
│   ├── e2e/ (54 files)                        # Playwright MCP protocol, auth, and HTTP transport specs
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
