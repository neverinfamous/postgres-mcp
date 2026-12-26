/**
 * Unit tests for `src/server/sdk-options.ts` (`SDK_LOGGER` & `buildSdkServerOptions`).
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  SDK_LOGGER,
  MAX_SDK_LOG_ARGS,
  MAX_SDK_LOG_CHARS,
  buildSdkServerOptions,
} from "../sdk-options.js";
import { logger } from "../../utils/logger.js";

describe("SDK_LOGGER", () => {
  const originalLevel = logger.getLevel();

  afterEach(() => {
    logger.setLevel(originalLevel);
    vi.restoreAllMocks();
  });

  it("is a frozen singleton", () => {
    expect(Object.isFrozen(SDK_LOGGER)).toBe(true);
  });

  it("skips debug formatting when debug level is disabled", () => {
    logger.setLevel("info");
    const spy = vi.spyOn(logger, "debug");
    const trap = {
      toJSON(): never {
        throw new Error("should not serialize when debug is disabled");
      },
    };
    SDK_LOGGER.debug?.("ignored", trap);
    expect(spy).not.toHaveBeenCalled();
  });

  it("emits sanitized debug and warning messages with inline secret redaction", () => {
    logger.setLevel("debug");
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const warnSpy = vi.spyOn(logger, "warning").mockImplementation(() => {});

    SDK_LOGGER.debug?.("trace", 42, true);
    expect(debugSpy).toHaveBeenCalledWith("trace 42 true", {
      module: "SERVER",
      code: "MCP_SDK",
    });

    SDK_LOGGER.warn?.(
      "failed connect postgres://admin:s3cr3t@db.internal:5432/app",
      { password: "my-password", safeKey: "ok" },
    );
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const loggedMsg = warnSpy.mock.calls[0]?.[0] ?? "";
    expect(loggedMsg).not.toContain("s3cr3t");
    expect(loggedMsg).not.toContain("my-password");
    expect(loggedMsg).toContain("[REDACTED]");
    expect(loggedMsg).toContain("ok");
  });

  it("handles Error instances, circular objects, arg count caps, and char truncation", () => {
    logger.setLevel("warning");
    const warnSpy = vi.spyOn(logger, "warning").mockImplementation(() => {});

    const circular: Record<string, unknown> = { name: "loop" };
    circular["self"] = circular;
    SDK_LOGGER.warn?.(new TypeError("bad header"), circular);
    expect(warnSpy.mock.calls[0]?.[0]).toContain("TypeError: bad header");
    expect(warnSpy.mock.calls[0]?.[0]).toContain("[Circular]");

    const tooMany = Array.from(
      { length: MAX_SDK_LOG_ARGS + 4 },
      (_, i) => `a${String(i)}`,
    );
    SDK_LOGGER.warn?.(...tooMany);
    expect(warnSpy.mock.calls[1]?.[0]).toContain("[+4 more args]");

    SDK_LOGGER.warn?.("x".repeat(MAX_SDK_LOG_CHARS + 200));
    const truncated = warnSpy.mock.calls[2]?.[0] ?? "";
    expect(truncated.length).toBe(MAX_SDK_LOG_CHARS);
    expect(truncated.endsWith("...[truncated]")).toBe(true);
  });
});

describe("buildSdkServerOptions", () => {
  it("enables resource subscriptions by default and omits openTelemetry unless opted in", () => {
    const opts = buildSdkServerOptions({ instructions: "slim" });
    expect(opts.logger).toBe(SDK_LOGGER);
    expect(opts.instructions).toBe("slim");
    expect(opts.capabilities).toEqual({
      logging: {},
      prompts: {},
      resources: { subscribe: true },
    });
    expect("openTelemetry" in opts).toBe(false);
    expect(opts.maxToolInputElements).toBe(25_000);
    for (const key of [
      "tools/list",
      "prompts/list",
      "resources/list",
      "resources/templates/list",
      "server/discover",
    ] as const) {
      expect(opts.cacheHints?.[key]).toEqual({
        ttlMs: 300_000,
        cacheScope: "private",
      });
    }
  });

  it("disables resource subscriptions in stateless mode and enables opt-in openTelemetry", () => {
    const opts = buildSdkServerOptions({
      instructions: "slim",
      stateless: true,
      openTelemetry: true,
    });
    expect(opts.capabilities).toEqual({
      logging: {},
      prompts: {},
      resources: {},
    });
    expect(opts.openTelemetry).toBe(true);
  });
});
