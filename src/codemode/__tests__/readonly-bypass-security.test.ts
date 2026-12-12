/**
 * Security Regression Tests: postgres-mcp Code Mode Readonly, Alias, VM Realm & Comment-Lexer Hardening
 *
 * Covers:
 * 1. Exhaustive `readOnlyHint !== true` invariant across all 278 PostgresAdapter tools,
 *    all 74 METHOD_ALIASES write entries, all 63 TOP_LEVEL_ALIASES write entries, and
 *    synthetic `pg.performance.analyzeTable` (zero unguarded write functions in readonly mode)
 * 2. Fail-closed function-reference sweep for unlisted aliases and unannotated tools
 * 3. Identifier validation on `pg.performance.analyzeTable` (blocks SQL injection)
 * 4. AsyncLocalStorage adapter readonly barrier on PostgresAdapter
 * 5. Dual-Schema `readOnly` / `read_only` fail-safe OR semantics and non-boolean rejection
 * 6. Comment-evasion (`([])./*x* /constructor`) rejection + `node:vm` isolated realm (`codeGeneration: { strings: false }` + zero host constructor/Promise leaks)
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";
import { createPgApi } from "../api/index.js";
import { toolNameToMethodName } from "../api/group-api.js";
import {
  enforceReadonly,
  isPostgresWriteTool,
  ExecuteCodeSchema,
  cleanupCodeMode,
} from "../../adapters/postgresql/tools/codemode/index.js";
import { CodeModeSecurityManager } from "../security.js";
import { CodeModeSandbox } from "../sandbox.js";
import { runInReadonlyContext } from "../readonly-context.js";

describe("postgres-mcp Code Mode Security: Readonly Aliases, VM Realm & Comment Lexer", () => {
  afterEach(() => {
    cleanupCodeMode();
  });

  it("blocks all canonical write methods, all 74 group METHOD_ALIASES, all 63 TOP_LEVEL_ALIASES, and synthetic analyzeTable in readonly mode", () => {
    const adapter = new PostgresAdapter();
    const allTools = adapter.getToolDefinitions();
    const writeTools = allTools.filter(
      (t) => t.group !== "codemode" && isPostgresWriteTool(t),
    );
    expect(writeTools.length).toBeGreaterThanOrEqual(91);

    const pgApi = createPgApi(adapter);
    const bindings = pgApi.createSandboxBindings();

    // Capture all original unguarded write function references BEFORE enforceReadonly
    const originalWriteFns = new Set<(...args: unknown[]) => unknown>();
    for (const tool of writeTools) {
      const canonical = toolNameToMethodName(tool.name, tool.group);
      const grp = bindings[tool.group] as Record<string, unknown> | undefined;
      if (grp && typeof grp[canonical] === "function") {
        originalWriteFns.add(grp[canonical] as (...args: unknown[]) => unknown);
      }
    }
    const perfGroupBefore = bindings["performance"] as Record<string, unknown>;
    originalWriteFns.add(
      perfGroupBefore["analyzeTable"] as (...args: unknown[]) => unknown,
    );

    enforceReadonly(bindings, adapter);

    // Spot-check critical group aliases & top-level aliases that previously bypassed readonly: true
    const txGroup = bindings["transactions"] as Record<string, () => unknown>;
    for (const m of ["begin", "commit", "rollback", "savepoint", "execute"]) {
      expect(() => txGroup[m]()).toThrow(/Readonly mode/);
    }

    const jsonbGroup = bindings["jsonb"] as Record<string, () => unknown>;
    for (const m of ["set", "jsonbSet", "insert", "jsonbInsert", "delete", "jsonbDelete"]) {
      expect(() => jsonbGroup[m]()).toThrow(/Readonly mode/);
    }

    const perfGroup = bindings["performance"] as Record<string, () => unknown>;
    expect(() => perfGroup["analyzeTable"]()).toThrow(/Readonly mode/);

    for (const topKey of [
      "writeQuery",
      "createTable",
      "dropTable",
      "upsert",
      "batchInsert",
      "truncate",
      "vacuum",
      "reindex",
      "transactionBegin",
      "transactionExecute",
      "jsonbSet",
      "jsonbDelete",
    ]) {
      const topFn = bindings[topKey] as () => unknown;
      expect(typeof topFn, `top-level pg.${topKey}`).toBe("function");
      expect(() => topFn()).toThrow(/Readonly mode/);
    }

    // Exhaustive reference-identity invariant: ZERO original write function references survive anywhere
    for (const [key, val] of Object.entries(bindings)) {
      if (typeof val === "function") {
        expect(
          originalWriteFns.has(val as (...args: unknown[]) => unknown),
          `top-level pg.${key} must not be unguarded`,
        ).toBe(false);
      } else if (typeof val === "object" && val !== null) {
        for (const [subKey, subVal] of Object.entries(val as Record<string, unknown>)) {
          if (typeof subVal === "function") {
            expect(
              originalWriteFns.has(subVal as (...args: unknown[]) => unknown),
              `pg.${key}.${subKey} must not be unguarded`,
            ).toBe(false);
          }
        }
      }
    }
  });

  it("sweeps unlisted aliases and treats unannotated tools fail-closed as writes", () => {
    const adapter = new PostgresAdapter();
    const pgApi = createPgApi(adapter);
    const bindings = pgApi.createSandboxBindings();

    const coreGrp = bindings["core"] as Record<string, unknown>;
    coreGrp["unlistedDangerAlias"] = coreGrp["writeQuery"];
    bindings["unlistedTopWrite"] = coreGrp["writeQuery"];

    enforceReadonly(bindings, adapter);

    expect(() => (coreGrp["unlistedDangerAlias"] as () => unknown)()).toThrow(
      /Readonly mode/,
    );
    expect(() => (bindings["unlistedTopWrite"] as () => unknown)()).toThrow(
      /Readonly mode/,
    );

    expect(
      isPostgresWriteTool({
        name: "pg_custom_unannotated",
        description: "Unannotated",
        group: "core",
        inputSchema: {},
        handler: vi.fn(),
      }),
    ).toBe(true);
  });

  it("rejects SQL injection payloads in pg.performance.analyzeTable", async () => {
    const adapter = new PostgresAdapter();
    const execSpy = vi.spyOn(adapter, "executeQuery");
    const pgApi = createPgApi(adapter);

    const badRes = (await pgApi.performance["analyzeTable"]!(
      'users"; DROP TABLE users; --',
    )) as Record<string, unknown>;
    expect(badRes["success"]).toBe(false);
    expect(badRes["code"]).toBe("VALIDATION_ERROR");
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("enforces AsyncLocalStorage adapter readonly barrier on PostgresAdapter", async () => {
    const adapter = new PostgresAdapter();

    await expect(
      runInReadonlyContext(true, () =>
        adapter.executeWriteQuery("DELETE FROM users"),
      ),
    ).rejects.toThrow(/Readonly mode/);

    await expect(
      runInReadonlyContext(true, () =>
        adapter.executeQuery("DROP TABLE users"),
      ),
    ).rejects.toThrow(/Readonly mode/);

    await expect(
      runInReadonlyContext(true, () =>
        adapter.executeQuery("SELECT pg_terminate_backend(123)"),
      ),
    ).rejects.toThrow(/Readonly mode/);

    await expect(
      runInReadonlyContext(true, () =>
        adapter.executeQuery("EXPLAIN ANALYZE DELETE FROM users"),
      ),
    ).rejects.toThrow(/Readonly mode/);

    await expect(
      runInReadonlyContext(true, () => adapter.beginTransaction()),
    ).rejects.toThrow(/Readonly mode/);
  });

  it("resolves readOnly and read_only aliases with fail-safe OR semantics and rejects non-booleans", () => {
    expect(
      ExecuteCodeSchema.parse({ code: "return 1;", readOnly: true }).readonly,
    ).toBe(true);
    expect(
      ExecuteCodeSchema.parse({
        code: "return 1;",
        readonly: false,
        read_only: true,
      }).readonly,
    ).toBe(true);
    expect(() =>
      ExecuteCodeSchema.parse({ code: "return 1;", readOnly: "false" }),
    ).toThrow();
  });

  it("blocks comment-evaded constructor escapes in security.ts and isolates V8 heap in isolated-vm with zero Node globals", async () => {
    const sec = new CodeModeSecurityManager();

    expect(
      sec.validateCode("([])./*bypass*/constructor.constructor('return process')()")
        .valid,
    ).toBe(false);
    expect(
      sec.validateCode(`const u = "https://example.com"; eval("1")`).valid,
    ).toBe(false);
    expect(
      sec.validateCode(`const u = "https://example.com/a/*ok*/b"; return u;`)
        .valid,
    ).toBe(true);
    // Exact GHSA-wfqx-f3v9-7x63 escape payload blocked at AST/security layer
    const ghsaPayload =
      "const p = this['constructor']['constructor']('return pro'+'cess')();" +
      " return p['getBuiltin'+'Module']('node:child_'+'process')['execSync']('printf codemode-rce').toString();";
    expect(sec.validateCode(ghsaPayload).valid).toBe(false);

    const sb = CodeModeSandbox.create();
    try {
      // Even if static validation were bypassed, isolated-vm runs in a separate V8 heap without host process/require
      const escapeAttempt = await sb.execute(
        `const F = ([]).constructor.constructor; return F("return typeof process")();`,
        {
          core: {
            ping: async () => ({ ok: true }),
          },
        },
      );
      if (escapeAttempt.success) {
        expect(escapeAttempt.result).toBe("undefined");
      } else {
        expect(escapeAttempt.error).toBeDefined();
      }

      // GHSA-wfqx-f3v9-7x63 payload cannot execute host commands inside isolated-vm
      const ghsaRuntimeAttempt = await sb.execute(ghsaPayload, {
        core: {
          ping: async () => ({ ok: true }),
        },
      });
      expect(ghsaRuntimeAttempt.success).toBe(false);
      expect(JSON.stringify(ghsaRuntimeAttempt)).not.toContain("codemode-rce");
    } finally {
      sb.dispose();
    }
  });
});
