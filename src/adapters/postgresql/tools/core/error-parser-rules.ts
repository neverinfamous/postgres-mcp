/**
 * PostgreSQL Core Tools - Error Parser Rules
 *
 * Each helper checks a cohesive family of PG error codes / message patterns
 * and throws a structured Error with `cause` preserved when matched
 * (`Collection '...'` matches re-throw the original error unchanged).
 */

import type { ErrorContext } from "../../../../types/error-types.js";

export function checkExtensionMissingErrors(
  error: Error,
  msg: string,
  context: ErrorContext,
): void {
  if (
    context.tool?.startsWith("pg_cron_") &&
    /(?:relation ["']?cron\.job(?:_run_details)?["']?|schema ["']?cron["']?)/i.test(
      msg,
    )
  ) {
    throw new Error(
      `Extension "pg_cron" is not available. Ensure it is installed and enabled.`,
      { cause: error },
    );
  }
  if (
    context.tool?.startsWith("pg_kcache_") &&
    /(?:relation|function) ["']?pg_stat_kcache(?:_.*)?(?:\(\))?["']? does not exist/i.test(
      msg,
    )
  ) {
    throw new Error(
      `Extension "pg_stat_kcache" is not available. Ensure it is installed and enabled.`,
      { cause: error },
    );
  }
  if (
    context.tool?.startsWith("pg_ltree_") &&
    /(?:type|operator|function|relation|class) ["']?(?:ltree|lquery|ltxtquery|lca|nlevel|subpath|gist_ltree_ops)["']?(?:\([^)]*\))? does not exist/i.test(
      msg,
    )
  ) {
    throw new Error(
      `Extension "ltree" is not available. Ensure it is installed and enabled.`,
      { cause: error },
    );
  }
  if (
    context.tool?.startsWith("pg_fuzzy_match") &&
    /(?:function|type|operator) ["']?(?:levenshtein|soundex|metaphone|damerau-levenshtein|levenshtein_less_equal)["']?(?:\([^)]*\))? does not exist/i.test(
      msg,
    )
  ) {
    throw new Error(
      `Extension "fuzzystrmatch" is not available. Ensure it is installed and enabled.`,
      { cause: error },
    );
  }
}

export function checkRelationNotFoundError(
  error: Error,
  pgCode: string | undefined,
  msg: string,
  context: ErrorContext,
): void {
  const is42P01 =
    pgCode === "42P01" ||
    (/(?:relation|view|sequence|materialized view) ["'].*["'] does not exist/i.test(
      msg,
    ) &&
      !/of relation/i.test(msg));
  if (!is42P01) return;

  const match =
    /(?:relation|view|sequence|materialized view) "([^"]+)"/i.exec(msg);
  if (context.tool === "pg_reindex" && context.target === "index") {
    const indexName = match?.[1] ?? context.index ?? "unknown";
    throw new Error(
      `Index '${indexName}' not found. Use pg_get_indexes to see available indexes.`,
      { cause: error },
    );
  }

  const objectName = match?.[1] ?? context.table ?? "unknown";
  const schemaName = context.schema ?? "public";
  if (
    (context.objectType === "sequence" &&
      context.tool !== "pg_create_sequence") ||
    /^sequence\s+"/i.test(msg)
  ) {
    throw new Error(
      `Sequence "${objectName}" does not exist in schema "${schemaName}". Use pg_list_sequences to see available sequences.`,
      { cause: error },
    );
  }
  if (context.objectType === "view" || /^(?:materialized\s+)?view\s+"/i.test(msg)) {
    throw new Error(
      `View "${objectName}" does not exist in schema "${schemaName}". Use pg_list_views to see available views.`,
      { cause: error },
    );
  }
  throw new Error(
    `Table "${objectName}" does not exist in schema "${schemaName}". Use pg_list_tables to see available tables.`,
    { cause: error },
  );
}

export function checkDuplicateAndSyntaxErrors(
  error: Error,
  pgCode: string | undefined,
  msg: string,
  context: ErrorContext,
): void {
  if (pgCode === "42P06" || /schema ".*" already exists/i.test(msg)) {
    const match = /schema "([^"]+)"/i.exec(msg);
    const objectName = match?.[1] ?? context.schema ?? "unknown";
    throw new Error(
      `Schema '${objectName}' already exists. Use ifNotExists: true to skip if it exists.`,
      { cause: error },
    );
  }

  if (pgCode === "42P07" || /already exists/i.test(msg)) {
    if (/^Collection ['"][^'"]+['"] already exists/i.test(msg)) {
      throw error;
    }
    const match = /relation "([^"]+)"/i.exec(msg);
    const objectName =
      match?.[1] ?? context.index ?? context.table ?? "unknown";
    if (
      context.tool === "pg_create_index" ||
      context.tool === "pg_vector_create_index" ||
      context.tool === "pg_doc_create_index" ||
      /index/i.test(msg) ||
      context.index ||
      /^idx_/i.test(objectName)
    ) {
      throw new Error(
        `Index '${objectName}' already exists. Use ifNotExists: true to skip if it exists.`,
        { cause: error },
      );
    }
    if (context.objectType === "sequence") {
      throw new Error(
        `Sequence '${objectName}' already exists. Use ifNotExists: true to skip if it exists.`,
        { cause: error },
      );
    }
    if (context.objectType === "view") {
      throw new Error(
        `View '${objectName}' already exists. Use orReplace: true to replace it.`,
        { cause: error },
      );
    }
    throw new Error(
      `Table '${objectName}' already exists. Use ifNotExists: true to skip if it exists.`,
      { cause: error },
    );
  }

  if (pgCode === "42601" || /syntax error/i.test(msg)) {
    throw new Error(`SQL syntax error: ${msg}. Verify your SQL is valid.`, {
      cause: error,
    });
  }
  if (
    pgCode === "42703" ||
    /column "[^"]*" (?:of relation .+)?does not exist/i.test(msg)
  ) {
    throw new Error(
      `Column not found: ${msg}. Use pg_describe_table to see available columns.`,
      { cause: error },
    );
  }
}

export function checkConstraintAndTransactionErrors(
  error: Error,
  pgCode: string | undefined,
  msg: string,
  context: ErrorContext,
): void {
  if (
    /cannot change name of view column/i.test(msg) ||
    /cannot drop columns from view/i.test(msg) ||
    /cannot change data type of view column/i.test(msg)
  ) {
    throw new Error(
      `Cannot replace view: the new query must generate the same columns (names and types) as the existing view. Use pg_drop_view to remove it first, or ensure the column signature matches.`,
      { cause: error },
    );
  }
  if (
    /unique constraint on partitioned table must include all partitioning columns/i.test(
      msg,
    )
  ) {
    throw new Error(
      `Primary key on partitioned table must include all partitioning columns. The sub-partition key column must be part of the parent table's primary key. Recreate the parent with a composite primary key that includes both the partition key and sub-partition key.`,
      { cause: error },
    );
  }
  if (pgCode === "23503" || /violates foreign key constraint/i.test(msg)) {
    throw new Error(
      `Foreign key constraint violated: ${msg}. Verify the referenced row exists in the parent table.`,
      { cause: error },
    );
  }
  if (
    pgCode === "23505" ||
    /unique constraint/i.test(msg) ||
    /duplicate key/i.test(msg)
  ) {
    throw new Error(
      `Unique constraint violated: ${msg}. Use pg_upsert for insert-or-update behavior.`,
      { cause: error },
    );
  }
  if (pgCode === "3B001" || /savepoint ".*" does not exist/i.test(msg)) {
    const match = /savepoint "([^"]+)"/i.exec(msg);
    const spName = match?.[1] ?? "unknown";
    throw new Error(
      `Savepoint '${spName}' does not exist in this transaction. Use pg_transaction_savepoint to create it first.`,
      { cause: error },
    );
  }
  if (
    pgCode === "2200H" ||
    /reached (maximum|minimum) value of sequence/i.test(msg)
  ) {
    const match = /sequence "([^"]+)"/i.exec(msg);
    const seqName = match?.[1] ?? context.target ?? "unknown";
    throw new Error(
      `Sequence '${seqName}' has reached its limit. Alter the sequence to change limits or enable cycle.`,
      { cause: error },
    );
  }
  if (pgCode === "25P02" || /current transaction is aborted/i.test(msg)) {
    throw new Error(
      "Transaction is in an aborted state — only ROLLBACK or ROLLBACK TO SAVEPOINT commands are allowed. " +
        "A previous statement in this transaction failed, putting it into an error state. " +
        "Use pg_transaction_rollback to end it, or pg_transaction_rollback_to to recover to a savepoint.",
      { cause: error },
    );
  }
}

export function checkConfigAndCronErrors(
  error: Error,
  pgCode: string | undefined,
  msg: string,
  context: ErrorContext,
): void {
  if (/unrecognized configuration parameter/i.test(msg)) {
    const paramMatch = /parameter "([^"]+)"/i.exec(msg);
    const paramName = paramMatch?.[1] ?? "unknown";
    throw new Error(
      `Unrecognized configuration parameter '${paramName}'. Use pg_show_settings to see available parameters.`,
      { cause: error },
    );
  }
  if (/could not find valid entry for job/i.test(msg)) {
    const jobMatch = /for job\s+'?"?([^'"]+)'?"?/i.exec(msg);
    const jobIdentifier = jobMatch?.[1] ?? context.target ?? "unknown";
    throw new Error(
      `Job '${jobIdentifier}' not found. Use pg_cron_list_jobs to see available jobs.`,
      { cause: error },
    );
  }
  if (/invalid schedule:/i.test(msg)) {
    throw new Error(
      `Invalid cron schedule. Use standard cron syntax (e.g., "0 2 * * *") or interval syntax ("1-59 seconds").`,
      { cause: error },
    );
  }
  if (pgCode === "3D000" || /database ".*" does not exist/i.test(msg)) {
    const match = /database "([^"]+)"/i.exec(msg);
    const dbName = match?.[1] ?? "unknown";
    throw new Error(
      `Database '${dbName}' does not exist. Verify the database name or omit the parameter to use the current database.`,
      { cause: error },
    );
  }
}

function checkUndefinedObjectToolSpecific(
  error: Error,
  msg: string,
  context: ErrorContext,
): void {
  if (context.tool === "pg_cluster" && (/index/i.test(msg) || context.index)) {
    if (/there is no previously clustered index/i.test(msg)) {
      throw new Error(
        `An index is required for clustering. Provide an 'index' name, or cluster a table that was previously clustered.`,
        { cause: error },
      );
    }
    const match = /index "([^"]+)"/i.exec(msg);
    const indexName = match?.[1] ?? context.index ?? "unknown";
    throw new Error(
      `Index '${indexName}' not found. Use pg_get_indexes to see available indexes.`,
      { cause: error },
    );
  }
  if (
    context.tool === "pg_drop_index" ||
    /\bindex\s+["']/i.test(msg) ||
    context.index
  ) {
    const match = /index "([^"]+)"/i.exec(msg);
    const indexName = match?.[1] ?? context.index ?? "unknown";
    throw new Error(
      `Index '${indexName}' not found. Use ifExists: true to avoid this error, or pg_get_indexes to see available indexes.`,
      { cause: error },
    );
  }
  if (context.tool === "pg_drop_table") {
    const objectName = context.table ?? "unknown";
    throw new Error(
      `Table '${context.schema ?? "public"}.${objectName}' not found. Use ifExists: true to avoid this error, or pg_list_tables to verify.`,
      { cause: error },
    );
  }
  if (context.tool?.startsWith("pg_cron_")) {
    if (context.tool === "pg_cron_alter_job") {
      throw new Error(
        `Job ${context.target ?? "unknown"} not found. Use pg_cron_list_jobs to see available jobs.`,
        { cause: error },
      );
    }
    if (
      context.tool === "pg_cron_schedule_in_database" &&
      /database\s+"/i.test(msg)
    ) {
      const dbMatch = /database "([^"]+)"/i.exec(msg);
      const dbName = dbMatch?.[1] ?? context.target ?? "unknown";
      throw new Error(
        `Database '${dbName}' not found or not accessible for cron scheduling. Verify the database name exists.`,
        { cause: error },
      );
    }
    throw new Error(
      `Cron operation failed: ${msg}. Use pg_cron_list_jobs to verify job state.`,
      { cause: error },
    );
  }
}

export function checkUndefinedObjectErrors(
  error: Error,
  pgCode: string | undefined,
  msg: string,
  context: ErrorContext,
): void {
  if (pgCode !== "42704" && !/does not exist/i.test(msg)) return;

  if (/schema ["'].*["'] does not exist/i.test(msg)) {
    const schemaMatch = /schema ["']([^"']+)["']/i.exec(msg);
    const schemaName = schemaMatch?.[1] ?? context.schema ?? "unknown";
    throw new Error(
      `Schema '${schemaName}' does not exist. Create it with pg_create_schema or use pg_list_schemas to see available schemas.`,
      { cause: error },
    );
  }

  if (/^Collection ['"][^'"]+['"] does not exist/i.test(msg)) {
    throw error;
  }

  checkUndefinedObjectToolSpecific(error, msg, context);

  if (
    /function to_tsvector\([^)]*tsvector[^)]*\) does not exist/i.test(msg) ||
    /function tsvector[a-z_]*\([^)]*tsvector[^)]*\) does not exist/i.test(msg)
  ) {
    throw new Error(
      `Column appears to be a tsvector type, which cannot be used directly with text search tools. ` +
        `Use a text column instead, or query the tsvector column directly with raw SQL (pg_read_query).`,
      { cause: error },
    );
  }
  if (/function to_tsvector\([^)]*\) does not exist/i.test(msg)) {
    throw new Error(
      `Full-text search requires a text-based column. Ensure the targeted column is a valid text type.`,
      { cause: error },
    );
  }
  if (/operator does not exist:/i.test(msg)) {
    throw new Error(
      `Type mismatch or missing operator: ${msg}. You may need to add explicit type casts, or verify the column type.`,
      { cause: error },
    );
  }

  const match =
    /(?:table|relation|object|collection) ["']([^"']+)["']/i.exec(msg) ??
    /["']([^"']+)["'] does not exist/i.exec(msg);
  const objectName = match?.[1] ?? context.table ?? "unknown";
  throw new Error(
    `Object '${objectName}' not found. Use ifExists: true to avoid this error.`,
    { cause: error },
  );
}

export function checkPrivilegeAndMiscErrors(
  error: Error,
  pgCode: string | undefined,
  msg: string,
  context: ErrorContext,
): void {
  if (pgCode === "42501" || /permission denied/i.test(msg)) {
    throw new Error(
      `Permission denied: ${msg}. The current user lacks the necessary privileges to perform this operation or access this object.`,
      { cause: error },
    );
  }
  if (pgCode === "3F000") {
    const match = /schema "([^"]+)"/i.exec(msg);
    const schemaName = match?.[1] ?? context.schema ?? "unknown";
    throw new Error(
      `Schema '${schemaName}' does not exist. Use pg_list_objects with type 'table' to see available schemas.`,
      { cause: error },
    );
  }
  if (/is not a partition of relation/i.test(msg)) {
    const childMatch = /^"([^"]+)"/i.exec(msg);
    const parentMatch = /of relation "([^"]+)"/i.exec(msg);
    const childName = childMatch?.[1] ?? context.table ?? "unknown";
    const parentName = parentMatch?.[1] ?? "unknown";
    throw new Error(
      `Table '${childName}' is not a partition of '${parentName}'. Use pg_list_partitions to see the current partitions of this table.`,
      { cause: error },
    );
  }
  if (
    /conflicting values for partition/i.test(msg) ||
    /would overlap partition/i.test(msg)
  ) {
    throw new Error(
      `Partition bounds overlap with an existing partition. Use pg_list_partitions to see current partition bounds.`,
      { cause: error },
    );
  }
  if (/is already a partition/i.test(msg)) {
    const match = /"([^"]+)" is already a partition/i.exec(msg);
    const tableName = match?.[1] ?? context.table ?? "unknown";
    throw new Error(
      `Table '${tableName}' is already a partition. Use pg_list_partitions to see current partitions, or pg_detach_partition to detach it first.`,
      { cause: error },
    );
  }
  if (/parse error - invalid geometry/i.test(msg)) {
    throw new Error(
      `Invalid geometry input. Use WKT format (e.g., 'POINT(-74 40)', 'POLYGON((...))') or GeoJSON format (e.g., '{"type":"Point","coordinates":[-74,40]}').`,
      { cause: error },
    );
  }
  if (pgCode === "22P02" || /invalid input syntax/i.test(msg)) {
    throw new Error(
      `Type mismatch: ${msg}. The provided value is not valid for the target column type.`,
      { cause: error },
    );
  }
}
