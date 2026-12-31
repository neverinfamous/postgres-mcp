/**
 * Setup Replication Prompt (`pg_setup_replication`)
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

export function createSetupReplicationPrompt(): PromptDefinition {
  return {
    name: "pg_setup_replication",
    description:
      "Complete guide for configuring PostgreSQL 18 streaming and logical replication with slots, lag monitoring, and WAL archiving.",
    arguments: [],
    handler: (
      _args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> =>
      Promise.resolve(`# PostgreSQL Streaming & Logical Replication Setup Guide

## 1. Primary Configuration (\`postgresql.conf\` & \`pg_hba.conf\`)
- Set \`wal_level = logical\` (supports both physical streaming and logical replication; \`replica\` suffices for physical-only streaming with lower WAL overhead)
- Set \`max_wal_senders = 10\`, \`max_replication_slots = 10\`, \`hot_standby = on\`
- Create a dedicated least-privilege \`REPLICATION\` role and restrict \`pg_hba.conf\` to replica CIDR ranges with \`scram-sha-256\` and \`hostssl\` (pair with \`sslmode=verify-full\` on standby \`primary_conninfo\`)

## 2. Diagnostic Tools (\`replication\` group)
1. \`pg_replication_status\` — Primary/replica role and connected standbys
2. \`pg_recovery_status\` — Check \`pg_is_in_recovery()\` and last replay timestamp
3. \`pg_replication_lag\` — Byte (\`pg_wal_lsn_diff\`) and duration lag per standby
4. \`pg_replication_slots\` — Monitor active/inactive slots and retained WAL bytes
5. \`pg_wal_status\` — Current WAL LSN, segment file, \`pg_stat_wal\`, and \`pg_stat_archiver\`
6. \`pg_wal_receiver\` — Upstream WAL receiver state on hot standbys
7. \`pg_logical_replication\` — Publications, published tables, subscriptions, and apply workers

## 3. Resource & Operational Guardrails
- Read \`postgres://replication\` for a single-call summary.
- Alert on inactive replication slots (\`retained_wal_bytes\`) before WAL fills disk.`),
  };
}
