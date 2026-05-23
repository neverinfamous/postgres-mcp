# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- **Code Mode**: Added V8 `codeGeneration: { strings: false, wasm: false }` — disables `eval()` and `Function()` construction from strings at the engine level
- **Code Mode**: Added prototype freezing — all built-in prototypes (Object, Function, Array, Error, Map, Set, Promise, Date, typed arrays, JSON, Math) frozen inside the vm context to prevent dynamic constructor chain escapes
- **Code Mode**: Nullified `Proxy` constructor in sandbox context — prevents meta-object protocol abuse
- **Code Mode**: Added bracket-notation constructor blocked pattern (`['constructor']`) — blocked patterns now 18 (was 17)
- **Code Mode**: Added RPC allowlist validation — host-side validation rejects any worker RPC call whose `group.method` wasn't in the original serialized bindings
- **Code Mode**: Added streaming egress boundary enforcement — result serialization aborted mid-flight when exceeding `CODE_MODE_MAX_RESULT_SIZE` (default 100KB, max 50MB), replacing post-hoc check that could OOM on oversized payloads
- **Code Mode**: Added `CODE_MODE_MAX_RESULT_SIZE` env var support (default 100KB, max 50MB)

### Changed

- **Docs**: Standardized README.md layout, badges, and headers to match the fleet
- **Docs**: Fixed stale tool group count references in README.md — "22 tool groups" → "25 tool groups" (2 locations), "231 tools" → "278 tools"
- **Docs**: Updated SECURITY.md sandbox section with fleet-standard protections — V8 codeGeneration, frozen prototypes, RPC allowlist, streaming egress boundary, corrected blocked pattern count (17→18), corrected result output size (10MB→100KB)
- **Docs**: Updated `mcp-config-example.json` — added `CODEMODE_ISOLATION` and `CODE_MODE_MAX_RESULT_SIZE` env vars
- **Docs**: Added `CODEMODE_ISOLATION` and `CODE_MODE_MAX_RESULT_SIZE` to README.md and DOCKER_README.md env var reference tables
- **Docs**: Added Code Mode section to `.env.example` with `CODEMODE_ISOLATION` and `CODE_MODE_MAX_RESULT_SIZE`

### Fixed

- **Progress Notifications**: Fixed an ESLint `@typescript-eslint/restrict-template-expressions` error in the `admin/backup` tools by explicitly coercing data lengths to strings during progress emission.
