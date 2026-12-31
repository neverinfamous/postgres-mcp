# Patroni HA Tools (Opt-In)

Code Mode: `pg.patroni.*` — `status()`, `cluster()`, `health()`, `config()`, `history()`, `switchover()`, `failover()`, `reinitialize()`, `pause()`, `resume()`.

Requires opt-in configuration (`--patroni-url <url>` / `PATRONI_URL` or `--patroni-urls` / `PATRONI_URLS`). All calls use DNS-pinned SSRF protection (cloud metadata IPs unconditionally blocked; `3xx` redirects rejected; optional `memberIndex` selects from operator-configured URLs only).

- **Read-Only (`read` scope)**:
  - `status({ memberIndex? })` (`pg_patroni_status`): `GET /patroni` node role, state, timeline, and LSN.
  - `cluster({ memberIndex? })` (`pg_patroni_cluster`): `GET /cluster` full member topology and leader.
  - `health({ check?, memberIndex? })` (`pg_patroni_health`): Probes `/health`, `/primary`, `/replica`, `/readiness`, or `/liveness` (interprets HTTP `200`/`503` as structured health).
  - `config({ memberIndex? })` (`pg_patroni_config`): `GET /config` with authentication/password sections redacted.
  - `history({ memberIndex? })` (`pg_patroni_history`): `GET /history` timeline switchover/failover history.
- **HA Control (`admin` scope, blocked in `readonly`)**:
  - `switchover({ leader, candidate?, scheduledAt?, memberIndex? })` (`pg_patroni_switchover`): Planned leader switchover (`POST /switchover`, 30s minimum HTTP timeout; if a client timeout still occurs, inspect `cluster()`/`history()` before retrying since Patroni may complete the switchover asynchronously).
  - `failover({ candidate, confirm: true, memberIndex? })` (`pg_patroni_failover`): Emergency failover (`POST /failover`, requires `confirm: true`).
  - `reinitialize({ force?, confirm: true, memberIndex? })` (`pg_patroni_reinitialize`): Destructive replica re-clone (`POST /reinitialize`, requires `confirm: true`).
  - `pause({ memberIndex? })` / `resume({ memberIndex? })` (`pg_patroni_pause` / `pg_patroni_resume`): Toggle maintenance mode (`PATCH /config { pause }`).
