/**
 * postgres-mcp - Code Mode Tool: pg_execute_code
 *
 * MCP tool that executes LLM-generated code in a sandboxed environment
 * with access to all PostgreSQL tools via the pg.* API.
 */

import { z } from "zod";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { RequestContext, ToolDefinition } from "../../../../types/index.js";
import {
  createSandboxPool,
  type ISandboxPool,
} from "../../../../codemode/index.js";
import { CodeModeSecurityManager } from "../../../../codemode/security.js";
import { createPgApi } from "../../../../codemode/api/index.js";
import { toolNameToMethodName } from "../../../../codemode/api/group-api.js";
import { METHOD_ALIASES } from "../../../../codemode/api/maps.js";
import { TOP_LEVEL_ALIASES } from "../../../../codemode/api/aliases.js";
import { runInReadonlyContext } from "../../../../codemode/readonly-context.js";
import { runInCodeModeProgressContext } from "../../../../codemode/progress-context.js";
import { getAuthContext } from "../../../../auth/auth-context.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import { estimatePayloadTokens } from "../../../../utils/tokens.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { ErrorResponseFields } from "../../schemas/error-response-fields.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";

/**
 * Preprocess `pg_execute_code` parameters to resolve `readOnly` and `read_only`
 * aliases with fail-safe OR semantics (`true` wins; non-boolean values preserved
 * so strict `z.boolean()` rejects them with `VALIDATION_ERROR`).
 */
function preprocessPgExecuteCodeParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const out: Record<string, unknown> = { ...input };

  let hasTrue = false;
  let hasExplicitFalse = false;
  let invalidVal: unknown;
  let hasInvalid = false;

  for (const key of ["readonly", "readOnly", "read_only"] as const) {
    if (key in input) {
      const val = input[key];
      if (val === undefined || val === null) {
        continue;
      }
      if (typeof val !== "boolean") {
        invalidVal = val;
        hasInvalid = true;
        break;
      }
      if (val) {
        hasTrue = true;
      } else {
        hasExplicitFalse = true;
      }
    }
  }

  delete out["readOnly"];
  delete out["read_only"];

  if (hasInvalid) {
    out["readonly"] = invalidVal;
  } else if (hasTrue) {
    out["readonly"] = true;
  } else if (hasExplicitFalse) {
    out["readonly"] = false;
  } else if (out["readonly"] === null) {
    delete out["readonly"];
  }

  return out;
}

// Schema for pg_execute_code input
export const ExecuteCodeSchemaBase = z
  .object({
    code: z
      .string()
      .optional()
      .describe(
        "TypeScript/JavaScript code to execute. Use pg.{group}.{method}() for database operations.",
      ),
    timeout: z
      .number()
      .int()
      .min(1)
      .max(30000)
      .optional()
      .describe("Execution timeout in milliseconds (1-30000, default 30000)"),
    readonly: z
      .boolean()
      .optional()
      .describe(
        "If true, restricts to read-only operations (also accepts readOnly / read_only aliases)",
      ),
    readOnly: z
      .boolean()
      .optional()
      .describe("Compatibility alias for readonly"),
    read_only: z
      .boolean()
      .optional()
      .describe("Compatibility alias for readonly"),
  })
  .strict();

const ExecuteCodeParseSchema = z
  .object({
    code: z
      .string()
      .optional()
      .describe(
        "TypeScript/JavaScript code to execute. Use pg.{group}.{method}() for database operations.",
      ),
    timeout: z
      .number()
      .int()
      .min(1)
      .max(30000)
      .optional()
      .describe("Execution timeout in milliseconds (1-30000, default 30000)"),
    readonly: z
      .boolean()
      .optional()
      .describe("If true, restricts to read-only operations"),
  })
  .strict();

export const ExecuteCodeSchema = z
  .preprocess(preprocessPgExecuteCodeParams, ExecuteCodeParseSchema)
  .transform((data) => ({
    code: data.code ?? "",
    timeout: data.timeout,
    readonly: data.readonly,
  }))
  .refine((data) => data.code !== "", {
    error: "code is required",
  });

// Schema for pg_execute_code output
export const ExecuteCodeOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the code executed successfully"),
    result: z
      .unknown()
      .optional()
      .describe("Return value from the executed code"),
    error: z.string().optional().describe("Error message if execution failed"),
    metrics: z
      .object({
        wallTimeMs: z
          .number()
          .describe("Wall clock execution time in milliseconds"),
        cpuTimeMs: z.number().describe("CPU time used in milliseconds"),
        memoryUsedMb: z.number().describe("Memory used in megabytes"),
        tokenEstimate: z
          .number()
          .optional()
          .describe("Estimated token count of the result (~4 bytes per token)"),
      })
      .optional()
      .describe("Execution performance metrics"),
    hint: z
      .string()
      .optional()
      .describe("Helpful tip or additional information"),
  })
  .extend(ErrorResponseFields.shape);

let sandboxPool: ISandboxPool | null = null;
let securityManager: CodeModeSecurityManager | null = null;

function resolveRateLimitClientId(): string {
  const authCtx = getAuthContext();
  const sub = authCtx?.claims?.sub;
  if (typeof sub === "string" && sub.length > 0) {
    return `sub:${sub}`;
  }
  const clientId = authCtx?.claims?.client_id;
  if (typeof clientId === "string" && clientId.length > 0) {
    return `client:${clientId}`;
  }
  return "local";
}

function ensureInitialized(): {
  pool: ISandboxPool;
  security: CodeModeSecurityManager;
} {
  if (sandboxPool === null) {
    sandboxPool = createSandboxPool("isolate");
    sandboxPool.initialize?.();
  }
  securityManager ??= new CodeModeSecurityManager();
  return { pool: sandboxPool, security: securityManager };
}

/**
 * Fail-closed check: tools are treated as write-capable unless explicitly
 * annotated with `readOnlyHint: true`.
 */
export function isPostgresWriteTool(tool: ToolDefinition): boolean {
  return tool.annotations?.readOnlyHint !== true;
}

async function handleExecuteCode(
  adapter: PostgresAdapter,
  params: unknown,
  context?: RequestContext,
): Promise<Record<string, unknown>> {
  const { code, readonly, timeout } = ExecuteCodeSchema.parse(params);
  const { pool, security } = ensureInitialized();

  const clientId = resolveRateLimitClientId();
  if (!security.checkRateLimit(clientId)) {
    return {
      success: false,
      error: "Rate limit exceeded. Please wait before executing more code.",
      metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
    };
  }

  const validation = security.validateCode(code);
  if (!validation.valid) {
    return {
      success: false,
      error: `Code validation failed: ${validation.errors.join("; ")}`,
      metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
    };
  }

  const pgApi = createPgApi(adapter);
  const bindings = pgApi.createSandboxBindings();

  const isReadonlyExec =
    readonly === true ||
    (typeof adapter.isCodeModeForcedReadonly === "function" &&
      adapter.isCodeModeForcedReadonly());
  if (isReadonlyExec) {
    enforceReadonly(bindings, adapter);
  }

  const totalMethods = Object.values(bindings).reduce(
    (sum: number, group) =>
      isRecord(group) ? sum + Object.keys(group).length : sum,
    0,
  );
  if (totalMethods === 0) {
    return {
      success: false,
      error:
        "pg.* API not available: no tool bindings were created. Ensure adapter.getToolDefinitions() returns valid tools.",
      metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
    };
  }

  const transactionsBefore = new Set(adapter.getActiveTransactionIds());
  const runSandbox = (): ReturnType<ISandboxPool["execute"]> =>
    isReadonlyExec
      ? runInReadonlyContext(true, () => pool.execute(code, bindings, timeout))
      : pool.execute(code, bindings, timeout);
  const result = await runInCodeModeProgressContext(context, runSandbox);

  if (!result.success) {
    const orphanedTransactions = adapter
      .getActiveTransactionIds()
      .filter((txId) => !transactionsBefore.has(txId));
    await runSequential(orphanedTransactions, (txId) =>
      adapter.cleanupTransaction(txId),
    );
  }

  if (result.success && result.result !== undefined) {
    result.result = security.sanitizeResult(result.result);
  }

  const tokenEstimate = estimatePayloadTokens(result.result ?? null);
  security.auditLog(
    security.createExecutionRecord(code, result, isReadonlyExec, clientId),
  );
  const { stack: _stack, ...publicResult } = result;
  return {
    ...publicResult,
    metrics: { ...result.metrics, tokenEstimate },
    hint: "Tip: Use pg.help() to list all groups, or pg.core.help() for group-specific methods.",
  };
}

const EXECUTE_CODE_DESCRIPTION = `Execute TypeScript/JavaScript code in a sandboxed environment with access to all PostgreSQL tools via the pg.* API.

Available API groups:
- pg.core: readQuery, writeQuery, listTables, describeTable, createTable, createIndex, etc. (18 methods)
- pg.transactions: begin, commit, rollback, savepoint, execute (7 methods)
- pg.jsonb: extract, set, insert, delete, contains, pathQuery (19 methods)
- pg.text: search, fuzzy, headline, rank (11 methods)
- pg.performance: explain, tableStats, indexStats (16 methods)
- pg.admin: vacuum, analyze, reindex (10 methods)
- pg.monitoring: databaseSize, tableSizes, connectionStats (11 methods)
- pg.backup: dumpTable, dumpSchema, copyExport, copyImport, createBackupPlan, restoreCommand, physical, restoreValidate, scheduleOptimize (9 methods)
- pg.schema: createSchema, createView, createSequence (13 methods)
- pg.vector: search, createIndex, embed (14 methods)
- pg.postgis: distance, buffer, pointInPolygon (15 methods)
- pg.partitioning: createPartition, listPartitions (6 methods)
- pg.stats: descriptive, percentiles, correlation (8 methods)
- pg.cron: schedule, unschedule, listJobs (8 methods)
- pg.partman: createParent, runMaintenance (10 methods)
- pg.kcache: queryStats, reset (7 methods)
- pg.citext: convertColumn, listColumns (6 methods)
- pg.ltree: query, subpath, lca (8 methods)
- pg.pgcrypto: hash, encrypt, decrypt (9 methods)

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

export function createExecuteCodeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_execute_code",
    description: EXECUTE_CODE_DESCRIPTION,
    group: "codemode",
    tags: ["code", "execute", "sandbox", "script", "batch"],
    inputSchema: ExecuteCodeSchemaBase,
    outputSchema: ExecuteCodeOutputSchema,
    requiredScopes: ["admin"],
    annotations: {
      title: "Execute Code",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
      sensitiveHint: true,
    },
    icons: getToolIcons("codemode", { destructiveHint: true }),
    handler: async (params: unknown, context: RequestContext) => {
      try {
        return await handleExecuteCode(adapter, params, context);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_execute_code" });
      }
    },
  };
}

export function getCodeModeTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [createExecuteCodeTool(adapter)];
}

function createReadonlyBlocker(qualifiedName: string): () => never {
  return () => {
    throw new Error(
      `Readonly mode: ${qualifiedName}() is a write operation and is blocked in readonly mode`,
    );
  };
}

/**
 * Enforce readonly mode fail-closed across canonical methods, all `METHOD_ALIASES`,
 * synthetic write bridges (`performance.analyzeTable`), all `TOP_LEVEL_ALIASES`,
 * and any remaining function references matching an unguarded write handler.
 */
export function enforceReadonly(
  bindings: Record<string, unknown>,
  adapter: PostgresAdapter,
): void {
  const writableMethods = new Set<string>([
    "performance.analyzeTable",
    "performance.explainAnalyze",
    "performance.explainBuffers",
    "performance.queryPlanCompare",
  ]);
  for (const tool of adapter.getToolDefinitions()) {
    if (tool.group === "codemode" || !isPostgresWriteTool(tool)) {
      continue;
    }
    const group = tool.group;
    const canonicalName = toolNameToMethodName(tool.name, group);
    writableMethods.add(`${group}.${canonicalName}`);

    const aliases = METHOD_ALIASES[group];
    if (aliases !== undefined) {
      for (const [aliasName, targetName] of Object.entries(aliases)) {
        if (targetName === canonicalName) {
          writableMethods.add(`${group}.${aliasName}`);
        }
      }
    }
  }

  // Record every original unguarded write function reference BEFORE replacing
  // group methods so top-level bindings and ad-hoc aliases are swept fail-closed.
  const unguardedWriteFns = new Set<unknown>();
  for (const [groupKey, groupVal] of Object.entries(bindings)) {
    if (!isRecord(groupVal)) continue;
    const groupAliases = METHOD_ALIASES[groupKey] ?? {};

    for (const [methodName, methodFn] of Object.entries(groupVal)) {
      if (typeof methodFn !== "function" || methodName === "help") continue;
      const canonicalTarget = groupAliases[methodName] ?? methodName;
      if (
        writableMethods.has(`${groupKey}.${methodName}`) ||
        writableMethods.has(`${groupKey}.${canonicalTarget}`)
      ) {
        unguardedWriteFns.add(methodFn);
      }
    }
  }

  // Build top-level write set from TOP_LEVEL_ALIASES as well
  const writableTopLevel = new Set<string>();
  for (const { group, bindingName, methodName } of TOP_LEVEL_ALIASES) {
    const canonicalTarget = METHOD_ALIASES[group]?.[methodName] ?? methodName;
    if (
      writableMethods.has(`${group}.${methodName}`) ||
      writableMethods.has(`${group}.${canonicalTarget}`)
    ) {
      writableTopLevel.add(bindingName);
    }
  }

  // 1. Replace group-level canonical + alias write methods
  for (const [groupKey, groupVal] of Object.entries(bindings)) {
    if (!isRecord(groupVal)) continue;
    const groupAliases = METHOD_ALIASES[groupKey] ?? {};

    for (const [methodName, methodFn] of Object.entries(groupVal)) {
      if (typeof methodFn !== "function" || methodName === "help") continue;
      const canonicalTarget = groupAliases[methodName] ?? methodName;
      if (
        writableMethods.has(`${groupKey}.${methodName}`) ||
        writableMethods.has(`${groupKey}.${canonicalTarget}`) ||
        unguardedWriteFns.has(methodFn)
      ) {
        groupVal[methodName] = createReadonlyBlocker(`${groupKey}.${methodName}`);
      }
    }
  }

  // 2. Replace top-level write aliases and sweep any surviving write references
  for (const [key, val] of Object.entries(bindings)) {
    if (key === "help" || typeof val !== "function") continue;
    if (writableTopLevel.has(key) || unguardedWriteFns.has(val)) {
      bindings[key] = createReadonlyBlocker(`pg.${key}`);
    }
  }
}

export function cleanupCodeMode(): void {
  if (sandboxPool) {
    sandboxPool.dispose?.();
    sandboxPool = null;
  }
  if (securityManager) {
    securityManager.dispose();
    securityManager = null;
  }
}
