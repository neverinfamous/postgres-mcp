/**
 * Setup Patroni Prompt (`pg_setup_patroni`)
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

export function createSetupPatroniPrompt(): PromptDefinition {
  return {
    name: "pg_setup_patroni",
    description:
      "Complete guide for configuring Patroni PostgreSQL HA clusters and connecting postgres-mcp to the Patroni REST API securely.",
    arguments: [],
    handler: (
      _args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> =>
      Promise.resolve(`# Patroni HA Cluster Integration Guide

## 1. Secure Patroni REST API
- Bind Patroni REST API (\`:8008\`) with HTTPS + mTLS or Basic/Bearer authentication
- Never expose unauthenticated Patroni REST endpoints on public networks

## 2. Connect \`postgres-mcp\` (Opt-In, DNS-Pinned SSRF Protected)
- CLI: \`--patroni-url https://patroni-node1:8008\` (or \`--patroni-urls\` / \`PATRONI_URLS\` CSV for multi-node)
- Auth: \`PATRONI_AUTH_TOKEN\` or \`PATRONI_USERNAME\`/\`PATRONI_PASSWORD\`, plus optional mTLS (\`PATRONI_TLS_CA_FILE\`, \`PATRONI_TLS_CERT_FILE\`, \`PATRONI_TLS_KEY_FILE\`)
- Internal clusters: opt into RFC1918/ULA IPs with \`--patroni-allow-private-ips\` (cloud metadata \`169.254.0.0/16\` is unconditionally blocked)

## 3. Available Tools (\`patroni\` group)
- **Read-Only (\`read\` scope)**: \`pg_patroni_status\`, \`pg_patroni_cluster\`, \`pg_patroni_health\`, \`pg_patroni_config\` (redacted), \`pg_patroni_history\`
- **HA Control (\`admin\` scope)**: \`pg_patroni_switchover\`, \`pg_patroni_failover\` (\`confirm: true\`), \`pg_patroni_reinitialize\` (\`confirm: true\`), \`pg_patroni_pause\`, \`pg_patroni_resume\`

## 4. Observability
- Scrape Patroni's native \`GET /metrics\` via Datadog OpenMetrics v2 (\`namespace: "patroni"\`) alongside \`http_check\` on \`/health\`.`),
  };
}
