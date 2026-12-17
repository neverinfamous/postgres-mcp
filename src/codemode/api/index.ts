/**
 * postgres-mcp - Code Mode API
 *
 * Main API class exposing all 28 tool groups organized for the
 * sandboxed code execution environment.
 */

import type { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";
import type { ToolDefinition } from "../../types/index.js";
import type { AuditInterceptor } from "../../audit/index.js";
import { METHOD_ALIASES, GROUP_EXAMPLES } from "./maps.js";
import { TOP_LEVEL_ALIASES } from "./aliases.js";
import { createGroupApi, toolNameToMethodName } from "./group-api.js";
import { isRecord } from "../../utils/type-guards.js";

/**
 * Main API class exposing all tool groups
 */
export class PgApi {
  readonly core: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly transactions: Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  readonly jsonb: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly text: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly performance: Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  readonly admin: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly monitoring: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly backup: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly schema: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly vector: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly postgis: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly partitioning: Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  readonly stats: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly cron: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly partman: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly kcache: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly citext: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly ltree: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly pgcrypto: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly introspection: Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  readonly migration: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly security: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly roles: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly docstore: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly replication: Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  readonly pgbouncer: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly patroni: Record<string, (...args: unknown[]) => Promise<unknown>>;
  readonly pgbackrest: Record<string, (...args: unknown[]) => Promise<unknown>>;

  private readonly toolsByGroup: Map<string, ToolDefinition[]>;

  constructor(
    adapter: PostgresAdapter,
    allowedTools?: ReadonlySet<string> | null,
  ) {
    const rawAllowed =
      allowedTools !== undefined
        ? allowedTools
        : typeof adapter.getEnabledToolNames === "function"
          ? adapter.getEnabledToolNames()
          : null;
    // [INTENT]: `--tool-filter codemode` enables only `pg_execute_code` on the MCP
    // surface as a 1-tool wrapper for all 319 underlying tools; selective filters
    // (e.g. `core,codemode`, `readonly,+codemode`, `-admin`) still restrict `pg.*`.
    const effectiveAllowed =
      rawAllowed !== null &&
      rawAllowed.size === 1 &&
      rawAllowed.has("pg_execute_code")
        ? null
        : rawAllowed;
    const allTools = adapter
      .getToolDefinitions()
      .filter(
        (t) =>
          t.group !== "codemode" &&
          (effectiveAllowed === null || effectiveAllowed.has(t.name)),
      );
    this.toolsByGroup = this.groupTools(allTools);
    const audit: AuditInterceptor | null = adapter.getAuditInterceptor();
    const mk = (
      group: string,
    ): Record<string, (...args: unknown[]) => Promise<unknown>> =>
      createGroupApi(
        adapter,
        group,
        this.toolsByGroup.get(group) ?? [],
        audit,
        effectiveAllowed,
      );

    this.core = mk("core");
    this.transactions = mk("transactions");
    this.jsonb = mk("jsonb");
    this.text = mk("text");
    this.performance = mk("performance");
    this.admin = mk("admin");
    this.monitoring = mk("monitoring");
    this.backup = mk("backup");
    this.schema = mk("schema");
    this.vector = mk("vector");
    this.postgis = mk("postgis");
    this.partitioning = mk("partitioning");
    this.stats = mk("stats");
    this.cron = mk("cron");
    this.partman = mk("partman");
    this.kcache = mk("kcache");
    this.citext = mk("citext");
    this.ltree = mk("ltree");
    this.pgcrypto = mk("pgcrypto");
    this.introspection = mk("introspection");
    this.migration = mk("migration");
    this.security = mk("security");
    this.roles = mk("roles");
    this.docstore = mk("docstore");
    this.replication = mk("replication");
    this.pgbouncer = mk("pgbouncer");
    this.patroni = mk("patroni");
    this.pgbackrest = mk("pgbackrest");

    // [COMPAT]: Preserve legacy pg.monitoring.{replicationStatus,recoveryStatus}
    // delegation wrappers when the moved replication tools are enabled.
    if (this.replication["status"] !== undefined) {
      this.monitoring["replicationStatus"] = this.replication["status"];
    }
    if (this.replication["recoveryStatus"] !== undefined) {
      this.monitoring["recoveryStatus"] = this.replication["recoveryStatus"];
    }
  }

  /**
   * Group tools by their tool group
   */
  private groupTools(tools: ToolDefinition[]): Map<string, ToolDefinition[]> {
    const grouped = new Map<string, ToolDefinition[]>();

    for (const tool of tools) {
      const group = tool.group;
      const existing = grouped.get(group);
      if (existing) {
        existing.push(tool);
      } else {
        grouped.set(group, [tool]);
      }
    }

    return grouped;
  }

  /**
   * Get list of available groups and their method counts
   */
  getAvailableGroups(): Record<string, number> {
    const groups: Record<string, number> = {};
    for (const [group, tools] of this.toolsByGroup) {
      groups[group] = tools.length;
    }
    return groups;
  }

  /**
   * Get list of methods available in a group
   */
  getGroupMethods(groupName: string): string[] {
    const groupApi: unknown = Reflect.get(this, groupName);
    if (typeof groupApi === "object" && groupApi !== null) {
      return Object.keys(groupApi);
    }
    return [];
  }

  /**
   * Get help information listing all groups and their methods.
   * Call pg.help() in code mode to discover available APIs.
   *
   * @returns Object with group names as keys and arrays of method names as values
   */
  help(): Record<string, string[]> {
    const result: Record<string, string[]> = {};
    for (const [group, tools] of this.toolsByGroup) {
      // Skip codemode group itself
      if (group === "codemode") continue;
      result[group] = tools.map((t) => toolNameToMethodName(t.name, group));
    }
    return result;
  }

  /**
   * Create a serializable API binding for the sandbox
   * This creates references that can be called from isolated-vm
   */
  createSandboxBindings(): Record<string, unknown> {
    const bindings: Record<string, unknown> = {};

    const groupNames = [
      "core",
      "transactions",
      "jsonb",
      "text",
      "performance",
      "admin",
      "monitoring",
      "backup",
      "schema",
      "vector",
      "postgis",
      "partitioning",
      "stats",
      "cron",
      "partman",
      "kcache",
      "citext",
      "ltree",
      "pgcrypto",
      "introspection",
      "migration",
      "security",
      "roles",
      "docstore",
      "replication",
      "pgbouncer",
      "patroni",
      "pgbackrest",
    ] as const;

    for (const groupName of groupNames) {
      const groupApi = this[groupName];
      // Capture all method names including aliases
      const allMethodNames = Object.keys(groupApi);

      // Separate canonical methods from aliases for structured help output
      const aliases = METHOD_ALIASES[groupName] ?? {};
      const aliasNames = new Set(Object.keys(aliases));
      const canonicalMethodNames = allMethodNames.filter(
        (name) => !aliasNames.has(name),
      );

      // Filter aliases to only show useful shorthand aliases in help output
      // Exclude redundant prefix aliases (e.g., partmanShowConfig, cronListJobs) that
      // just add the group name prefix - these are fallback catches, not intended API
      const usefulAliases = allMethodNames.filter((name) => {
        if (!aliasNames.has(name)) return false;
        // Exclude aliases that start with the group name (redundant prefixes)
        const lowerGroupName = groupName.toLowerCase();
        const lowerAlias = name.toLowerCase();
        return !lowerAlias.startsWith(lowerGroupName);
      });

      // Add all methods plus a 'help' property that lists them
      bindings[groupName] = {
        ...groupApi,
        // Help returns all methods - canonical first, then method aliases, plus examples
        // Note: methodAliases are alternate names within THIS group (e.g., pg.partman.analyzeHealth → pg.partman.analyzePartitionHealth)
        // They are NOT top-level pg.* aliases. Redundant prefix aliases (e.g., partmanShowConfig) are excluded.
        help: () => ({
          methods: canonicalMethodNames,
          methodAliases: usefulAliases,
          examples: GROUP_EXAMPLES[groupName],
        }),
      };
    }

    // Add top-level help as directly callable pg.help()
    bindings["help"] = () => this.help();

    // Add all top-level aliases from the data-driven constant
    for (const { group, bindingName, methodName } of TOP_LEVEL_ALIASES) {
      const groupApi = bindings[group];
      if (isRecord(groupApi) && groupApi[methodName] !== undefined) {
        bindings[bindingName] = groupApi[methodName];
      }
    }

    return bindings;
  }
}

/**
 * Create a PgApi instance for an adapter
 */
export function createPgApi(
  adapter: PostgresAdapter,
  allowedTools?: ReadonlySet<string> | null,
): PgApi {
  return new PgApi(adapter, allowedTools);
}
