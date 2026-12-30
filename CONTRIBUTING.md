# Contributing to postgres-mcp

Thank you for your interest in contributing to postgres-mcp! This project is built by developers, for developers, and we welcome contributions that make the PostgreSQL MCP experience better for everyone.

## 🚀 Quick Start

1. **Fork the repository** on GitHub
2. **Clone your fork** locally
3. **Create a feature branch** from `main`
4. **Make your changes** and test thoroughly
5. **Submit a pull request** with a clear description

## 🛠️ Development Setup

### Prerequisites

- **Node.js 24+** (see `engines` in `package.json`)
- **pnpm** (`packageManager` in `package.json`)
- **Git** (for version control)
- **PostgreSQL** (local instance or Docker)
- **Docker** (optional, for container testing)

### Local Development

```bash
# Clone your fork
git clone https://github.com/YOUR_USERNAME/postgres-mcp.git
cd postgres-mcp

# Install dependencies
pnpm install

# Build TypeScript
pnpm run build

# Run the test suite
pnpm test

# Run the full quality check
pnpm run check   # Runs ESLint, tsgo typecheck, 500-line ceiling + path-containment checks, and code-map regeneration (scripts/run-checks.ts)
```

### Running the Server Locally

```bash
# Connect to a local PostgreSQL instance via stdio
node dist/cli.js --transport stdio --postgres "postgresql://user:pass@localhost:5432/mydb"

# Streamable HTTP transport (requires explicit --allowed-io-roots)
node dist/cli.js --transport http --port 3000 --allowed-io-roots /tmp --postgres "postgresql://user:pass@localhost:5432/mydb"
```

> **Connection string required.** The server requires a valid PostgreSQL connection string. For local testing, you can use a `.env` file or pass the string directly. Never commit credentials to version control.

### Docker Development (Optional)

```bash
# Build the Docker image locally
docker build -f Dockerfile -t postgres-mcp-dev .

# Run with a connection string
docker run --rm -i postgres-mcp-dev --transport stdio --postgres "postgresql://user:pass@host:5432/mydb"
```

## 📋 What We're Looking For

We especially welcome contributions in these areas:

### 🎯 High Priority

- **Bug fixes** and stability improvements
- **Performance improvements** (faster tool dispatch, reduced overhead, connection pool tuning)
- **New tools** that extend PostgreSQL capabilities within existing groups
- **Better error messages** with actionable remediation hints

### 🔍 Medium Priority

- **Enhanced Code Mode** `isolated-vm` V8 C++ isolate operations and sandbox capabilities
- **Additional PostGIS / pgvector** advanced spatial/math tool coverage
- **New PostgreSQL extensions integrations** (e.g., TimescaleDB)
- **Documentation improvements** and Playwright end-to-end examples

### 💡 Future Features

- **New tool groups** for specialized PostgreSQL workflows
- **Additional PostgreSQL extension** integrations
- **Performance benchmarks** for new hot paths
- **IDE-specific integrations** beyond MCP

## 🧪 Testing Your Changes

### Automated Testing

```bash
# Run all tests
pnpm test

# Run tests with coverage
pnpm run test:coverage

# Run a specific test file
pnpm exec vitest run src/__tests__/your-test-file.test.ts

# Run benchmarks
pnpm run bench
```

### Quality Checks

```bash
# Lint + type check (required before submitting)
pnpm run check   # ESLint + tsgo typecheck + 500-line ceiling, path-containment & code-map regeneration

# Or individually
pnpm run lint        # ESLint over src/ and scripts/
pnpm run typecheck   # TypeScript strict-mode type checking (tsconfig.json + tsconfig.scripts.json)
```

### End-to-End Tests

The Playwright E2E suite validates stdio and Streamable HTTP (`StreamableSessionManager` stateful + `--stateless`) transport parity:

```bash
pnpm run test:e2e
```

### Manual Testing with MCP Client

Add your local build to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "postgres-mcp-dev": {
      "command": "node",
      "args": [
        "path/to/your/postgres-mcp/dist/cli.js",
        "--transport",
        "stdio",
        "--postgres",
        "postgresql://user:pass@localhost:5432/mydb"
      ]
    }
  }
}
```

### Docker Testing

```bash
# Build and run locally
docker build -f Dockerfile -t postgres-mcp-dev .
docker run --rm -i postgres-mcp-dev --transport stdio --postgres "postgresql://user:pass@host:5432/mydb"
```

## 📝 Coding Standards

### TypeScript Code Style

- **Strict mode** — `tsconfig.json` and `tsconfig.scripts.json` enforce strict TypeScript
- **ESLint** — Run `pnpm run lint` to validate `src/` and `scripts/`
- **Formatting** — Follow existing TypeScript style and validate with `pnpm run lint` (ESLint enforces code style across `src/` and `scripts/`)
- **Type safety** — Avoid `any`; use proper types and Zod schemas
- **Modularity** — Keep files under ~500 lines; split into sub-modules when approaching the limit
- **Token estimation** — Use calibrated content-type-aware token estimation (`src/utils/tokens.ts`: `/3` JSON, `/3.5` SQL, `/4` text)
- **Error handling** — Use structured `{success, error, code, category, suggestion, recoverable}` responses in tool handlers

### File Naming

All files and directories use **kebab-case** (lowercase with dashes):

- ✅ `database-adapter.ts`, `tool-filter.ts`, `pool-manager/`
- ❌ `DatabaseAdapter.ts`, `toolFilter.ts`

### Structured Error Handling

Every tool must return structured error responses — never raw exceptions:

```json
{
  "success": false,
  "error": "Descriptive message with context",
  "code": "MODULE_ERROR_CODE",
  "category": "validation",
  "suggestion": "Actionable remediation hint",
  "recoverable": true
}
```

Error logic should leverage the `PostgresMcpError` hierarchy (e.g., `ValidationError`, `QueryError`, `ConnectionError`, `PoolError`, `AuthenticationError`, `AuthorizationError`, `TransactionError`, `ExtensionNotAvailableError`, `ConfigurationError`, `ResourceNotFoundError`, `TimeoutError`, `RateLimitError`, `ConflictError`, and `IoPathError`). Our auto-refinement system maps generic codes to specific ones (e.g., `QUERY_ERROR` → `TABLE_NOT_FOUND`) and populates suggestions. Catch at the handler boundary and return `formatHandlerErrorResponse(error)` to ensure a compliant JSON payload. Always propagate stack traces — don't swallow errors.

### Input Validation

- All parameters are validated via **Zod schemas** with explicit coercion controls (e.g., `z.preprocess(coerceStrictNumber, z.number().optional())` in strict handler `XxxSchema` validators only — never in MCP-visible `*SchemaBase` schemas — instead of aggressive `z.coerce.number()`)
- Output schemas are strictly defined to guarantee AI agents receive deterministic P154-compliant structures (explicitly setting `openWorldHint`: `false` for database/local tools, `true` for external network APIs such as Patroni)
- Invalid inputs must return structured errors, automatically handled by `formatHandlerErrorResponse()` without raw Zod validation messages
- SQL injection is prevented via **parameter binding** — never interpolate user input into SQL strings

### Logging

Use the centralized logger with structured payloads. Include: `module`, `operation`, `entityId`, `context`, and `stack` (for errors). Supports all 8 RFC 5424 severity levels: `debug`, `info`, `notice`, `warning`, `error`, `critical`, `alert`, `emergency`.

### Docker Considerations

- **Multi-stage builds** — Keep images lean
- **Security** — Run as non-root user, minimal privileges
- **Multi-platform** — Test on both amd64 and arm64 when possible
- **Documentation** — Update Docker guides if needed

## 🔧 Adding or Modifying Tools

postgres-mcp organizes 320 tools across 29 tool groups: `core`, `schema`, `introspection`, `migration`, `monitoring`, `replication`, `performance`, `stats`, `text`, `jsonb`, `docstore`, `vector`, `admin`, `security`, `roles`, `transactions`, `partitioning`, `backup`, `codemode`, opt-in ecosystem integrations (`pgbouncer`, `patroni`, `pgbackrest`), and PostgreSQL extensions (`postgis`, `ltree`, `citext`, `pgcrypto`, `partman`, `cron`, `kcache`). When adding a new tool:

1. **Define the tool input and output schemas** using Zod in the appropriate group under `src/adapters/postgresql/schemas/`
2. **Implement the handler** in the corresponding adapter directory under `src/adapters/postgresql/tools/` and register the tool in `TOOL_GROUPS` (`src/filtering/tool-constants.ts`)
3. **Add structured error handling** by letting the handler return `formatHandlerErrorResponse()` when exceptions are caught
4. **Write meaningful Vitest tests** and update E2E spec files if making systemic changes
5. **Add the tool to the group's help resource** (the markdown file under `src/constants/server-instructions/`), then run `pnpm run generate:instructions` and `pnpm run generate:code-map`
6. **Verify OAuth Scope** — ensure the new tool aligns with its group's defined OAuth 2.1 scope (`read`, `write`, or `admin`)
7. **Document your change** in commit trailers / release notes (see [Changelog](#-changelog) below)

## 🐛 Bug Reports

When reporting bugs, please include:

1. **Environment details** (OS, Node.js version, pnpm version)
2. **Steps to reproduce** the issue
3. **Expected vs actual behavior**
4. **PostgreSQL version** and relevant extensions enabled
5. **MCP client details** (Cursor version, Claude Desktop, configuration)
6. **Relevant logs** or error messages

Use our [Bug Report template](.github/ISSUE_TEMPLATE/bug_report.md) for consistency.

## 💡 Feature Requests

For new features, please provide:

1. **Use case description** — What problem does this solve?
2. **Proposed solution** — How should it work?
3. **Tool group fit** — Which group does this belong to, or does it need a new one?
4. **Alternatives considered** — What other approaches did you think about?
5. **Implementation notes** — Any technical considerations

Use our [Feature Request template](.github/ISSUE_TEMPLATE/feature_request.md).

## 🔄 Pull Request Process

### Before Submitting

- [ ] **Fork** the repository and create a feature branch
- [ ] **Test** your changes (`pnpm run check && pnpm test`)
- [ ] **Update documentation** if you changed APIs or behavior
- [ ] **Add examples** for new features
- [ ] **Document your change** in your PR description / commit trailers
- [ ] **Check** that existing functionality still works

### PR Description Should Include

- **Summary** of changes made
- **Testing** performed (how did you verify it works?)
- **Breaking changes** (if any)
- **Related issues** (fixes #123)

### Review Process

1. **Automated checks** must pass (lint, typecheck, tests)
2. **Maintainer review** — we'll provide feedback
3. **Address feedback** — make requested changes
4. **Merge** — once approved, we'll merge your PR

### What CI Will Check

| Workflow        | What It Does                                 |
| --------------- | -------------------------------------------- |
| **Lint & Test** | ESLint, TypeScript strict-mode, Vitest suite |
| **CodeQL**      | Static analysis for security vulnerabilities |
| **E2E**         | Playwright end-to-end transport parity tests |

All checks must pass before merge. Security steps **hard-fail on fixable issues** — this is intentional.

## 📄 Changelog

Summarize user-visible changes in your PR description and [Conventional Commit](https://www.conventionalcommits.org/) history (`History-Entry` / `History-Category` trailers) for Keep a Changelog aggregation in **[`CHANGELOG.md`](CHANGELOG.md)**:

- `### Added` — new features or tools
- `### Changed` — changes to existing functionality
- `### Fixed` — bug fixes
- `### Removed` — removed features
- `### Security` — vulnerability fixes

> **Do not edit `CHANGELOG.md` directly** during feature PRs — release notes are assembled automatically during the release process.

## 🎯 Development Tips

### Working with MCP

- **Test with a real PostgreSQL instance** — behaviour varies across versions and extension states
- **Check tool responses** — Ensure JSON responses are well-formed
- **Output schemas** — All tools have Zod output schemas; error responses must pass validation
- **Dual-schema pattern** — Relaxed schemas for SDK validation, strict schemas inside handlers

### Architecture Overview

```
src/
├── adapters/       # PostgreSQL queries, handlers, Zod schemas, prompts, and resources
├── audit/          # JSONL audit trail with session token estimates, pre-mutation snapshots, interceptor
├── auth/           # Transport-agnostic OAuth 2.1, scopes, DNS-pinned SSRF guard, RFC 6750 enforcement
├── cli/            # CLI argument parsing, config file loader, and server bootstrap
├── cli.ts          # Entry point
├── codemode/       # Sandboxed JavaScript execution (Code Mode — isolated-vm V8 C++ isolate + Acorn AST validator)
├── constants/      # Help content generation and dynamic server instructions
├── filtering/      # Tool filter parsing, meta-groups, group resolution
├── observability/  # MetricsRegistry, Prometheus /metrics exposition, and SystemDb SQLite sidecar
├── pool/           # Connection pool management
├── server/         # MCP server setup, bundled SEP-2640 skills, ResourceTemplates, subscriptions
├── transports/     # Streamable HTTP (StreamableSessionManager + --stateless) and stdio transport layer
├── types/          # Core TypeScript types (errors, schema, mcp, oauth)
├── utils/          # Logging, sanitization, validation, calibrated token estimation, error helpers
└── index.ts        # Public API exports
```

### Available Scripts

| Script                           | Purpose                                                       |
| -------------------------------- | ------------------------------------------------------------- |
| `pnpm run build`                 | Production build via tsup + tsgo                              |
| `pnpm run build:js`              | JavaScript bundle only (tsup)                                 |
| `pnpm run build:types`           | Declaration emit only (`tsgo --emitDeclarationOnly`)          |
| `pnpm run dev`                   | Watch mode (incremental builds)                               |
| `pnpm run check`                 | **Quality gate** — lint + typecheck + 500-line ceiling, path-containment & code-map regeneration |
| `pnpm run lint`                  | ESLint over `src/` and `scripts/`                             |
| `pnpm run lint:fix`              | Auto-fix ESLint issues and re-run lint checks                 |
| `pnpm run typecheck`             | TypeScript strict-mode type checking (`src/` + `scripts/`)    |
| `pnpm test`                      | Run all unit tests (Vitest)                                   |
| `pnpm run test:coverage`         | Tests with V8 coverage report                                 |
| `pnpm run test:e2e`              | Playwright end-to-end tests (stdio & Streamable HTTP)         |
| `pnpm run test:e2e:ecosystem`    | Ecosystem E2E tests (PgBouncer / Patroni / pgBackRest)        |
| `pnpm run test:badges`           | Refresh README coverage and E2E badges                        |
| `pnpm run bench`                 | Performance benchmarks (tinybench via Vitest)                 |
| `pnpm run bench:verbose`         | Benchmarks with detailed timings                              |
| `pnpm run bench:record`          | Record baseline benchmark run to `docs/benchmarks.jsonl`      |
| `pnpm run generate:instructions` | Compile markdown help into `server-instructions.ts`           |
| `pnpm run generate:code-map`     | Regenerate tool-group tables in `test-server/code-map.md`     |
| `pnpm run verify:ssot`           | Verify tool, alias, prompt, resource, and test-suite SSoT parity |

### Benchmarks

If your change touches a hot path (tool dispatch, schema parsing, auth, Code Mode, connection pool), run benchmarks to verify you haven't introduced a regression:

```bash
pnpm run bench
```

## 🔐 Security

If you discover a security vulnerability, **do not** open a public issue. Please follow our [Security Policy](SECURITY.md) and report it to **admin@adamic.tech**.

When contributing code, follow these security practices:

- **Parameter binding** for all SQL — never string interpolation
- **Input validation** via Zod schemas at tool boundaries
- **No secrets in code** — use environment variables (`.env` files are gitignored)
- **Typed error classes** with descriptive messages — don't expose internal details to end users
- **Transport Security** — preserve DNS rebinding protection and Slowloris DoS timeouts in HTTP layers

## 🤝 Community

- **Be respectful** — Follow our [Code of Conduct](CODE_OF_CONDUCT.md)
- **Ask questions** — Use GitHub Issues for discussion
- **Share ideas** — Feature requests and feedback welcome
- **Help others** — Answer questions and review PRs

## 📞 Getting Help

- **GitHub Issues** — Bug reports and feature requests
- **Documentation** — Check [README.md](README.md), [Wiki](https://github.com/neverinfamous/postgres-mcp/wiki), and Docker guides first
- **Email** — **admin@adamic.tech**

## 🏆 Recognition

Contributors are recognized in:

- **Release notes** — Major contributions highlighted
- **README** — Contributor acknowledgments
- **Git history** — Your commits are permanent record

Thank you for helping make postgres-mcp better for the developer community! 🚀
