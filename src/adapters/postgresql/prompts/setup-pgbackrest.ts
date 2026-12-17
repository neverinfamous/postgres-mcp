/**
 * Setup pgBackRest Prompt (`pg_setup_pgbackrest`)
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

export function createSetupPgBackRestPrompt(): PromptDefinition {
  return {
    name: "pg_setup_pgbackrest",
    description:
      "Complete guide for configuring pgBackRest physical backups, WAL archiving, verification, and guarded PITR restores with postgres-mcp.",
    arguments: [],
    handler: (
      _args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> =>
      Promise.resolve(`# pgBackRest Backup & PITR Integration Guide

## 1. pgBackRest Stanza & Archiving
- Configure \`/etc/pgbackrest/pgbackrest.conf\` with your stanza (\`[main]\`), \`pg1-path\`, \`repo1-path\` (or S3/GCS/Azure repo), and retention counts
- Set \`archive_mode = on\` and \`archive_command = 'pgbackrest --stanza=main archive-push %p'\` in \`postgresql.conf\`

## 2. Connect \`postgres-mcp\` (Opt-In, Hardened Subprocess Runner)
- CLI: \`--pgbackrest-stanza main --pgbackrest-config /etc/pgbackrest/pgbackrest.conf\` (or \`PGBACKREST_DOCKER_CONTAINER\` for Docker/WSL2)
- Live PITR restores (\`dryRun: false\`) are disabled by default and require \`--allow-pgbackrest-restore\`, \`confirm: true\`, and an \`ALLOWED_IO_ROOTS\`-validated \`targetPath\`

## 3. Available Tools (\`pgbackrest\` group)
- **Read-Only (\`read\` scope)**: \`pg_backrest_version\`, \`pg_backrest_info\`, \`pg_backrest_check\`, \`pg_backrest_verify\`, \`pg_backrest_archive_status\`
- **Lifecycle (\`admin\` scope)**: \`pg_backrest_backup\`, \`pg_backrest_expire\`, \`pg_backrest_stanza_create\`, \`pg_backrest_stanza_upgrade\`, \`pg_backrest_restore\` (defaults to \`dryRun: true\`)`),
  };
}
