/**
 * postgres-mcp - Lexical Privilege & Input-Type Probe Scope Target Extraction
 *
 * [INTENT]: Extracts targets from PostgreSQL built-in privilege-check functions
 * (`has_table_privilege`, `has_column_privilege`, `has_any_column_privilege`,
 * `has_sequence_privilege`, `has_schema_privilege`, `has_type_privilege`),
 * fails closed on non-relation OID metadata, omitted privilege-probe, and
 * cluster-wide diagnostic/GUC-probe functions, and scans PG 16+
 * `pg_input_{is_valid,error_info}` probes so granular `schema:{name}` /
 * `table:{schema}:{table}` OAuth tokens cannot probe unauthorized objects or
 * server settings without `::reg*` casts.
 * [INVARIANT]: Fails closed (`ok: false`) on every function in
 * `FAIL_CLOSED_PRIVILEGE_FUNCTIONS`, non-literal target arguments, expression
 * concatenation, or unparseable/numeric OID values.
 */

import type { PgToken } from "../utils/pg-sql-lexer.js";
import type { ScopedTarget } from "./scope-target-extraction.js";
import {
  extractQualifiedInputProbeTypeTarget,
  isMetadataProbeTypeLiteral,
  pushMetadataProbeTarget,
  splitTopLevelArgs,
  validateInputProbeTypeLiteral,
} from "./scope-regtype-targets.js";

export const FAIL_CLOSED_PRIVILEGE_FUNCTIONS = new Set([
  // Privilege and object-address probes
  "has_function_privilege",
  "has_database_privilege",
  "pg_get_object_address",
  // OID metadata & object-identification functions
  "format_type",
  "pg_describe_object",
  "pg_identify_object",
  "pg_identify_object_as_address",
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
  "pg_filenode_relation",
  "shobj_description",
  "pg_get_userbyid",
  "pg_database_size",
  "pg_tablespace_size",
  "pg_tablespace_location",
  "pg_tablespace_databases",
  // Additional privilege-probe functions
  "has_tablespace_privilege",
  "has_foreign_data_wrapper_privilege",
  "has_server_privilege",
  "has_language_privilege",
  "has_parameter_privilege",
  "has_largeobject_privilege",
  "pg_has_role",
  // Large Object data access (database-wide pg_largeobject)
  "lo_get",
  "lo_open",
  "loread",
  "lowrite",
  "lo_truncate",
  "lo_truncate64",
  // Cluster-wide diagnostic & GUC-probe functions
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
  "pg_config",
  "pg_show_replication_origin_status",
  "pg_stat_get_subscription",
  "pg_stat_get_subscription_stats",
  "pg_get_shmem_allocations",
  "pg_get_backend_memory_contexts",
  // OID-keyed relation & database stat probes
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
  // ACL, catalog, session & lock probes
  "pg_get_acl",
  "pg_available_extensions",
  "pg_available_extension_versions",
  "pg_get_loaded_modules",
  "pg_listening_channels",
  "pg_prepared_statement",
  "pg_cursor",
  "pg_get_multixact_members",
  "pg_blocking_pids",
  "pg_safe_snapshot_blocking_pids",
  // Visibility oracles
  "pg_table_is_visible",
  "pg_type_is_visible",
  "pg_function_is_visible",
  "pg_operator_is_visible",
  "pg_opclass_is_visible",
  "pg_opfamily_is_visible",
  "pg_collation_is_visible",
  "pg_conversion_is_visible",
  "pg_statistics_obj_is_visible",
  "pg_ts_config_is_visible",
  "pg_ts_dict_is_visible",
  "pg_ts_parser_is_visible",
  "pg_ts_template_is_visible",
  // Remaining OID-keyed relation, function & database stat probes
  "pg_stat_get_blocks_fetched",
  "pg_stat_get_blocks_hit",
  "pg_stat_get_tuples_hot_updated",
  "pg_stat_get_tuples_newpage_updated",
  "pg_stat_get_ins_since_vacuum",
  "pg_stat_get_mod_since_analyze",
  "pg_stat_get_last_vacuum_time",
  "pg_stat_get_last_autovacuum_time",
  "pg_stat_get_last_analyze_time",
  "pg_stat_get_last_autoanalyze_time",
  "pg_stat_get_vacuum_count",
  "pg_stat_get_autovacuum_count",
  "pg_stat_get_analyze_count",
  "pg_stat_get_autoanalyze_count",
  "pg_stat_get_lastscan",
  "pg_stat_get_function_calls",
  "pg_stat_get_function_total_time",
  "pg_stat_get_function_self_time",
  "pg_stat_get_db_tuples_returned",
  "pg_stat_get_db_tuples_fetched",
  "pg_stat_get_db_tuples_inserted",
  "pg_stat_get_db_tuples_updated",
  "pg_stat_get_db_tuples_deleted",
  "pg_stat_get_db_temp_files",
  "pg_stat_get_db_temp_bytes",
  "pg_stat_get_db_deadlocks",
  "pg_stat_get_db_conflicts",
]);

export const PRIVILEGE_TARGET_FUNCTIONS = new Set([
  "has_table_privilege",
  "has_column_privilege",
  "has_any_column_privilege",
  "has_sequence_privilege",
  "has_schema_privilege",
  "has_type_privilege",
  ...FAIL_CLOSED_PRIVILEGE_FUNCTIONS,
]);

export const INPUT_TYPE_PROBE_FUNCTIONS = new Set([
  "pg_input_is_valid",
  "pg_input_error_info",
]);

export interface SpecialTargetCallbacks {
  readonly consumeRegclassCast: (
    tokens: readonly PgToken[],
    startIdx: number,
  ) => number;
  readonly pushLiteralRegclassTarget: (
    raw: string,
    targets: ScopedTarget[],
  ) => boolean;
  readonly scanNested: (
    tokens: readonly PgToken[],
    targets: ScopedTarget[],
  ) => { ok: boolean; count: number };
}

function consumeExpectedOidCast(
  tokens: readonly PgToken[],
  startIdx: number,
  expectedType: "regnamespace" | "regtype",
): number {
  const first = tokens[startIdx];
  const second = tokens[startIdx + 1];
  if (
    first?.kind !== "op" ||
    first.raw !== ":" ||
    second?.kind !== "op" ||
    second.raw !== ":"
  ) {
    return startIdx;
  }
  const typeTok = tokens[startIdx + 2];
  if (
    (typeTok?.kind === "word" || typeTok?.kind === "ident") &&
    typeTok.lower === expectedType
  ) {
    return startIdx + 3;
  }
  if (
    (typeTok?.kind === "word" || typeTok?.kind === "ident") &&
    typeTok.lower === "pg_catalog" &&
    tokens[startIdx + 3]?.kind === "dot" &&
    (tokens[startIdx + 4]?.kind === "word" ||
      tokens[startIdx + 4]?.kind === "ident") &&
    tokens[startIdx + 4]?.lower === expectedType
  ) {
    return startIdx + 5;
  }
  return -1;
}

function pushSingleStringArgTarget(
  argTokens: readonly PgToken[],
  targets: ScopedTarget[],
  callbacks: SpecialTargetCallbacks,
  probeKind?: "regnamespace" | "regtype",
): boolean {
  const first = argTokens[0];
  if (first?.kind !== "string" || first.raw.trim() === "") return false;
  const after =
    probeKind !== undefined
      ? consumeExpectedOidCast(argTokens, 1, probeKind)
      : callbacks.consumeRegclassCast(argTokens, 1);
  if (after !== argTokens.length) return false;
  return probeKind !== undefined
    ? pushMetadataProbeTarget(first.raw, probeKind, targets)
    : callbacks.pushLiteralRegclassTarget(first.raw, targets);
}

function scanSiblingArgs(
  args: readonly (readonly PgToken[])[],
  skipIndex: number,
  targets: ScopedTarget[],
  callbacks: SpecialTargetCallbacks,
): { ok: boolean; counted: number } {
  let counted = 0;
  for (let idx = 0; idx < args.length; idx++) {
    if (idx === skipIndex) continue;
    const slice = args[idx];
    if (slice === undefined || slice.length === 0) continue;
    const nested = callbacks.scanNested(slice, targets);
    if (!nested.ok) return { ok: false, counted };
    counted += nested.count;
  }
  return { ok: true, counted };
}

function consumePrivilegeTargetCall(
  fnLower: string,
  args: readonly (readonly PgToken[])[],
  targets: ScopedTarget[],
  rparenIdx: number,
  callbacks: SpecialTargetCallbacks,
): { matched: boolean; ok: boolean; endIdx: number; counted: number } {
  if (FAIL_CLOSED_PRIVILEGE_FUNCTIONS.has(fnLower)) {
    return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
  }
  const targetIdx =
    fnLower === "has_column_privilege"
      ? args.length === 3
        ? 0
        : args.length === 4
          ? 1
          : -1
      : args.length === 2
        ? 0
        : args.length === 3
          ? 1
          : -1;
  const targetArg = targetIdx >= 0 ? args[targetIdx] : undefined;
  const probeKind =
    fnLower === "has_schema_privilege"
      ? "regnamespace"
      : fnLower === "has_type_privilege"
        ? "regtype"
        : undefined;
  if (
    targetArg === undefined ||
    !pushSingleStringArgTarget(targetArg, targets, callbacks, probeKind)
  ) {
    return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
  }
  const siblings = scanSiblingArgs(args, targetIdx, targets, callbacks);
  return {
    matched: true,
    ok: siblings.ok,
    endIdx: rparenIdx,
    counted: 1 + siblings.counted,
  };
}

export function tryConsumeSpecialTargetFunction(
  tokens: readonly PgToken[],
  fnIdx: number,
  fnLower: string,
  targets: ScopedTarget[],
  rparenMap: Int32Array,
  callbacks: SpecialTargetCallbacks,
): { matched: boolean; ok: boolean; endIdx: number; counted: number } {
  const isPriv = PRIVILEGE_TARGET_FUNCTIONS.has(fnLower);
  const isProbe = INPUT_TYPE_PROBE_FUNCTIONS.has(fnLower);
  if (!isPriv && !isProbe) {
    return { matched: false, ok: true, endIdx: fnIdx, counted: 0 };
  }
  const lparenIdx = fnIdx + 1;
  const rparenIdx = rparenMap[lparenIdx] ?? -1;
  if (rparenIdx === -1) {
    return { matched: true, ok: false, endIdx: lparenIdx, counted: 0 };
  }
  const args = splitTopLevelArgs(tokens, lparenIdx, rparenIdx);
  if (isPriv) {
    return consumePrivilegeTargetCall(fnLower, args, targets, rparenIdx, callbacks);
  }
  if (args.length !== 2) {
    return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
  }
  const typeArg = args[1];
  const valArg = args[0];
  if (typeArg?.length !== 1 || typeArg[0]?.kind !== "string") {
    return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
  }
  const typeLex = validateInputProbeTypeLiteral(typeArg[0].raw);
  if (!typeLex.ok) {
    return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
  }
  const probeKind = isMetadataProbeTypeLiteral(typeArg[0].raw);
  if (probeKind === "regfail") {
    return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
  }
  if (probeKind === null) {
    if (typeLex.hasMetadataOidToken) {
      return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
    }
    const qualType = extractQualifiedInputProbeTypeTarget(typeArg[0].raw, targets);
    if (!qualType.ok) {
      return { matched: true, ok: false, endIdx: rparenIdx, counted: 0 };
    }
    const siblings = scanSiblingArgs(args, 1, targets, callbacks);
    return {
      matched: true,
      ok: siblings.ok,
      endIdx: rparenIdx,
      counted: qualType.added + siblings.counted,
    };
  }
  const first = valArg?.[0];
  const after =
    valArg !== undefined
      ? probeKind === "regnamespace" || probeKind === "regtype"
        ? consumeExpectedOidCast(valArg, 1, probeKind)
        : callbacks.consumeRegclassCast(valArg, 1)
      : -1;
  const ok =
    first?.kind === "string" &&
    after === valArg?.length &&
    pushMetadataProbeTarget(first.raw, probeKind, targets);
  return { matched: true, ok, endIdx: rparenIdx, counted: ok ? 1 : 0 };
}
