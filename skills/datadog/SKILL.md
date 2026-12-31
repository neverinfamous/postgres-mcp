---
name: datadog
metadata:
  version: "3.4.2"
  tags: "agent-skill"
compatibility: "pup CLI (v1.6.x / v3.4.0+), Node.js 22+ for npx @datadog/pup, Docker/WSL2"
description: |
  Datadog monitoring, dashboards, APM, logs, RUM, SLOs, Audit Trail, downtimes, WSL2 agent hardening, and `pup` CLI workflows (`v1.6.x` / `v3.4.0+`). Use when working with Datadog resources, `DD_API_KEY`, `pup`, Datadog app URLs, or Datadog container integrations. Do NOT trigger for generic observability/tracing without Datadog explicitly mentioned (use opentelemetry instead).
references:
  - dd-pup/SKILL.md
  - dd-monitors/SKILL.md
  - dd-logs/SKILL.md
  - dd-audit/SKILL.md
  - dd-docs/SKILL.md
  - dd-apm/SKILL.md
---

# Datadog Skills (`pup v1.6.x` / `v3.4.0+`)

Unified guide for interacting with Datadog via the `pup` CLI and hardening Datadog Agent deployments on WSL2 Docker hosts. Core sub-skills: [`dd-pup`](dd-pup/SKILL.md), [`dd-monitors`](dd-monitors/SKILL.md), [`dd-logs`](dd-logs/SKILL.md), [`dd-audit`](dd-audit/SKILL.md), [`dd-docs`](dd-docs/SKILL.md), and [`dd-apm`](dd-apm/SKILL.md) (plus vendored `agent-observability`, `dd-apps`, `dd-browser-sdk`, `dd-security`, and `dd-software-delivery` directories).

## Security Gates (CRITICAL)

> [!CAUTION]
> **HITL GATE**: Stop and ask the user for explicit confirmation before:
> - Creating or modifying downtimes (`pup downtime create`)
> - Muting/deleting monitors or modifying production dashboards/alerting state
> - Trusting unlisted hostnames via `--trust-site` or `trusted_sites` (verify the exact hostname first so API credentials never leak to a lookalike host)
>
> - **Secrets**: Never log, echo, or commit `DD_API_KEY` or `DD_APP_KEY`; configure secrets via env vars or CI secret stores outside the agent session.
> - **Agent Auto-Approval Hazard (`pup v1.6.2+ & v2.x/v3.x`)**: When `pup` detects an agent environment (active in `v1.6.2+`), it defaults to JSON output and auto-approves confirmation prompts unless `--no-agent` or `--read-only` is passed. Always pass `--read-only` for read-only investigations and obtain HITL approval before running mutating commands.

Required auth env vars (when not using `pup auth login` OAuth2): `DD_API_KEY`, `DD_APP_KEY`, and `DD_SITE` (`datadoghq.com`, `datadoghq.eu`, `us3.datadoghq.com`, `us5.datadoghq.com`, `ap1.datadoghq.com`, `ap2.datadoghq.com`, `uk1.datadoghq.com`, `ddog-gov.com`).

## 1. Using the `pup` CLI (`v1.6.x` & `v3.4.0+`)

Check `pup --version` and `pup <command> --help` before assuming subcommand syntax — command flags differ between **`pup v1.6.x`** and upstream **`v3.4.0+`**.

### URL Routing & Execution Policy

- **Datadog App URLs**: Prefer `pup` over browser automation for Datadog app links (notebooks, dashboards, monitors, logs, metrics, traces, SLOs, incidents, audit logs) across all Datadog sites unless visual UI inspection is explicitly requested.
- **Discovery Order**: Check conversation context first -> run discovery (`list`/`search`) when IDs/tags are missing -> ask the user if ambiguous -> run the target command without speculative placeholders.

### Quick Reference & Key Flags

| Task | Command |
|---|---|
| Search error logs (`flex` if past hot retention) | `pup logs search --query "status:error" --from 1h` |
| List / diff monitors | `pup monitors list` / `pup monitors diff <id> monitor.json` |
| Schedule downtime | `pup downtime create --file downtime.json` |
| Live dashboard URL (`v2.x+`) | `pup dashboards url <id> --from now-1h --to now --live true` |
| Slow traces (`@duration` in ns: `500ms = 500000000`) | `pup traces search --query "service:<svc> @duration:>500000000" --from 1h` |
| Query metrics / list hosts (`1.6.2`) | `pup metrics query --query "avg:system.cpu.user{*}"` / `pup infrastructure hosts list` |
| Audit logs & auth status | `pup audit-logs search --query "@action:deleted" --from 24h` / `pup auth status` |

- **Core Flags (`1.6.2+`)**: `-o json`, `--jq "<expr>"`, `--org <name>`, `--read-only` (blocks create/update/delete), `--no-agent`, `--trust-site`, and `-y` / `--yes` (`v3.2.0+` adds `--enable-pii-redaction` / `PUP_ENABLE_PII_REDACTION` / `DD_ENABLE_PII_REDACTION=true` / `enable_pii_redaction: true` in `config.yaml` to redact PII/secrets via `flare-redact` before `--jq` and output formatting).
- **Invalid Flag Clarification**: `--agent-bypass` and `--silent` are **not** valid `pup` flags (they belong to wrapper interceptors); do not pass them to `pup`.
- **Auth Lifecycle**: `pup auth login [--site <site>] [--org <name>]`, `pup auth status`, `pup auth refresh`, `pup auth test` (tokens last ~1h; `401` triggers refresh, `403` means missing scope such as `--extra-scopes`).

### Version Notes (`pup 1.6.x` vs `v2.0.0`–`v3.4.0`)

- **Cost Cloud Configs Syntax (`1.6.2+` & `2.x`/`3.x`)**: Always use `pup costs datadog <aws|azure|gcp>-config ...` (`cost` works as an alias of `costs`, while `pup cost aws-config` omitting `datadog` is invalid even in `1.6.2`).
- **`v2.x+`-Only Commands (Unavailable in `v1.6.x`)**: `pup docs api`, `pup dashboards diff`, `pup logs patterns`, `pup logs saved-views`, `pup agent schema`, `pup setup` (`v2.1.0+`), and generated security findings triage (`v2.4.4+`) require `pup v2.x+` (`pup monitors diff`, `pup logs-restriction list`, `--read-only`, `--no-agent`, `--trust-site`, and `--yes` already work in `1.6.2`).
- **`v2.7`–`v3.0.1` Breaking & Feature Changes**: `v2.7.x` adds shared `--output markdown`, `--read-only` blocking `clone`, local discovery without auth, and `usage monthly-resources`. **`v3.0.0`** introduces a **breaking `pup notebooks` rewrite** (`update` is metadata-only, `edit` append moved to `append`, content commands use Markdown `--file` / `--output markdown`, and legacy cell JSON / `--markdown` flags are rejected) plus the v2 AWS integration API.
- **`v3.0.2`–`v3.2.3` Additions**: Opt-in `--enable-pii-redaction` (`v3.2.0`); `pup notebooks open <id>` (no auth) and `editor <id>` (`$EDITOR` sync with `--section`/`--strict`, native CLI, respects `--read-only`, `v3.2.2`); `pup inference benchmarks` (`compare`/`datasets`, renamed from `gpu benchmarks`, `v3.1.0`); stable RUM session timeseries (`v3.0.4`); Profiling API support (`v3.2.2`).
- **`v3.0.2`–`v3.2.3` Probes, IDP & Scopes**: Live Debugger line probes (`--probe-location` ending with integer line number, `v3.2.1`); IDP multi-hop includes & `kind_counts`/aggregate formulas (`v3.2.2`–`v3.2.3`); `has_more_results` truncation parity (`v3.2.2`); action connection/app-key-registration commands (`v3.0.3`); dynamic zsh completions (`v3.1.0`); updated default OAuth scopes (RUM delete/archive/recovery/playlist, `monitors_draft_write`, execution policy; dropped `debugger_capture_variables`).
- **`v3.2.4`–`v3.4.0` Additions**: `pup widgets search` across dashboards/notebooks (`v3.2.8`); `pup notebooks` folder commands (`v3.2.4`); Error Tracking generated issue commands (`v3.2.7`–`v3.2.8`); stable AI Guard evaluate, Bits Security Analyst org context, and security findings automation rules (`v3.3.0`); live cached widget schemas, expanded `query_table`, and group-nested widget support in `widgets` commands (`v3.4.0`, PRs `#1459`/`#1460`).
- **`v3.2.4`–`v3.3.0` Runtime & Scope Updates**: RUM aggregated waterfall/long tasks, retention filter suggestions, and `x-pagination` (`v3.2.7`–`v3.2.8`); `logs` Flex fallback in `metadata.warnings` and relative times with calendar dates (`v3.3.0`); removed deprecated Change Management API (`v3.2.5`); added default OAuth scopes (`events_write_pipelines`, `ai_guard_evaluate`, `security_pipelines`, `bits_security_analyst_config_write`, `mcp_write`).
- **Distribution**: Ships via npm (`npx @datadog/pup`, requires **Node.js 22+**) alongside WASI Preview 2 (`pup_wasi.wasm`) and Browser WASM (`PupClient`) artifacts.

## 2. Dashboard Management

### Backup & Immutable Snapshot Pattern
Strip API-only response fields cleanly before writing portable backups (`id`, `author_handle`, `author_name`, `created_at`, `modified_at`, `url`, `experience_type`), and strip org-specific widget `widgets[].id` (and nested group `definition.widgets[].id`) fields when backing up full `pup dashboards get` JSON. Note that omitting `id` makes backups environment-agnostic, so updates must resolve the target `id` via `pup dashboards list -o json` (and preserve `layout_type`, `reflow_type`, and recursive widget `layout` coordinates):

```powershell
$jq = '{title, description, widgets: (.widgets | map(del(.id) | if .definition.widgets then .definition.widgets |= map(del(.id)) else . end)), template_variables, layout_type, notify_list, reflow_type} + (if .pause_auto_refresh != null then {pause_auto_refresh} else {} end)'
$json = pup dashboards get <id> --read-only -o json --jq $jq
[System.IO.File]::WriteAllText("$PWD\dashboard.json", $json, [System.Text.UTF8Encoding]::new($false))
```

- **Metric Tag-Filter Boolean Syntax**: Inside `{...}` metric tag scopes, **never** mix comma-separated clauses with Boolean `OR` or parentheses (e.g., `{$scope,(tool:a OR tool:b)}` fails when `$scope` is non-`*`); use explicit `AND` (`{$scope AND (tool:a OR tool:b)}`).
- **Live-vs-Local Parity (Zero ID Leaks)**: Resolve target dashboard IDs in-memory via `pup --read-only dashboards list -o json`, fetch with `--read-only --jq $jq`, and compare key-sorted widgets and `template_variables` against local JSON without printing personal IDs or URLs.

### Upload Pattern & `$scope` Safety
```powershell
pup dashboards diff <id> dashboard.json      # Preview diff (v2.x+)
pup dashboards update <id> --file dashboard.json -y
```

> [!CAUTION]
> **`$scope` Variable Safety**: When constructing dashboard JSON programmatically (e.g., `node -e`), `$scope` inside queries such as `avg:metric{$scope}` can be stripped by shell or wrapper variable expansion. Build it as `String.fromCharCode(36) + 'scope'` or write JSON to a file first.

### Ecosystem Batch Scripts (`backup-dashboards.mjs` & `upload-dashboards.mjs`)
1. Confirm auth (`pup auth status`).
2. Run `node <infra_dir>/scripts/backup-dashboards.mjs`, inspect deltas via `git status` / `git diff`, and commit explicit paths via `git commit`.
3. Upload via `node <infra_dir>/scripts/upload-dashboards.mjs`, verify `-> Successfully uploaded.`, and spot-check live widgets.

## 3. Integration Configuration Anti-Patterns

- **No Duplicate Autodiscovery**: Never combine static `conf.d/<check>.d/conf.yaml` files with Docker Autodiscovery labels (`com.datadoghq.ad.check_names`) for the same integration; it doubles check execution and skews alerts. Reserve static `conf.yaml` strictly for host-level system checks (`cpu`, `memory`, `disk`) or endpoints without an AD container check.
- **OpenMetrics v2 & Cardinality Caps**: Always use OpenMetrics v2 (`openmetrics_endpoint`, never legacy v1 `prometheus_url`, which emits `_total` instead of `.count`), set `timeout: 10` so hung endpoints cannot stall the agent check cycle, and set `max_returned_metrics: 10000` (the default `2000` cap silently truncates MCP servers with ~1,700+ pre-registered tool series).
- **Satellite Agent Isolation (`DD_CONTAINER_INCLUDE` / `DD_CONTAINER_EXCLUDE`)**: Co-located agents running `DD_LOGS_CONFIG_CONTAINER_COLLECT_ALL=true` over `/var/run/docker.sock` double-ship logs and container metrics unless bidirectionally isolated. Never use unanchored regexes (e.g., `name:datadog-unified` also matches `svc-datadog-unified`). On satellite stacks, set `DD_CONTAINER_INCLUDE=name:^<prefix>-.*` + `DD_CONTAINER_EXCLUDE=name:.*`; on the primary agent, anchor exclusions with `DD_CONTAINER_EXCLUDE=name:^<prefix>-.*`.
- **Shared-Agent `reported_hostname` Alignment**: Database checks (`postgres`, `pgbouncer`, `mysql`) default `reported_hostname` to the target IP (`%%host%%`) when omitted, creating orphan agentless hosts in Datadog Host Map. When multiple stacks share one Datadog Agent, set `reported_hostname` on DB and OpenMetrics AD labels to match the agent's `DD_HOSTNAME` (and validate dashboard IDs against `/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/` in backup/upload scripts).
- **ProxySQL `check_status` Widget Grouping**: When ProxySQL Autodiscovery connects via `%%host%%` (container IP), `check_status` dashboard widgets must use `"group": "*"` rather than hardcoded `proxysql_server:localhost` or `host:docker-desktop`.

## 4. WSL2 Container Agent Hardening

| Setting | Minimum / Value | Rationale |
|---|---|---|
| `stop_grace_period` | `30s` | Allows agent and proxies (`mysql-router`, `proxysql`) to flush buffers before SIGKILL |
| `mem_limit` | `1536m` | Full-stack agent (APM + Process + eBPF + Logs + 5+ checks) approaches 1 GB under spikes |
| `pid: host` | Required | Accurate WSL2 host/container process collection |
| `cgroupns_mode: host` | Daemon config only | Docker Compose v5+ rejects `cgroupns_mode` in Compose YAML; set `"default-cgroupns-mode": "host"` in `/etc/docker/daemon.json` |

- **Deprecated/Invalid Env Vars**: Do not set `DD_EXTRA_PERFORMANCE_METRICS` (Datadog Agent 7.x logs it as an unknown environment variable).
- **Distroless & Slim Container Healthchecks**: `grafana/loki:3.6+` is distroless (`healthcheck: { disable: true }` + external check); slim `grafana/alloy` lacks `wget`/`curl` (`grep -q ':PORT_HEX' /proc/net/tcp /proc/net/tcp6 || exit 1` — Go services often bind IPv6 dual-stack).
- **WSL2/Windows Inotify Log Tailing Bug**: Linux `inotify` does not fire when native Windows processes write over a 9P bind mount, stalling the Datadog Agent tailer. Restart the agent container (`docker restart datadog-unified`) to force a rescan, or run the writer natively in WSL2.
- **ProxySQL & MySQL Router Expected Logs**: ProxySQL intentionally logs test-suite SQL errors (`1064`, `1539`) to `stdout` (`source:proxysql status:(error OR warn)`). MySQL Router `classic::loop() processor failed: Bad message (generic:74)` errors are normal TCP liveness-probe disconnects.

## 5. Custom Queries for InnoDB Cluster

Use Docker Autodiscovery labels (`com.datadoghq.ad.instances`) for Group Replication metrics rather than static `conf.yaml`:

```yaml
com.datadoghq.ad.instances: |
  [
    {
      "custom_queries": [
        {
          "metric_prefix": "mysql.group_replication",
          "query": "SELECT COUNT_TRANSACTIONS_IN_QUEUE, COUNT_TRANSACTIONS_REMOTE_IN_APPLIER_QUEUE FROM performance_schema.replication_group_member_stats WHERE MEMBER_ID = @@server_uuid",
          "columns": [
            {"name": "transactions_in_queue", "type": "gauge"},
            {"name": "transactions_remote_in_applier_queue", "type": "gauge"}
          ],
          "tags": ["custom_query:group_replication_lag"]
        }
      ]
    }
  ]
```

## 6. Related Skills

- **`opentelemetry`**: OTLP HTTP/gRPC export (`:4318`), `gen_ai.*` semantic conventions, cumulative monotonic sum invariants, and Prometheus `/metrics` formatting.
- **`mysql-router`** & **`proxysql`**: Router REST API (`:8443` `http_check` / `:6446-6447` `tcp_check`) and ProxySQL Admin (`:6032`) integration labels and expected log patterns.
- **`docker`** & **`wsl`**: Compose v5 schema rules (`daemon.json` `"default-cgroupns-mode": "host"`), container healthchecks, and WSL2 `9p` bind-mount log-tailing behavior.

## 7. Closed-Loop Self-Improvement

When observability audits or live `pup` workflows uncover new CLI syntax quirks, dashboard query pitfalls, or integration anti-patterns, capture them back into this `SKILL.md` (keeping all additions 100% path-neutral and stack-generic) and graduate mechanically enforceable rules into static parity checks.
