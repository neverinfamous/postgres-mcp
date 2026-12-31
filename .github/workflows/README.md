# CI/CD Workflows

This directory contains all GitHub Actions workflows for **postgres-mcp**. The pipeline is organized into four layers: continuous integration, security scanning, automated multi-arch container & SLSA L3 npm publishing, and dependency/Dockerfile drift maintenance.

## Workflow Map

```mermaid
flowchart LR
    subgraph Triggers["Triggers"]
        Push["push to main / tag v*"]
        PR["pull_request"]
        Sched["schedule (cron)"]
        Manual["workflow_dispatch"]
    end

    subgraph CI["CI"]
        GK["gatekeeper (orchestrator)"]
        LT["lint-and-test"]
        E2E["e2e (Playwright + PG 17)"]
    end

    subgraph Security["Security"]
        CQL["codeql"]
        SS["secrets-scanning"]
        SU["security-update (Trivy)"]
    end

    subgraph Release["Release"]
        DP["docker-publish"]
        NPM["publish-npm (SLSA L3)"]
    end

    subgraph Maintenance["Maintenance"]
        DPD["dockerfile-patch-drift"]
    end

    Push --> GK
    Push --> SS
    GK -->|workflow_call| LT
    GK -->|workflow_call| CQL
    GK -->|workflow_call| SS
    GK -->|workflow_call| SU
    GK -->|"tag v* (all gates pass)"| DP
    DP -->|after image scan and push| NPM

    PR --> LT
    PR --> CQL
    PR --> SS
    PR --> SU
    PR --> DPD

    Sched --> CQL
    Sched --> SU
    Sched --> DPD

    Manual --> E2E
    Manual --> CQL
    Manual --> SU
    Manual --> DPD
    Manual --> NPM
```

---

## Workflows

### CI & Orchestration

| File | Trigger | Purpose |
| :--- | :--- | :--- |
| [gatekeeper.yml](gatekeeper.yml) | `push` to `main` / tag `v*` | Orchestrates parallel CI and security fan-out (`lint`, `codeql`, `secrets`, `trivy`) and gates `docker-publish` strictly on `refs/tags/v*` when all four gates pass |
| [lint-and-test.yml](lint-and-test.yml) | PR to `main` / `workflow_call` | ESLint, strict `typecheck`, `build`, Vitest unit tests (Node 24.x & 26.x), `pnpm audit`, container HTTP smoke test (`ALLOWED_IO_ROOTS=/tmp`), and PG 18 `postgres_exporter` `queries.yaml` verification (`pg18-exporter-queries`) |
| [e2e.yml](e2e.yml) | `workflow_dispatch` / `workflow_call` | Full Playwright E2E suite against stock `postgres:17.9` |

### Security Scanning

| File | Trigger | Purpose |
| :--- | :--- | :--- |
| [codeql.yml](codeql.yml) | PR / weekly schedule / `workflow_dispatch` / `workflow_call` | GitHub CodeQL static analysis for `javascript-typescript` |
| [secrets-scanning.yml](secrets-scanning.yml) | `push` (all branches) / PR to `main` / `workflow_call` | Verified-secret detection with TruffleHog and Gitleaks |
| [security-update.yml](security-update.yml) | PR / weekly schedule / `workflow_dispatch` / `workflow_call` | Trivy container vulnerability scan (`CRITICAL`/`HIGH`/`MEDIUM`), SARIF upload to GitHub Security, and automated issue creation on failure |

### Release & Publishing

| File | Trigger | Purpose |
| :--- | :--- | :--- |
| [docker-publish.yml](docker-publish.yml) | `workflow_call` from `gatekeeper` (`v*` tag push) | Pre-push security scan (Docker Scout + Trivy), `linux/amd64` HTTP container smoke test (`ALLOWED_IO_ROOTS=/tmp`), multi-arch (`linux/amd64`, `linux/arm64`) Buildx build with SBOM/provenance, manifest push to `writenotenow/postgres-mcp`, and downstream trigger of `publish-npm` |
| [publish-npm.yml](publish-npm.yml) | `workflow_call` from `docker-publish` / `workflow_dispatch` | Checks whether the `package.json` version is already published on npm, runs `pnpm run build`, and publishes `@neverinfamous/postgres-mcp` with `--provenance` (SLSA Build Level 3 OIDC attestation) |

### Maintenance

| File | Trigger | Purpose |
| :--- | :--- | :--- |
| [dockerfile-patch-drift.yml](dockerfile-patch-drift.yml) | daily schedule (`0 12 * * *`) / PR / `workflow_dispatch` | Audits `pnpm-workspace.yaml` / `package.json` dependency overrides against upstream npm releases and verifies production `Dockerfile` `npm` removal |

---

## Release Pipeline

Pushes to `main` run the full validation fan-out without publishing. Tag pushes matching `v*` (e.g., `v4.0.0`) run the identical gatekeeper fan-out and unlock multi-arch Docker Hub + npm SLSA provenance publishing only after every security and test gate succeeds:

```text
push tag v*
  └── gatekeeper.yml
        ├── lint-and-test.yml      ──┐
        ├── codeql.yml               │
        ├── secrets-scanning.yml     ├── parallel fan-out (all 4 must pass)
        └── security-update.yml    ──┘
              │
              ▼
        docker-publish.yml (pre-push scan -> smoke-test -> multi-arch amd64/arm64 -> push)
              │
              ▼
        publish-npm.yml (pnpm publish --provenance via OIDC)
```

---

## Required Secrets

| Secret | Used By | Purpose |
| :--- | :--- | :--- |
| `GITHUB_TOKEN` | All workflows (automatic) | Checkout, SARIF upload, attestations, and automated security issue creation |
| `DOCKER_USERNAME` | `gatekeeper` → `docker-publish` | Docker Hub authentication (`writenotenow/postgres-mcp`) |
| `DOCKER_PASSWORD` | `gatekeeper` → `docker-publish` | Docker Hub access token |
| `NPM_TOKEN` | `gatekeeper` → `docker-publish` → `publish-npm` | npm registry publishing (`@neverinfamous/postgres-mcp`) with OIDC provenance |
