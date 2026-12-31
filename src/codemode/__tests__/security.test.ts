/**
 * Unit tests for Code Mode Security Manager
 *
 * Tests code validation, rate limiting, result sanitization,
 * and audit logging.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CodeModeSecurityManager } from "../security.js";
import { redactPreviewSecrets } from "../security-preview.js";
import { CodeModeSandbox } from "../sandbox.js";
import { validateAstOrError } from "../ast-validator.js";
import {
  MAX_ISOLATE_JSON_DEPTH,
  parseIsolateResultWithBytes,
  parseRevivedRpcArgs,
} from "../sandbox-ivm-runner.js";
import type { SandboxResult } from "../types.js";

describe("CodeModeSecurityManager", () => {
  let security: CodeModeSecurityManager;

  beforeEach(() => {
    security = new CodeModeSecurityManager();
  });

  describe("validateCode()", () => {
    it("should accept valid code", () => {
      const result = security.validateCode(`
                const tables = await pg.core.listTables();
                return tables;
            `);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it("should reject empty code", () => {
      const result = security.validateCode("");
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("non-empty"))).toBe(true);
    });

    it("should reject code exceeding max length", () => {
      const longCode = "x".repeat(100000);
      const result = security.validateCode(longCode);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("exceeds maximum"))).toBe(
        true,
      );
    });

    it("should block require() calls", () => {
      const result = security.validateCode('const fs = require("fs");');
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("require"))).toBe(true);
    });

    it("should block process access", () => {
      const result = security.validateCode("console.log(process.env);");
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("process"))).toBe(true);
    });

    it("should block eval()", () => {
      const result = security.validateCode('eval("malicious code");');
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("eval"))).toBe(true);
    });

    it("should block Function constructor", () => {
      const result = security.validateCode('new Function("return 1")();');
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("Function"))).toBe(true);
    });

    it("should block __proto__ manipulation", () => {
      const result = security.validateCode("obj.__proto__ = malicious;");
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("__proto__"))).toBe(true);
    });

    it("should block child_process", () => {
      const result = security.validateCode('require("child_process")');
      expect(result.valid).toBe(false);
    });

    it("should block global access", () => {
      const result = security.validateCode("global.process");
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes("global"))).toBe(true);
    });

    it("should allow legitimate code patterns", () => {
      const validCode = `
                const results = [];
                for (const table of await pg.core.listTables()) {
                    const stats = await pg.performance.tableStats({ table: table.name });
                    results.push({ name: table.name, rows: stats.row_count });
                }
                return results;
            `;
      const result = security.validateCode(validCode);
      expect(result.valid).toBe(true);
    });
  });

  describe("checkRateLimit()", () => {
    it("should allow requests within limit", () => {
      for (let i = 0; i < 5; i++) {
        expect(security.checkRateLimit("client1")).toBe(true);
      }
    });

    it("should track clients separately", () => {
      for (let i = 0; i < 30; i++) {
        security.checkRateLimit("client1");
        security.checkRateLimit("client2");
      }
      expect(security.checkRateLimit("client1")).toBe(true);
      expect(security.checkRateLimit("client2")).toBe(true);
    });

    it("should block when rate limit exceeded", () => {
      const clientId = "test-client";
      // Exhaust rate limit (default is 60/min)
      for (let i = 0; i < 60; i++) {
        security.checkRateLimit(clientId);
      }
      expect(security.checkRateLimit(clientId)).toBe(false);
    });
  });

  describe("getRateLimitRemaining()", () => {
    it("should return max for new clients", () => {
      const remaining = security.getRateLimitRemaining("new-client");
      expect(remaining).toBe(60); // Default max executions per minute
    });

    it("should return reduced count after requests", () => {
      const clientId = "rate-limit-test";
      security.checkRateLimit(clientId);
      security.checkRateLimit(clientId);
      security.checkRateLimit(clientId);

      const remaining = security.getRateLimitRemaining(clientId);
      expect(remaining).toBe(57); // 60 - 3
    });

    it("should return 0 when exhausted", () => {
      const clientId = "exhausted-client";
      for (let i = 0; i < 60; i++) {
        security.checkRateLimit(clientId);
      }
      expect(security.getRateLimitRemaining(clientId)).toBe(0);
    });
  });

  describe("sanitizeResult()", () => {
    it("should return primitive values unchanged", () => {
      expect(security.sanitizeResult(42)).toBe(42);
      expect(security.sanitizeResult("hello")).toBe("hello");
      expect(security.sanitizeResult(true)).toBe(true);
      expect(security.sanitizeResult(null)).toBe(null);
    });

    it("should return small objects unchanged", () => {
      const obj = { a: 1, b: "test" };
      expect(security.sanitizeResult(obj)).toEqual(obj);
    });

    it("should return small arrays unchanged", () => {
      const arr = [1, 2, 3, 4, 5];
      expect(security.sanitizeResult(arr)).toEqual(arr);
    });

    it("should handle large results", () => {
      // Test that sanitizeResult handles large strings by returning something
      const largeString = "x".repeat(100); // Smaller to test behavior
      const result = security.sanitizeResult(largeString);
      expect(result).toBeDefined();
    });

    it("should truncate results exceeding maxResultSize", () => {
      const smallSecurity = new CodeModeSecurityManager({
        maxResultSize: 50,
      });
      const largeObj = { data: "x".repeat(200) };
      const result = smallSecurity.sanitizeResult(largeObj) as {
        truncated: boolean;
        originalSize: number;
        maxSize?: number;
        preview: string;
      };
      expect(result.truncated).toBe(true);
      expect(result.originalSize).toBeGreaterThan(50);
      expect(result.preview).toContain("...");
    });

    it("should handle unserializable results (circular ref)", () => {
      const circular: Record<string, unknown> = {};
      circular["self"] = circular;
      const result = security.sanitizeResult(circular) as {
        _error: string;
        _type: string;
      };
      expect(result._error).toBe("Result could not be serialized");
      expect(result._type).toBe("object");
    });
  });

  describe("cleanupRateLimits() - expired entry removal", () => {
    it("should delete entries whose resetTime has passed", () => {
      security.checkRateLimit("expired-client");
      // Fast-forward time past the 60s window
      const originalDateNow = Date.now;
      Date.now = () => originalDateNow() + 120_000;
      try {
        security.cleanupRateLimits();
        // After cleanup, remaining should be full (entry deleted)
        expect(security.getRateLimitRemaining("expired-client")).toBe(60);
      } finally {
        Date.now = originalDateNow;
      }
    });
  });

  describe("createExecutionRecord()", () => {
    it("should create record from successful result", () => {
      const successResult: SandboxResult = {
        success: true,
        result: { data: "test" },
        metrics: { wallTimeMs: 100, cpuTimeMs: 80, memoryUsedMb: 5 },
      };
      const record = security.createExecutionRecord(
        "return pg.core.listTables();",
        successResult,
        true,
        "client-123",
      );
      expect(record).toBeDefined();
      expect(record.id).toBeDefined();
      expect(record.codePreview).toBeDefined();
      expect(record.timestamp).toBeDefined();
      expect(record.clientId).toBe("client-123");
      expect(record.readonly).toBe(true);
    });

    it("should create record from failed result", () => {
      const failResult: SandboxResult = {
        success: false,
        error: "Test error",
        stack: "Error stack trace",
        metrics: { wallTimeMs: 10, cpuTimeMs: 5, memoryUsedMb: 1 },
      };
      const record = security.createExecutionRecord(
        'throw new Error("test");',
        failResult,
        false,
      );
      expect(record).toBeDefined();
      expect(record.result.success).toBe(false);
      expect(record.result.error).toBe("Test error");
    });
  });

  describe("auditLog()", () => {
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      consoleErrorSpy.mockRestore();
    });

    it("should log successful execution", () => {
      const successResult: SandboxResult = {
        success: true,
        metrics: { wallTimeMs: 50, cpuTimeMs: 40, memoryUsedMb: 2 },
      };
      const record = security.createExecutionRecord(
        "return 1;",
        successResult,
        true,
        "test-client",
      );
      security.auditLog(record);
      expect(consoleErrorSpy).toHaveBeenCalled();
    });

    it("should log failed execution", () => {
      const failResult: SandboxResult = {
        success: false,
        error: "Execution failed",
        metrics: { wallTimeMs: 10, cpuTimeMs: 5, memoryUsedMb: 1 },
      };
      const record = security.createExecutionRecord(
        "throw new Error();",
        failResult,
        false,
        "test-client",
      );
      security.auditLog(record);
      expect(consoleErrorSpy).toHaveBeenCalled();
    });
  });

  describe("security audit regressions", () => {
    it("should redact secrets and strip control characters in isolate-truncated previews", () => {
      const rawPreview =
        'ssl_passphrase=TopSecret123 pg_dump --password CliSecret456 {"db.password":"DotSecret789"}\x1b[31m';
      const sanitized = security.sanitizeResult(
        {
          truncated: true,
          originalSize: 110_000,
          maxSize: 100_000,
          preview: rawPreview,
        },
        rawPreview.length,
      ) as { truncated: boolean; preview: string };
      expect(sanitized.truncated).toBe(true);
      expect(sanitized.preview).not.toContain("TopSecret123");
      expect(sanitized.preview).not.toContain("CliSecret456");
      expect(sanitized.preview).not.toContain("DotSecret789");
      expect(sanitized.preview).not.toContain("\x1b");
      expect(sanitized.preview).toContain("[REDACTED]");

      // Spoofed/extra-key objects or oversized previews must not bypass envelope bounds
      const spoofed = {
        truncated: true,
        originalSize: 1,
        maxSize: 1,
        preview: "a".repeat(5000),
        extra: "keep-out",
      };
      expect(security.sanitizeResult(spoofed)).toBe(spoofed);
    });

    it("should redact JSON-quoted secrets in codePreview", () => {
      const successResult: SandboxResult = {
        success: true,
        metrics: { wallTimeMs: 5, cpuTimeMs: 3, memoryUsedMb: 1 },
      };
      const record = security.createExecutionRecord(
        'const cfg = {"password":"SuperSecret123"}; return 1;',
        successResult,
        true,
        "client-redaction",
      );
      expect(record.codePreview).not.toContain("SuperSecret123");
      expect(record.codePreview).toContain("[REDACTED]");
    });

    it("should reject malformed wrapper-breaking code in validateAstOrError", () => {
      const result = validateAstOrError("}\n+ {\n");
      expect(result).not.toBeNull();
      expect(result?.success).toBe(false);
    });

    it("should propagate = and += static strings and restore block/loop-scoped undo in AST validation", () => {
      const payloads = [
        'let k; k = "constructor"; return (() => {})[k];',
        'let k = "con"; k += "structor"; return (() => {})[k];',
        'let k = "constructor"; if (false) { k = "safe"; } return (() => {})[k];',
        'let k = "constructor"; if (false) k = "safe"; return ({})[k];',
        'let k = "constructor"; for (k of []) {} return (() => {})[k];',
        'for (let k = "constructor"; k === "constructor"; k = "safe") { ({})[k]; }',
        'let k = "constructor"; const x = 1; return x ? (k = "safe") : ({})[k];',
        'let k = "constructor"; const x = 1; (x ? (k = "safe") : 0); return ({})[k];',
        'let k = "constructor"; const x = 2; switch (x) { case 1: k = "safe"; break; case 2: ({})[k]; }',
        'var k = "constructor"; if (false) var k = "safe"; return ({})[k];',
        'var k = "constructor"; switch (2) { case 1: var k = "safe"; break; case 2: ({})[k]; }',
        'let k = "a"; if (true) { k = "constructor"; } const { [k]: c } = ({}); return c;',
        'let k = "a"; function g() { k = "constructor"; } g(); const { [k]: c } = ({}); return c;',
      ];
      for (const code of payloads) {
        const result = validateAstOrError(code);
        expect(result, `Expected block for: ${code}`).not.toBeNull();
        expect(result?.success).toBe(false);
      }

      const safeControlFlow = [
        'let total = 0; for (let i = 0; i < 3; i = i + 1) { total += i; } return total;',
        'let k = "name"; if (false) k = "id"; return ({ name: 1, id: 2 })[k];',
        'const x = 1; let k = "name"; switch (x) { case 1: k = "id"; break; default: break; } return ({ id: 1 })[k];',
      ];
      for (const code of safeControlFlow) {
        expect(validateAstOrError(code), `Expected allow for: ${code}`).toBeNull();
      }

      // Exponential string doubling via += must stay bounded and never throw RangeError
      const doubling = `let s = "a"; ${"s += s; ".repeat(35)}return s.length;`;
      expect(() => validateAstOrError(doubling)).not.toThrow();
      expect(validateAstOrError(doubling)).toBeNull();
    });

    it("should serialize Date instances as ISO strings in truncated array previews", () => {
      const rows = Array.from({ length: 501 }, () => ({
        ts: new Date("2026-01-01T00:00:00.000Z"),
      }));
      const sanitized = security.sanitizeResult(rows) as {
        truncated: boolean;
        preview: string;
      };
      expect(sanitized.truncated).toBe(true);
      expect(sanitized.preview).toContain('"ts":"2026-01-01T00:00:00.000Z"');
    });

    it("should strip unsafe C1/BiDi control characters from all truncation preview branches", () => {
      const payload = `ok\u202e\u0085${"x".repeat(120_000)}`;
      const strTrunc = security.sanitizeResult(payload) as {
        truncated: boolean;
        preview: string;
      };
      expect(strTrunc.truncated).toBe(true);
      expect(strTrunc.preview).not.toContain("\u202e");
      expect(strTrunc.preview).not.toContain("\u0085");

      const arrRows = Array.from({ length: 501 }, () => ({
        note: "a\u202e\u0085b",
      }));
      const arrTrunc = security.sanitizeResult(arrRows) as {
        truncated: boolean;
        preview: string;
      };
      expect(arrTrunc.truncated).toBe(true);
      expect(arrTrunc.preview).not.toContain("\u202e");
      expect(arrTrunc.preview).not.toContain("\u0085");

      const bigObj = { data: `v\u202e\u0085${"y".repeat(120_000)}` };
      const objTrunc = security.sanitizeResult(bigObj) as {
        truncated: boolean;
        preview: string;
      };
      expect(objTrunc.truncated).toBe(true);
      expect(objTrunc.preview).not.toContain("\u202e");
      expect(objTrunc.preview).not.toContain("\u0085");
    });

    it("should reject over-deep JSON payloads on isolate IPC boundaries", () => {
      const deep =
        "[".repeat(MAX_ISOLATE_JSON_DEPTH + 1) +
        "1" +
        "]".repeat(MAX_ISOLATE_JSON_DEPTH + 1);
      expect(() => parseRevivedRpcArgs(deep)).toThrow(
        /maximum JSON nesting depth/i,
      );
      expect(() =>
        parseIsolateResultWithBytes({
          __isIsolateSuccess: true,
          dataJson: deep,
        }),
      ).toThrow(/maximum JSON nesting depth/i);

      const exactBoundary =
        "[".repeat(MAX_ISOLATE_JSON_DEPTH) +
        "1" +
        "]".repeat(MAX_ISOLATE_JSON_DEPTH);
      const expected: unknown = JSON.parse(exactBoundary);
      expect(parseRevivedRpcArgs(exactBoundary)).toEqual(expected);
      expect(
        parseIsolateResultWithBytes({
          __isIsolateSuccess: true,
          dataJson: exactBoundary,
        }).value,
      ).toEqual(expected);
    });

    it("should isolate conditional branch scopes for LogicalExpression, WhileStatement, and logical assignments", () => {
      const blocked = [
        'let k = "constructor"; false && (k = "safe"); ({})[k];',
        'let k = "constructor"; false && (k = "safe"); const { [k]: c } = {};',
        'let k = "constructor"; true || (k = "safe"); ({})[k];',
        'let k = "constructor"; true || (k = "safe"); const { [k]: c } = {};',
        'let k = "constructor"; 1 ?? (k = "safe"); ({})[k];',
        'let k = "constructor"; 1 ?? (k = "safe"); const { [k]: c } = {};',
        'let k = "constructor"; while (false) k = "safe"; ({})[k];',
        'let k = "constructor"; while (false) k = "safe"; const { [k]: c } = {};',
        'let k = "constructor"; let x = true; x ||= (k = "safe"); const { [k]: c } = {};',
        'let k = "constructor"; k ||= "safe"; ({})[k];',
        'var p = "constructor"; if (false) { var [p] = ["safe"]; } ({})[p];',
        'var p = "constructor"; while (false) { var { p } = { p: "safe" }; } ({})[p];',
        'var p = "constructor"; if (false) var { p } = { p: "safe" }; ({})[p];',
      ];
      for (const snippet of blocked) {
        const res = validateAstOrError(snippet);
        expect(res?.success, snippet).toBe(false);
        expect(res?.error, snippet).toMatch(/constructor/i);
      }

      const deepParam = `function f(${"[".repeat(260)}a${"]".repeat(260)}) {}`;
      const deepRes = validateAstOrError(deepParam);
      expect(deepRes?.success).toBe(false);
      expect(deepRes?.error).toMatch(/maximum pattern nesting depth/i);

      expect(
        validateAstOrError(
          'const k = "safe"; const flag = false; flag && (flag); const { [k]: c } = { safe: 1 };',
        ),
      ).toBeNull();
      expect(
        validateAstOrError(
          'let k = "safe"; false && (k = "other"); ({})[k];',
        ),
      ).toBeNull();
    });

    it("should preserve forbidden var bindings across bare re-declarations without an initializer", () => {
      const blocked = [
        'var k = "constructor"; var k; ({})[k];',
        'var k = "constructor"; { var k; ({})[k]; }',
      ];
      for (const snippet of blocked) {
        const res = validateAstOrError(snippet);
        expect(res?.success, snippet).toBe(false);
        expect(res?.error, snippet).toMatch(/constructor/i);
      }

      expect(
        validateAstOrError('var k = "constructor"; var k = "safe"; ({})[k];'),
      ).toBeNull();
    });
  });

  describe("escaped-quote preview redaction parity", () => {
    it("redacts JSON-escaped KV secrets and CLI flags on host previews including inputs without colons", () => {
      const kvNoColon = redactPreviewSecrets('password=\\"supersecret\\"');
      expect(kvNoColon).not.toContain("supersecret");
      expect(kvNoColon).toContain('password=\\"[REDACTED]\\"');

      const kvJson = redactPreviewSecrets(
        '[{"msg":"password=\\"supersecret\\""}]',
      );
      expect(kvJson).not.toContain("supersecret");
      expect(kvJson).toContain("[REDACTED]");

      const cliJson = redactPreviewSecrets(
        '[{"cmd":"psql --password \\"supersecret\\""}]',
      );
      expect(cliJson).not.toContain("supersecret");
      expect(cliJson).toContain("[REDACTED]");
    });

    it("redacts JSON-escaped KV secrets and CLI flags inside isolate truncated previews", async () => {
      const sandbox = CodeModeSandbox.create({ timeoutMs: 5000 });
      try {
        const res = await sandbox.execute(
          `const pad = "x".repeat(120000); return { cmd: 'psql --password "supersecret"', kv: 'password="othersecret"', pad };`,
          {},
        );
        expect(res.success).toBe(true);
        const serialized = JSON.stringify(res.result);
        expect(serialized).not.toContain("supersecret");
        expect(serialized).not.toContain("othersecret");
        expect(serialized).toContain("[REDACTED]");
      } finally {
        sandbox.dispose();
      }
    });
  });
});
