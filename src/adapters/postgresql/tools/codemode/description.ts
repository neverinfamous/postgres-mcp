/**
 * postgres-mcp - Code Mode Tool Description (`pg_execute_code`)
 *
 * Extracted from tools/codemode/index.ts to keep files under the 470-line ceiling.
 */

export const EXECUTE_CODE_DESCRIPTION = `Execute TypeScript/JavaScript code in a sandboxed environment with access to all PostgreSQL tools via the pg.* API.

Available API groups:
- pg.core: readQuery, writeQuery, listTables, describeTable, createTable, createIndex, upsert, batchInsert (24 methods)
- pg.transactions: begin, commit, rollback, savepoint, execute, status (8 methods)
- pg.jsonb: extract, set, insert, delete, contains, pathQuery, merge, diff (20 methods)
- pg.text: search, fuzzyMatch, headline, rank, trigramSimilarity (13 methods)
- pg.performance: explain, explainAnalyze, tableStats, indexStats, locks, bloatCheck (24 methods)
- pg.admin: vacuum, analyze, reindex, serverConfig, auditSearch, appendInsight (13 methods)
- pg.monitoring: databaseSize, tableSizes, connectionStats, showSettings, uptime, systemHealth (9 methods)
- pg.replication: status, recoveryStatus, lag, slots, walStatus, walReceiver, logicalReplication (7 methods)
- pg.backup: dumpTable, dumpSchema, copyExport, copyImport, createBackupPlan, auditListBackups (12 methods)
- pg.schema: createSchema, createView, createSequence, listFunctions, listTriggers (12 methods)
- pg.vector: search, createIndex, hybridSearch, embed (16 methods)
- pg.postgis: distance, buffer, pointInPolygon, intersection (15 methods)
- pg.partitioning: createPartition, listPartitions, attachPartition (6 methods)
- pg.stats: descriptive, percentiles, correlation, regression, outliers (19 methods)
- pg.cron: schedule, unschedule, listJobs, jobRunDetails (8 methods)
- pg.partman: createParent, runMaintenance, showPartitions (10 methods)
- pg.kcache: queryStats, topCpu, topIo, reset (7 methods)
- pg.citext: convertColumn, listColumns, analyzeCandidates (6 methods)
- pg.ltree: query, subpath, lca, match (8 methods)
- pg.pgcrypto: hash, encrypt, decrypt, genRandomUuid (9 methods)
- pg.introspection: dependencyGraph, topologicalSort, schemaSnapshot (6 methods)
- pg.migration: init, record, apply, rollback, history, status (6 methods)
- pg.security: audit, sslStatus, maskData, firewallStatus (9 methods)
- pg.roles: list, create, drop, grant, rlsEnable (12 methods)
- pg.docstore: listCollections, find, add, modify, remove (9 methods)
- pg.pgbouncer: pools, stats, clients, servers, databases, lists, config, reload, pause, resume, reconnect (11 methods)
- pg.patroni: status, cluster, health, config, history, switchover, failover, reinitialize, pause, resume (10 methods)
- pg.pgbackrest: version, info, check, verify, archiveStatus, backup, expire, stanzaCreate, stanzaUpgrade, restore (10 methods)

Example:
\`\`\`javascript
const tables = await pg.core.listTables();
const results = [];
for (const t of tables.tables) {
    const count = await pg.core.readQuery({sql: \`SELECT COUNT(*) as n FROM \${t.name}\`});
    results.push({ table: t.name, rows: count.rows[0].n });
}
return results;
\`\`\``;
