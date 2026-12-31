# Partitioning Tools

- `pg_create_partitioned_table`: `partitionBy` case-insensitive. Accepts `name` or `table` alias for target. `partitionKey` (alias `key`) is a string (e.g., `"created_at"` or `"id, created_at"`). `primaryKey` accepts array (e.g., `['id', 'event_date']`). Supports `ifNotExists: true`. ⛔ `primaryKey`/`unique` must include partition key—throws validation error otherwise
- `pg_create_partition`: Use `parent`/`table`/`parentTable` for parent. Use `name` or `partitionName` for partition. Use bounds aliases `from`/`to` (RANGE), `values` array (LIST), or `modulus`/`remainder` (HASH). Alternatively, `forValues` takes a raw SQL string. For DEFAULT partition, use `isDefault: true`. Supports `ifNotExists: true`. Supports `schema.table` format for `parent` (auto-parsed)
- `pg_attach_partition`/`pg_detach_partition`: Support `schema.table` format for `parent` (aliases: `table`, `parentTable`) and `partition` (aliases: `partitionName`, `partitionTable`) (auto-parsed).
  - `pg_attach_partition` supports the same `from`/`to`, `values`, `modulus`/`remainder` bounds aliases as create. For DEFAULT partition, use `isDefault: true` or `forValues: "DEFAULT"`.
  - ⛔ `pg_detach_partition` returns `VALIDATION_ERROR` (not `TABLE_NOT_FOUND`) if the partition table exists but is not a child of the named parent — check `pg_list_partitions` to verify membership before detaching.
- `pg_list_partitions`: Default `limit: 50` (max `10000`; `limit: 0` rejected). Returns `{success, partitions, count, truncated, totalCount?}`. Uses `bounds` field (consistent with `pg_partition_info`)
- `pg_partition_info`: Default `limit: 50` (max `10000`; `limit: 0` rejected). Returns `{success, tableInfo, partitions, totalSizeBytes, truncated, totalCount?}`. Uses `bounds` field
- Both list/info tools support `schema.table` format (auto-parsed) and accept `table`, `parent`, `parentTable`, or `name` aliases
- Response structures: `pg_create_partitioned_table` → `{success, table, partitionBy, partitionKey, primaryKey?, alreadyExists?}`. `pg_create_partition` → `{success, partition, parent, bounds, subpartitionBy?, subpartitionKey?, alreadyExists?}`. `pg_attach_partition` → `{success, parent, partition, bounds}`. `pg_detach_partition` → `{success, parent, partition}`
- `alreadyExists` is only present when `ifNotExists: true` is passed; `true` = table/partition pre-existed, `false` = newly created
- ⚠️ Sub-partitioning: `subpartitionBy`/`subpartitionKey` on `pg_create_partition` makes a partition itself partitionable. The parent's `primaryKey` must include the sub-partition key column (PostgreSQL constraint)
- 📍 Code Mode: `pg.partitioning.create()` = `createPartition`, NOT `createPartitionedTable`
