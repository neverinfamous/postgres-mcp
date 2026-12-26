/**
 * Setup PgBouncer Prompt (`pg_setup_pgbouncer`)
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

export function createSetupPgBouncerPrompt(): PromptDefinition {
  return {
    name: "pg_setup_pgbouncer",
    description:
      "Complete guide for configuring PgBouncer connection pooling and connecting postgres-mcp to the virtual pgbouncer admin console.",
    arguments: [],
    handler: (
      _args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> =>
      Promise.resolve(`# PgBouncer Integration Setup Guide

## 1. PgBouncer Configuration (\`pgbouncer.ini\`)
- Prefer \`pool_mode = transaction\` for high-concurrency stateless workloads (\`session\` when using advisory locks or prepared statements without protocol pooling)
- Configure \`admin_users\` / \`stats_users\` with dedicated least-privilege accounts and \`auth_type = scram-sha-256\`
- Enable TLS (\`client_tls_sslmode = require\`, \`server_tls_sslmode = require\`) in production

## 2. Connect \`postgres-mcp\` (Opt-In)
- CLI: \`--pgbouncer postgresql://pgbouncer_admin:<pass>@127.0.0.1:6432/pgbouncer?sslmode=require\` (or \`PGBOUNCER_URL\` / \`PGBOUNCER_HOST\` + \`--pgbouncer-ssl\` / \`PGBOUNCER_SSL=true\`)
- Enable tools with \`--tool-filter ecosystem\` or \`--tool-filter +pgbouncer\`

## 3. Available Tools (\`pgbouncer\` group)
- **Read-Only (\`read\` scope)**: \`pg_bouncer_pools\`, \`pg_bouncer_stats\`, \`pg_bouncer_clients\`, \`pg_bouncer_servers\`, \`pg_bouncer_databases\`, \`pg_bouncer_lists\`, \`pg_bouncer_config\` (secrets redacted)
- **Admin (\`admin\` scope)**: \`pg_bouncer_reload\`, \`pg_bouncer_pause\`, \`pg_bouncer_resume\`, \`pg_bouncer_reconnect\`

## 4. Observability
- Attach Datadog Docker Autodiscovery v2 \`pgbouncer\` labels on the PgBouncer container to collect \`pgbouncer.pools.*\` and \`pgbouncer.stats.*\` metrics.`),
  };
}
