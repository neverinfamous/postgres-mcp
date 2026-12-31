/**
 * postgres-mcp - PostgreSQL `pg_catalog` Metadata & Diagnostic Scope Invariant Tests
 *
 * [INVARIANT]: Verifies that every guarded function set is lowercase, disjoint,
 * covers curated PG 15–18 metadata/privilege/diagnostic functions, and that every
 * `FAIL_CLOSED_PRIVILEGE_FUNCTIONS` entry fails closed under granular OAuth scopes.
 */

import { describe, expect, it } from "vitest";
import {
  FAIL_CLOSED_PRIVILEGE_FUNCTIONS,
  INPUT_TYPE_PROBE_FUNCTIONS,
  PRIVILEGE_TARGET_FUNCTIONS,
} from "../scope-privilege-targets.js";
import {
  REGCLASS_TARGET_FUNCTIONS,
  SEQUENCE_TARGET_FUNCTIONS,
} from "../scope-regclass-targets.js";
import { REGTYPE_TARGET_FUNCTIONS } from "../scope-regtype-targets.js";
import { authorizeToolCall } from "../scope-enforcement.js";
import { InsufficientScopeError } from "../errors.js";
import type { AuthContext } from "../types.js";
import type { ToolDefinition } from "../../types/index.js";

const LOWER_SQL_IDENT_RE = /^[a-z_][a-z0-9_]*$/;

const CURATED_PG_CATALOG_METADATA_FUNCTIONS: readonly string[] = [
  // Privilege & role probes
  "has_table_privilege",
  "has_column_privilege",
  "has_any_column_privilege",
  "has_sequence_privilege",
  "has_schema_privilege",
  "has_type_privilege",
  "has_function_privilege",
  "has_database_privilege",
  "has_tablespace_privilege",
  "has_foreign_data_wrapper_privilege",
  "has_server_privilege",
  "has_language_privilege",
  "has_parameter_privilege",
  "has_largeobject_privilege",
  "pg_has_role",
  // OID / object-identification / DDL introspection
  "format_type",
  "pg_describe_object",
  "pg_identify_object",
  "pg_identify_object_as_address",
  "pg_get_object_address",
  "pg_get_functiondef",
  "pg_get_function_arguments",
  "pg_get_function_identity_arguments",
  "pg_get_function_result",
  "pg_get_function_arg_default",
  "pg_get_constraintdef",
  "pg_get_triggerdef",
  "pg_get_ruledef",
  "pg_get_statisticsobjdef",
  "pg_get_statisticsobjdef_columns",
  "pg_get_statisticsobjdef_expressions",
  "pg_get_publication_tables",
  "pg_get_partition_constraintdef",
  "pg_get_viewdef",
  "pg_get_indexdef",
  "pg_get_partkeydef",
  "pg_get_serial_sequence",
  "pg_get_userbyid",
  "pg_filenode_relation",
  "obj_description",
  "col_description",
  "shobj_description",
  // Relation / tablespace / database size & metadata
  "pg_table_size",
  "pg_relation_size",
  "pg_total_relation_size",
  "pg_indexes_size",
  "pg_relation_filepath",
  "pg_relation_filenode",
  "pg_relation_is_publishable",
  "pg_relation_is_updatable",
  "pg_column_is_updatable",
  "pg_partition_tree",
  "pg_partition_ancestors",
  "pg_partition_root",
  "pg_database_size",
  "pg_tablespace_size",
  "pg_tablespace_location",
  "pg_tablespace_databases",
  // Sequence & reg* / PG 16+ input probes
  "nextval",
  "currval",
  "setval",
  "pg_sequence_last_value",
  "pg_sequence_parameters",
  "to_regclass",
  "to_regtype",
  "to_regnamespace",
  "pg_input_is_valid",
  "pg_input_error_info",
  // Cluster-wide diagnostics & GUC probes
  "pg_stat_get_activity",
  "pg_stat_get_backend_idset",
  "pg_stat_get_backend_activity",
  "pg_stat_get_backend_activity_start",
  "pg_stat_get_backend_client_addr",
  "pg_stat_get_backend_client_port",
  "pg_stat_get_backend_dbid",
  "pg_stat_get_backend_pid",
  "pg_stat_get_backend_start",
  "pg_stat_get_backend_state_change",
  "pg_stat_get_backend_subxact",
  "pg_stat_get_backend_userid",
  "pg_stat_get_backend_wait_event",
  "pg_stat_get_backend_wait_event_type",
  "pg_stat_get_backend_xact_start",
  "pg_stat_get_progress_info",
  "pg_prepared_xact",
  "pg_lock_status",
  "pg_show_all_settings",
  "pg_show_all_file_settings",
  "pg_hba_file_rules",
  "pg_ident_file_mappings",
  "pg_get_replication_slots",
  "pg_stat_get_replication_slot",
  "pg_stat_get_wal_senders",
  "pg_stat_get_wal_receiver",
  "current_setting",
  // Large Object data access (database-wide pg_largeobject)
  "lo_get",
  "lo_open",
  "loread",
  "lowrite",
  "lo_truncate",
  "lo_truncate64",
  // Additional cluster-wide diagnostics & OID-keyed stat probes
  "pg_config",
  "pg_show_replication_origin_status",
  "pg_stat_get_subscription",
  "pg_stat_get_subscription_stats",
  "pg_get_shmem_allocations",
  "pg_get_backend_memory_contexts",
  "pg_stat_get_live_tuples",
  "pg_stat_get_dead_tuples",
  "pg_stat_get_numscans",
  "pg_stat_get_tuples_returned",
  "pg_stat_get_tuples_fetched",
  "pg_stat_get_tuples_inserted",
  "pg_stat_get_tuples_updated",
  "pg_stat_get_tuples_deleted",
  "pg_stat_get_db_numbackends",
  "pg_stat_get_db_xact_commit",
  "pg_stat_get_db_xact_rollback",
  "pg_stat_get_db_blocks_fetched",
  "pg_stat_get_db_blocks_hit",
];

function authWithScopes(scopes: string[]): AuthContext {
  return {
    authenticated: true,
    claims: {
      sub: "invariant-test-user",
      scopes,
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
    },
    scopes,
  };
}

const READ_TOOL: ToolDefinition = {
  name: "pg_read_query",
  description: "Read query",
  group: "core",
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  handler: async () => ({ success: true }),
};

describe("pg_catalog scope coverage invariant", () => {
  const allSets: readonly [string, ReadonlySet<string>][] = [
    ["FAIL_CLOSED_PRIVILEGE_FUNCTIONS", FAIL_CLOSED_PRIVILEGE_FUNCTIONS],
    ["PRIVILEGE_TARGET_FUNCTIONS", PRIVILEGE_TARGET_FUNCTIONS],
    ["REGCLASS_TARGET_FUNCTIONS", REGCLASS_TARGET_FUNCTIONS],
    ["REGTYPE_TARGET_FUNCTIONS", REGTYPE_TARGET_FUNCTIONS],
    ["SEQUENCE_TARGET_FUNCTIONS", SEQUENCE_TARGET_FUNCTIONS],
    ["INPUT_TYPE_PROBE_FUNCTIONS", INPUT_TYPE_PROBE_FUNCTIONS],
  ];

  it("keeps every guarded function name strictly lowercase ASCII", () => {
    for (const [label, set] of allSets) {
      for (const fn of set) {
        expect(LOWER_SQL_IDENT_RE.test(fn), `${label}: ${fn}`).toBe(true);
      }
    }
  });

  it("keeps FAIL_CLOSED_PRIVILEGE_FUNCTIONS subset of PRIVILEGE_TARGET_FUNCTIONS and disjoint from peer sets", () => {
    for (const fn of FAIL_CLOSED_PRIVILEGE_FUNCTIONS) {
      expect(PRIVILEGE_TARGET_FUNCTIONS.has(fn), `missing from PRIVILEGE_TARGET_FUNCTIONS: ${fn}`).toBe(true);
      expect(REGCLASS_TARGET_FUNCTIONS.has(fn), `overlap with REGCLASS_TARGET_FUNCTIONS: ${fn}`).toBe(false);
      expect(REGTYPE_TARGET_FUNCTIONS.has(fn), `overlap with REGTYPE_TARGET_FUNCTIONS: ${fn}`).toBe(false);
      expect(SEQUENCE_TARGET_FUNCTIONS.has(fn), `overlap with SEQUENCE_TARGET_FUNCTIONS: ${fn}`).toBe(false);
      expect(INPUT_TYPE_PROBE_FUNCTIONS.has(fn), `overlap with INPUT_TYPE_PROBE_FUNCTIONS: ${fn}`).toBe(false);
    }
  });

  it("covers all curated PG 15-18 metadata, privilege, and diagnostic functions", () => {
    const union = new Set<string>([
      ...FAIL_CLOSED_PRIVILEGE_FUNCTIONS,
      ...PRIVILEGE_TARGET_FUNCTIONS,
      ...REGCLASS_TARGET_FUNCTIONS,
      ...REGTYPE_TARGET_FUNCTIONS,
      ...SEQUENCE_TARGET_FUNCTIONS,
      ...INPUT_TYPE_PROBE_FUNCTIONS,
    ]);
    const missing = CURATED_PG_CATALOG_METADATA_FUNCTIONS.filter((fn) => !union.has(fn));
    expect(missing).toEqual([]);
  });

  it("fails closed under granular table scopes for every FAIL_CLOSED_PRIVILEGE_FUNCTIONS entry", () => {
    const tableScoped = authWithScopes(["read", "table:public:allowed"]);
    for (const fn of FAIL_CLOSED_PRIVILEGE_FUNCTIONS) {
      const sql = `SELECT ${fn}(1) FROM public.allowed LIMIT 1`;
      expect(() => authorizeToolCall(tableScoped, READ_TOOL, { sql }), fn).toThrow(
        InsufficientScopeError,
      );
    }
  });
});
