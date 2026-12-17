/**
 * postgres-mcp - Schema Re-exports: Replication & Ecosystem (`E1`)
 */

export {
  ReplicationSlotsSchemaBase,
  ReplicationSlotsSchema,
  ReplicationLagSchemaBase,
  ReplicationLagSchema,
  LogicalReplicationSchemaBase,
  LogicalReplicationSchema,
  ReplicationLagOutputSchema,
  ReplicationSlotsOutputSchema,
  WalStatusOutputSchema,
  WalReceiverOutputSchema,
  LogicalReplicationOutputSchema,
} from "./replication.js";

export {
  PgBouncerEmptySchemaBase,
  PgBouncerStatsSchemaBase,
  PgBouncerStatsSchema,
  PgBouncerClientsSchemaBase,
  PgBouncerClientsSchema,
  PgBouncerServersSchemaBase,
  PgBouncerServersSchema,
  PgBouncerConfigSchemaBase,
  PgBouncerConfigSchema,
  PgBouncerDatabaseTargetSchemaBase,
  PgBouncerDatabaseTargetSchema,
  PgBouncerRowsOutputSchema,
  PgBouncerListsOutputSchema,
  PgBouncerCommandOutputSchema,
} from "./pgbouncer.js";

export {
  PatroniNodeSelectSchemaBase,
  PatroniNodeSelectSchema,
  PatroniHealthSchemaBase,
  PatroniHealthSchema,
  PatroniSwitchoverSchemaBase,
  PatroniSwitchoverSchema,
  PatroniFailoverSchemaBase,
  PatroniFailoverSchema,
  PatroniReinitializeSchemaBase,
  PatroniReinitializeSchema,
  PatroniStatusOutputSchema,
  PatroniClusterOutputSchema,
  PatroniHealthOutputSchema,
  PatroniConfigOutputSchema,
  PatroniHistoryOutputSchema,
  PatroniActionOutputSchema,
} from "./patroni.js";

export {
  STANZA_NAME_RE,
  BACKUP_SET_RE,
  PgBackRestEmptySchemaBase,
  PgBackRestStanzaSchemaBase,
  PgBackRestStanzaSchema,
  PgBackRestInfoSchemaBase,
  PgBackRestInfoSchema,
  PgBackRestVerifySchemaBase,
  PgBackRestVerifySchema,
  PgBackRestBackupSchemaBase,
  PgBackRestBackupSchema,
  PgBackRestExpireSchemaBase,
  PgBackRestExpireSchema,
  PgBackRestRestoreSchemaBase,
  PgBackRestRestoreSchema,
  PgBackRestVersionOutputSchema,
  PgBackRestInfoOutputSchema,
  PgBackRestCommandOutputSchema,
  PgBackRestArchiveStatusOutputSchema,
} from "./pgbackrest.js";
