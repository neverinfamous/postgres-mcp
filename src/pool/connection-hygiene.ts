/**
 * postgres-mcp — Connection Hygiene & Privilege Posture Helpers
 *
 * Dirty-client scrubbing and elevated-privilege role warnings.
 */

import type { PoolClient } from "pg";
import { logger } from "../utils/logger.js";
import { isRecord } from "../utils/type-guards.js";

/**
 * Scrub a dirty pooled client by issuing `ROLLBACK` and optionally `DISCARD ALL`.
 * Returns `true` when the client must be destroyed rather than returned to the pool.
 */
export async function scrubDirtyClient(
  client: PoolClient,
  discardSessionState: boolean,
  initializedConnections: WeakSet<PoolClient>,
): Promise<boolean> {
  try {
    // [INVARIANT]: ROLLBACK must precede DISCARD ALL because PostgreSQL rejects DISCARD ALL inside active/aborted transaction blocks.
    await client.query("ROLLBACK");
    if (discardSessionState) {
      await client.query("DISCARD ALL");
      initializedConnections.delete(client);
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Emit a warning when the connected PostgreSQL role holds elevated host-level privileges.
 */
export async function warnIfOverPrivilegedRole(
  client: PoolClient,
): Promise<void> {
  try {
    const privRes = await client.query(
      `SELECT
         r.rolsuper AS is_superuser,
         pg_has_role(current_user, 'pg_execute_server_program', 'MEMBER') AS can_exec_program,
         pg_has_role(current_user, 'pg_read_server_files', 'MEMBER') AS can_read_files
       FROM pg_roles r
       WHERE r.rolname = current_user`,
    );
    const row: unknown = privRes.rows[0];
    if (!isRecord(row)) return;
    const flags: string[] = [];
    if (row["is_superuser"] === true) flags.push("SUPERUSER");
    if (row["can_exec_program"] === true) {
      flags.push("pg_execute_server_program");
    }
    if (row["can_read_files"] === true) flags.push("pg_read_server_files");
    if (flags.length > 0) {
      logger.warning(
        `Connected PostgreSQL role holds elevated server-host privileges (${flags.join(", ")}). Use a least-privilege non-superuser role in production.`,
        { module: "POOL" },
      );
    }
  } catch {
    // Non-fatal on restricted catalogs or mocked clients
  }
}
