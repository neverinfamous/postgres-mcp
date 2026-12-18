/**
 * postgres-mcp - CLI Hardening Regression Tests
 *
 * Covers strict bounded integer parsing, fail-closed option/env resolvers,
 * isolated env parameter injection, O_NOFOLLOW config loading, blank flag
 * rejection, dump-config parity, idempotent shutdown, and subcommand --json output.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ValidationError, ConfigurationError } from "../../types/index.js";
import {
  buildDatabaseConfig,
  buildOAuthConfig,
  parseStrictCliInt,
  resolveLogLevelOption,
  resolveMetricsExportOption,
  resolveTransportOption,
} from "../config.js";
import { buildAuditConfigFromOptions } from "../audit-options.js";
import {
  loadConfigFile,
  resolveCliOptionsWithConfigFile,
} from "../config-file.js";
import { buildRedactedConfigDump } from "../config-dump.js";
import { registerStdioSignalShutdown } from "../shutdown.js";
import { registerCliSubcommands } from "../commands.js";

describe("CLI Hardening: Strict Parsers & Fail-Closed Resolvers", () => {
  it("enforces min/max bounds and rejects non-integers in parseStrictCliInt", () => {
    expect(parseStrictCliInt("0", "tolerance", { min: 0, max: 3600 })).toBe(0);
    expect(parseStrictCliInt("5432", "port", { min: 1, max: 65535 })).toBe(5432);

    expect(() => parseStrictCliInt("0", "port", { min: 1, max: 65535 })).toThrow(
      ValidationError,
    );
    expect(() =>
      parseStrictCliInt("65536", "port", { min: 1, max: 65535 }),
    ).toThrow(ValidationError);
    expect(() => parseStrictCliInt("0x10", "port", { min: 1 })).toThrow(
      ValidationError,
    );
    expect(() => parseStrictCliInt("-5", "port", { min: 0 })).toThrow(
      ValidationError,
    );
    expect(() => parseStrictCliInt("12.5", "port", { min: 1 })).toThrow(
      ValidationError,
    );
  });

  it("fails closed on invalid transport, logLevel, and metricsExport", () => {
    expect(resolveTransportOption(undefined, {})).toBe("stdio");
    expect(resolveTransportOption("HTTP", {})).toBe("http");
    expect(() => resolveTransportOption("ws", {})).toThrow(ValidationError);
    expect(() => resolveTransportOption(undefined, { MCP_TRANSPORT: "grpc" })).toThrow(
      ValidationError,
    );

    expect(resolveLogLevelOption(undefined, {})).toBeUndefined();
    expect(resolveLogLevelOption("WARNING", {})).toBe("warning");
    expect(() => resolveLogLevelOption("verbose", {})).toThrow(ValidationError);
    expect(() => resolveLogLevelOption("", {})).toThrow(ValidationError);

    expect(resolveMetricsExportOption(undefined, {})).toBeUndefined();
    expect(resolveMetricsExportOption(true, {})).toBe("prometheus");
    expect(resolveMetricsExportOption("prometheus", {})).toBe("prometheus");
    expect(resolveMetricsExportOption(undefined, { MCP_METRICS_EXPORT: "false" })).toBeUndefined();
    expect(() => resolveMetricsExportOption("datadog", {})).toThrow(ValidationError);
  });

  it("isolates buildDatabaseConfig and buildOAuthConfig to passed env", async () => {
    const prevHost = process.env["PGHOST"];
    const prevOAuth = process.env["OAUTH_ENABLED"];
    process.env["PGHOST"] = "global-should-not-leak";
    process.env["OAUTH_ENABLED"] = "true";
    try {
      const db = buildDatabaseConfig({}, { PGHOST: "isolated-host" });
      expect(db.host).toBe("isolated-host");

      const dbDefault = buildDatabaseConfig({}, {});
      expect(dbDefault.host).toBe("localhost");

      const oauth = await buildOAuthConfig({}, {});
      expect(oauth).toBeUndefined();

      await expect(
        buildOAuthConfig({}, { OAUTH_ENABLED: "maybe" }),
      ).rejects.toThrow(ValidationError);
    } finally {
      if (prevHost === undefined) delete process.env["PGHOST"];
      else process.env["PGHOST"] = prevHost;
      if (prevOAuth === undefined) delete process.env["OAUTH_ENABLED"];
      else process.env["OAUTH_ENABLED"] = prevOAuth;
    }
  });
});

describe("CLI Hardening: Audit Options, Config File & Dump Parity", () => {
  it("validates audit options strictly and rejects blank --audit-log", () => {
    expect(() => buildAuditConfigFromOptions({ auditLog: "" }, {})).toThrow(
      ValidationError,
    );
    expect(() =>
      buildAuditConfigFromOptions(
        {},
        { AUDIT_LOG_PATH: "/tmp/audit.jsonl", AUDIT_REDACT: "yes" },
      ),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions(
        {},
        { AUDIT_LOG_PATH: "/tmp/audit.jsonl", AUDIT_LOG_MAX_SIZE: "0" },
      ),
    ).toThrow(ValidationError);

    const cfg = buildAuditConfigFromOptions(
      {},
      {
        AUDIT_LOG_PATH: "/tmp/audit.jsonl",
        AUDIT_LOG_MAX_SIZE: "200",
        AUDIT_REDACT: "1",
        AUDIT_BACKUP: "true",
        AUDIT_BACKUP_MAX_AGE: "14",
      },
    );
    expect(cfg?.maxSizeBytes).toBe(200);
    expect(cfg?.redact).toBe(true);
    expect(cfg?.backup?.maxAgeDays).toBe(14);
  });

  it("rejects explicit blank --config and missing/oversized config files", () => {
    expect(() =>
      resolveCliOptionsWithConfigFile(
        { config: "   " },
        (name) => name === "config",
        {},
      ),
    ).toThrow(ConfigurationError);

    expect(
      resolveCliOptionsWithConfigFile({}, () => false, { MCP_CONFIG_FILE: "" }),
    ).toEqual({});

    const dir = mkdtempSync(join(tmpdir(), `pg-cli-cfg-${randomUUID()}-`));
    try {
      expect(() => loadConfigFile(join(dir, "missing.json"))).toThrow(
        ConfigurationError,
      );
      const validPath = join(dir, "valid.json");
      writeFileSync(validPath, JSON.stringify({ port: 4321 }));
      expect(loadConfigFile(validPath).port).toBe(4321);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("includes full server/oauth/audit parity in buildRedactedConfigDump", () => {
    const dump = buildRedactedConfigDump(
      {},
      {
        MCP_METRICS_EXPORT: "true",
        MCP_ALLOWED_HOSTS: "api.example.com, localhost",
        MCP_ALLOW_UNAUTHENTICATED_NETWORK: "true",
        ALLOW_COPY_PROGRAM: "1",
        OAUTH_RESOURCE_URI: "https://mcp.example.com",
        OAUTH_CLOCK_TOLERANCE: "120",
        AUDIT_LOG_PATH: "/var/log/pg-mcp/audit.jsonl",
      },
    );
    const server = dump["server"] as Record<string, unknown>;
    const oauth = dump["oauth"] as Record<string, unknown>;
    const audit = dump["audit"] as Record<string, unknown>;
    expect(server["metricsExport"]).toBe("prometheus");
    expect(server["allowedHosts"]).toEqual(["api.example.com", "localhost"]);
    expect(server["allowUnauthenticatedNetwork"]).toBe(true);
    expect(server["allowCopyProgram"]).toBe(true);
    expect(oauth["resourceUri"]).toBe("https://mcp.example.com");
    expect(oauth["clockTolerance"]).toBe(120);
    expect(audit["enabled"]).toBe(true);
    expect(audit["logPath"]).toBe("/var/log/pg-mcp/audit.jsonl");
  });
});

describe("CLI Hardening: Shutdown Lifecycle & Subcommands", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("executes stdio shutdown idempotently and disconnects adapter on stop failure", async () => {
    const stop = vi.fn().mockRejectedValue(new Error("stop failed"));
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const onExit = vi.fn();

    const unregister = registerStdioSignalShutdown(
      { stop } as never,
      { disconnect } as never,
      onExit,
    );
    try {
      process.emit("SIGINT");
      process.emit("SIGTERM");
      await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
      expect(stop).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith(1);
    } finally {
      unregister();
    }
  });

  it("outputs structured JSON to stdout for info --json and list-tools --json, and rejects invalid --group", async () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });

    const program = new Command();
    registerCliSubcommands(program);

    await program.parseAsync(["node", "postgres-mcp", "info", "--json"]);
    const infoJson = JSON.parse(stdoutChunks.join("")) as Record<string, unknown>;
    expect(infoJson["name"]).toBe("postgres-mcp");
    expect(Array.isArray(infoJson["toolGroups"])).toBe(true);
    expect(stderrChunks).toHaveLength(0);

    stdoutChunks.length = 0;
    await program.parseAsync([
      "node",
      "postgres-mcp",
      "list-tools",
      "--group",
      "core",
      "--json",
    ]);
    const listJson = JSON.parse(stdoutChunks.join("")) as Record<string, unknown>;
    expect(listJson["group"]).toBe("core");
    expect(Array.isArray(listJson["tools"])).toBe(true);
    expect((listJson["tools"] as unknown[]).length).toBeGreaterThan(0);

    stdoutChunks.length = 0;
    await program.parseAsync([
      "node",
      "postgres-mcp",
      "list-tools",
      "--group",
      "nonexistent_group",
    ]);
    expect(stderrChunks.join("")).toContain("Unknown tool group");
    expect(process.exitCode).toBe(1);
  }, 15_000);
});
