# Unreleased Changes

## [Unreleased](https://github.com/neverinfamous/postgres-mcp/compare/v2.1.2...HEAD)

### Added

- **docs**: `CODEMODE_ISOLATION` and `CODE_MODE_MAX_RESULT_SIZE` environment variables to `.env.example`, `mcp-config-example.json`, and reference tables
- **CI/CD:** Added Docker smoke test job to `docker-publish.yml` that verifies binary loading and HTTP transport starts successfully before images are pushed to the registry
- **CI/CD:** Added Docker smoke test job to `lint-and-test.yml` for PR-level validation, catching dependency resolution failures before merge

### Changed

- **docs**: Standardized `README.md` layout, badges, and headers to match the fleet
- **docs**: Synchronized tool group count references (25 groups, 278 tools) and sandbox protection details in `SECURITY.md` and `README.md`

### Fixed

- **admin/backup**: Handled `@typescript-eslint/restrict-template-expressions` errors by explicitly coercing data lengths to strings during progress emission

### Security

- **codemode**: Enforced V8 `codeGeneration` restrictions to disable `eval()` and string-based `Function()` construction
- **codemode**: Frozen built-in prototypes within the VM context to prevent dynamic constructor chain escapes
- **codemode**: Nullified `Proxy` constructor and added bracket-notation (`['constructor']`) blocked pattern to prevent meta-object protocol abuse
- **codemode**: Implemented host-side RPC allowlist validation to reject unauthorized worker method invocations
- **codemode**: Enforced streaming egress boundaries to abort oversized result serialization mid-flight, preventing OOM vulnerabilities
