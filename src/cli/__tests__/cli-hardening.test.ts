/**
 * postgres-mcp - CLI Hardening Regression Tests
 *
 * Covers strict bounded integer parsing, fail-closed option/env resolvers,
 * isolated env parameter injection, O_NOFOLLOW config loading, blank flag
 * rejection, dump-config parity, idempotent shutdown, and subcommand --json output.
 */

import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  parseStrictEnvBoolean,
  resolveLogLevelOption,
  resolveMetricsExportOption,
  resolveTransportOption,
  resolveTrustProxyHopsOption,
} from "../config.js";
import { buildAuditConfigFromOptions } from "../audit-options.js";
import {
  loadConfigFile,
  resolveCliOptionsWithConfigFile,
} from "../config-file.js";
import { buildRedactedConfigDump } from "../config-dump.js";
import {
  buildPatroniConfig,
  buildPgBouncerConfig,
} from "../ecosystem-options.js";
import { buildPgBackRestConfig } from "../pgbackrest-options.js";
import { parseAllowedIoRoots } from "../../utils/security-utils.js";
import { readBoundedRegularFile } from "../bounded-file-reader.js";
import {
  buildHttpTransportConfig,
  initSharedHttpAudit,
  resolveHttpBindAndIoConfig,
  runHttpStartupRollback,
} from "../http-server-helpers.js";
import { metrics } from "../../observability/metrics.js";
import {
  resolveAllowedHostsOption,
  splitAllowedHosts,
  validateStartupOptions,
} from "../startup-helpers.js";
import { assertHttpBindIsSafe } from "../../transports/http/body-and-bind.js";
import { startStdioMetricsServer } from "../../transports/http/metrics-endpoint.js";
import { parseArgs } from "../args.js";
import {
  registerHttpSignalShutdown,
  registerStdioSignalShutdown,
} from "../shutdown.js";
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
    expect(() => parseStrictCliInt("0080", "port", { min: 1, max: 65535 })).toThrow(
      ValidationError,
    );
    expect(() => parseStrictCliInt("00", "tolerance", { min: 0, max: 3600 })).toThrow(
      ValidationError,
    );
    expect(() => parseStrictCliInt("01", "tolerance", { min: 0, max: 3600 })).toThrow(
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
    expect(() =>
      buildAuditConfigFromOptions({ auditLogMaxSize: -1 }, {}),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions({ auditBackupMaxAge: 0 }, {}),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions(
        { auditLog: "/tmp/audit.jsonl", auditBackupMaxCount: -5 },
        {},
      ),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions(
        { auditLog: "/tmp/audit.jsonl", auditBackupMaxDataSize: 0 },
        {},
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

    // M2: Reject control characters and oversized paths before trim on CLI flags and env vars
    const oversizedAuditPath = `/tmp/${"a".repeat(4096)}.jsonl`;
    expect(() =>
      buildAuditConfigFromOptions({ auditLog: "\n/tmp/audit.jsonl\r" }, {}),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions({ auditLog: "/tmp/audit\x00.jsonl" }, {}),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions({ auditLog: "/tmp/audit\x1b[31m.jsonl" }, {}),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions({ auditLog: oversizedAuditPath }, {}),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions(
        { auditLog: "/tmp/audit.jsonl", auditReadPath: "\n/tmp/read.jsonl\r" },
        {},
      ),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions(
        { auditLog: "/tmp/audit.jsonl", auditReadPath: oversizedAuditPath },
        {},
      ),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions({}, { AUDIT_LOG_PATH: "/tmp/audit\x1b[31m.jsonl" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions({}, { AUDIT_LOG_PATH: "\n/tmp/audit.jsonl\r" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions({}, { AUDIT_LOG_PATH: oversizedAuditPath }),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions(
        {},
        { AUDIT_LOG_PATH: "/tmp/audit.jsonl", AUDIT_READ_PATH: "/tmp/read\x00.jsonl" },
      ),
    ).toThrow(ValidationError);
    expect(() =>
      buildAuditConfigFromOptions(
        {},
        { AUDIT_LOG_PATH: "/tmp/audit.jsonl", AUDIT_READ_PATH: oversizedAuditPath },
      ),
    ).toThrow(ValidationError);
    // ASCII spaces only in env var remains treated as unset
    expect(buildAuditConfigFromOptions({}, { AUDIT_LOG_PATH: "   " })).toBeUndefined();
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

  it("ignores ambient MCP_HOST/HOST in stdio --dump-config but honors them in http mode", () => {
    const stdioDefault = buildRedactedConfigDump(
      {},
      { MCP_HOST: "0.0.0.0", HOST: "::" },
    );
    expect((stdioDefault["server"] as Record<string, unknown>)["serverHost"]).toBe(
      "127.0.0.1",
    );

    const stdioExplicit = buildRedactedConfigDump(
      { transport: "stdio", serverHost: "127.0.0.2" },
      { MCP_HOST: "0.0.0.0", HOST: "::" },
    );
    expect((stdioExplicit["server"] as Record<string, unknown>)["serverHost"]).toBe(
      "127.0.0.2",
    );

    const httpMcpHost = buildRedactedConfigDump(
      { transport: "http" },
      { MCP_HOST: "0.0.0.0", HOST: "::" },
    );
    expect((httpMcpHost["server"] as Record<string, unknown>)["serverHost"]).toBe(
      "0.0.0.0",
    );

    const httpHostFallback = buildRedactedConfigDump(
      { transport: "http" },
      { HOST: "10.0.0.5" },
    );
    expect(
      (httpHostFallback["server"] as Record<string, unknown>)["serverHost"],
    ).toBe("10.0.0.5");

    const httpExplicit = buildRedactedConfigDump(
      { transport: "http", serverHost: "192.168.1.10" },
      { MCP_HOST: "0.0.0.0", HOST: "::" },
    );
    expect((httpExplicit["server"] as Record<string, unknown>)["serverHost"]).toBe(
      "192.168.1.10",
    );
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
      await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith(1);
    } finally {
      unregister();
    }
  });

  it("executes stdio shutdown idempotently and exits 0 on clean teardown", async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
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
      await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith(0);
    } finally {
      unregister();
    }
  });

  it("executes HTTP shutdown idempotently and exits 0 on clean teardown", async () => {
    const httpStop = vi.fn().mockResolvedValue(undefined);
    const sessionStop = vi.fn().mockResolvedValue(undefined);
    const setSchemaChangeListener = vi.fn();
    const dispose = vi.fn();
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const onExit = vi.fn();

    const unregister = registerHttpSignalShutdown(
      {
        httpTransport: { stop: httpStop } as never,
        activeSessionServers: new Set([{ stop: sessionStop } as never]),
        adapter: {
          setSchemaChangeListener,
          disconnect,
        } as never,
        auditLogger: null,
        backupManager: null,
        systemDb: null,
        systemDbInitPromise: null,
        stopHealthPoller: null,
        sharedSubscriptionManager: { dispose } as never,
      },
      onExit,
    );
    try {
      process.emit("SIGINT");
      process.emit("SIGTERM");
      await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(httpStop).toHaveBeenCalledTimes(1);
      expect(sessionStop).toHaveBeenCalledTimes(1);
      expect(setSchemaChangeListener).toHaveBeenCalledWith(null);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith(0);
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
      "--filter",
      "core",
      "--json",
    ]);
    const filteredListJson = JSON.parse(stdoutChunks.join("")) as Record<
      string,
      unknown
    >;
    expect(filteredListJson["filter"]).toBe("core");

    await expect(
      program.parseAsync([
        "node",
        "postgres-mcp",
        "list-tools",
        "--filter",
        "core\x9b31m\u202e",
        "--json",
      ]),
    ).rejects.toThrow(/Unknown tool, group, or preset/);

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

    stderrChunks.length = 0;
    process.exitCode = undefined;

    await expect(
      program.parseAsync(["node", "postgres-mcp", "list-tools", "--filter", ""]),
    ).rejects.toThrow(/Invalid --filter/);
    await expect(
      program.parseAsync(["node", "postgres-mcp", "list-tools", "--filter", "   "]),
    ).rejects.toThrow(/Invalid --filter/);
    await program.parseAsync([
      "node",
      "postgres-mcp",
      "list-tools",
      "--group",
      "bad\x1b[31mgroup\x07",
    ]);
    expect(stderrChunks.join("")).not.toContain("\x1b");
    expect(stderrChunks.join("")).not.toContain("\x07");
    expect(process.exitCode).toBe(1);

    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    process.exitCode = undefined;
    await program.parseAsync(["node", "postgres-mcp", "info"]);
    expect(stdoutChunks.join("")).toContain("PostgreSQL MCP Server");
    expect(stderrChunks).toHaveLength(0);
  }, 30_000);

  it("isolates HTTP shutdown steps on partial failure and sets exitCode 1", async () => {
    const httpStop = vi.fn().mockRejectedValue(new Error("http stop failed"));
    const sessionStopOk = vi.fn().mockResolvedValue(undefined);
    const sessionStopFail = vi.fn().mockRejectedValue(new Error("session fail"));
    const flush = vi.fn().mockResolvedValue(undefined);
    const auditClose = vi.fn().mockResolvedValue(undefined);
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const onExit = vi.fn();

    const unregister = registerHttpSignalShutdown(
      {
        httpTransport: { stop: httpStop } as never,
        activeSessionServers: new Set([
          { stop: sessionStopOk } as never,
          { stop: sessionStopFail } as never,
        ]),
        adapter: {
          setSchemaChangeListener: vi.fn(),
          disconnect,
        } as never,
        auditLogger: { close: auditClose } as never,
        backupManager: { flush } as never,
        systemDb: { close: vi.fn() } as never,
        systemDbInitPromise: null,
        stopHealthPoller: vi.fn(),
        sharedSubscriptionManager: { dispose: vi.fn() } as never,
      },
      onExit,
    );
    try {
      process.emit("SIGINT");
      await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(httpStop).toHaveBeenCalledTimes(1);
      expect(sessionStopOk).toHaveBeenCalledTimes(1);
      expect(sessionStopFail).toHaveBeenCalledTimes(1);
      expect(flush).toHaveBeenCalledTimes(1);
      expect(auditClose).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith(1);
    } finally {
      unregister();
    }
  });
});

describe("CLI Hardening: Bounded File Reader, Blank Flags & Dump Parity", () => {
  it("reads regular files within maxBytes and rejects missing or oversized files", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-bounded-${randomUUID()}-`));
    try {
      const filePath = join(dir, "sample.txt");
      writeFileSync(filePath, "hello-world", "utf-8");
      expect(readBoundedRegularFile(filePath, 64, "Sample")).toBe("hello-world");
      expect(readBoundedRegularFile(filePath, 11, "Sample")).toBe("hello-world");
      expect(() => readBoundedRegularFile(filePath, 10, "Sample")).toThrow(
        /exceeds 10 byte limit/,
      );
      expect(() => readBoundedRegularFile(filePath, 5, "Sample")).toThrow(
        /exceeds 5 byte limit/,
      );
      expect(() =>
        readBoundedRegularFile(join(dir, "missing.txt"), 64, "Sample"),
      ).toThrow(/not found/);
      // M1: Reject control characters and oversized paths before trim
      expect(() => readBoundedRegularFile(`\n${filePath}\r`, 64, "Sample")).toThrow(
        /control characters/,
      );
      expect(() => readBoundedRegularFile(`${filePath}\x1b[31m`, 64, "Sample")).toThrow(
        /control characters/,
      );
      expect(() => readBoundedRegularFile(`${filePath}\x00`, 64, "Sample")).toThrow(
        /control characters/,
      );
      expect(() => readBoundedRegularFile("a".repeat(4097), 64, "Sample")).toThrow(
        /character limit/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects directories and dangling leaf symlinks before openSync", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-leaf-lstat-${randomUUID()}-`));
    try {
      expect(() => readBoundedRegularFile(dir, 64, "Sample")).toThrow(
        /must be a regular non-symlink file/,
      );
      const linkPath = join(dir, "dangling.conf");
      let created = false;
      try {
        symlinkSync(join(dir, "nonexistent-target"), linkPath);
        created = true;
      } catch (err: unknown) {
        const code =
          err instanceof Error && "code" in err && typeof err.code === "string"
            ? err.code
            : "";
        if (code !== "EPERM" && code !== "EACCES") {
          throw err;
        }
      }
      if (created) {
        expect(() => readBoundedRegularFile(linkPath, 64, "Sample")).toThrow(
          /must be a regular non-symlink file/,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cites the winning source label for invalid comma-only allowed hosts", () => {
    expect(() => splitAllowedHosts(",,,", "MCP_ALLOWED_HOSTS")).toThrow(
      /Invalid MCP_ALLOWED_HOSTS/,
    );
    expect(() => resolveAllowedHostsOption(",,,", {})).toThrow(
      /Invalid --allowed-hosts/,
    );
    expect(() =>
      resolveAllowedHostsOption(undefined, { MCP_ALLOWED_HOSTS: " , , " }),
    ).toThrow(/Invalid MCP_ALLOWED_HOSTS/);
    expect(() =>
      resolveAllowedHostsOption(undefined, { ALLOWED_HOSTS: ",," }),
    ).toThrow(/Invalid ALLOWED_HOSTS/);
    expect(
      resolveAllowedHostsOption(undefined, {
        MCP_ALLOWED_HOSTS: "a.example, b.example",
      }),
    ).toEqual(["a.example", "b.example"]);
  });

  it("treats blank optional env booleans as unset so URL sslmode=require is preserved", () => {
    expect(parseStrictEnvBoolean("", "PGBOUNCER_SSL")).toBeUndefined();
    const cfg = buildPgBouncerConfig(
      {},
      {
        PGBOUNCER_SSL: "",
        PGBOUNCER_URL:
          "postgresql://pgbouncer@127.0.0.1:6432/pgbouncer?sslmode=require",
      },
    );
    expect(cfg?.ssl).toBe(true);
  });

  it("rejects explicit blank CLI flags fail-closed while preserving blank passwords", () => {
    expect(() => buildDatabaseConfig({ postgres: "" })).toThrow(/--postgres/);
    expect(() => buildDatabaseConfig({ host: "  " })).toThrow(/--host/);
    expect(() =>
      resolveHttpBindAndIoConfig({
        serverHost: "",
        allowedIoRoots: [tmpdir()],
      }),
    ).toThrow(/--server-host/);
    expect(() =>
      resolveHttpBindAndIoConfig({
        authToken: "   ",
        allowedIoRoots: [tmpdir()],
      }),
    ).toThrow(/--auth-token/);
    expect(() => buildPgBouncerConfig({ pgbouncer: "" })).toThrow(
      /--pgbouncer/,
    );
    const dbWithEmptyPass = buildDatabaseConfig({ password: "" });
    expect(dbWithEmptyPass.password).toBe("");
  });

  it("includes audit.readPath, redacted OAuth URLs, and Patroni mTLS status in --dump-config", () => {
    const dump = buildRedactedConfigDump(
      {
        auditLog: "/var/log/pg-mcp/audit.jsonl",
        auditReadPath: "/var/log/pg-mcp/primary.jsonl",
        oauthEnabled: true,
        oauthIssuer: "https://user:secret@auth.example.com",
        patroniUrl: "https://127.0.0.1:8008",
        patroniTlsCa: "/etc/ssl/ca.pem",
        patroniTlsKey: "/etc/ssl/key.pem",
      },
      {},
    );
    const audit = dump["audit"] as Record<string, unknown>;
    const oauth = dump["oauth"] as Record<string, unknown>;
    const ecosystem = dump["ecosystem"] as Record<string, unknown>;
    const patroni = ecosystem["patroni"] as Record<string, unknown>;

    expect(audit["readPath"]).toBe("/var/log/pg-mcp/primary.jsonl");
    expect(String(oauth["issuer"])).not.toContain("secret");
    expect(patroni["tlsCaPath"]).toBe("/etc/ssl/ca.pem");
    expect(patroni["tlsCertPath"]).toBeNull();
    expect(patroni["tlsKeyConfigured"]).toBe(true);
  });

  it("rejects explicit blank --allowed-io-roots fail-closed in --dump-config", () => {
    expect(() =>
      buildRedactedConfigDump({ allowedIoRoots: "" }, {}),
    ).toThrow(/--allowed-io-roots/);
  });

  it("sanitizes C1/BiDi control chars and rejects blank --allowed-hosts across dump and HTTP (M2, M3, M4)", () => {
    const dump = buildRedactedConfigDump(
      {
        oauthIssuer: "https://auth.example.com\x9B\u202E",
        oauthAudience: "api\u202E\x07",
        allowedHosts: "localhost,\x9Bapi.local",
      },
      {},
    );
    const serialized = JSON.stringify(dump);
    expect(serialized).not.toContain("\x9B");
    expect(serialized).not.toContain("\u202E");
    expect(serialized).not.toContain("\x07");

    expect(() =>
      buildRedactedConfigDump({ pgbackrestRepoPath: "/backups/pg\x9B\u202E" }, {}),
    ).toThrow(ValidationError);

    expect(() => buildRedactedConfigDump({ allowedHosts: "" }, {})).toThrow(
      /--allowed-hosts/,
    );
    expect(() =>
      buildHttpTransportConfig(
        3000,
        "127.0.0.1",
        undefined,
        { allowedHosts: "" },
        undefined,
        undefined,
        {},
      ),
    ).toThrow(/--allowed-hosts/);
    const httpCfg = buildHttpTransportConfig(
      3000,
      "127.0.0.1",
      undefined,
      {},
      undefined,
      undefined,
      { MCP_ALLOWED_HOSTS: "  ", ALLOWED_HOSTS: "fallback.local" },
    );
    expect(httpCfg.allowedHosts).toEqual(["fallback.local"]);
  });

  it("isolates synchronous teardown throws inside runHttpShutdownSequence (M6)", async () => {
    const onExit = vi.fn();
    const httpStop = vi.fn().mockResolvedValue(undefined);
    const auditClose = vi.fn().mockResolvedValue(undefined);
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const unregister = registerHttpSignalShutdown(
      {
        httpTransport: { stop: httpStop },
        activeSessionServers: new Set(),
        stopHealthPoller: () => {
          throw new Error("poller boom");
        },
        adapter: {
          setSchemaChangeListener: () => {
            throw new Error("listener boom");
          },
          disconnect,
        },
        sharedSubscriptionManager: {
          dispose: () => {
            throw new Error("sub boom");
          },
        },
        backupManager: null,
        systemDbInitPromise: null,
        auditLogger: { close: auditClose },
        systemDb: null,
      },
      onExit,
    );
    try {
      process.emit("SIGTERM");
      await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(httpStop).toHaveBeenCalledTimes(1);
      expect(auditClose).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith(1);
    } finally {
      unregister();
    }
  });

  it("enforces L1–L6: blank patroniUrls, comma-only urls, non-int port, env injection, and args bounds", async () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-cli-l-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "bad.json");
      writeFileSync(cfgPath, JSON.stringify({ patroniUrls: "" }), "utf-8");
      expect(() => loadConfigFile(cfgPath)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(() => buildPatroniConfig({ patroniUrls: ",,," }, {})).toThrow(
      /--patroni-urls/,
    );
    expect(() =>
      resolveHttpBindAndIoConfig({
        port: Number.NaN,
        allowedIoRoots: [tmpdir()],
      }),
    ).toThrow(/HTTP port/);
    const validated = await validateStartupOptions(
      { allowedIoRoots: tmpdir(), opentelemetry: false },
      { MCP_TRANSPORT: "http", PORT: "4567", MCP_OPENTELEMETRY: "true" },
    );
    expect(validated.transport).toBe("http");
    expect(validated.openTelemetry).toBe(false);
    expect(() => parseArgs(["--port", "70000"], {})).toThrow();
    expect(parseArgs([], { MCP_TRANSPORT: "http" }).transport).toBe("http");
    expect(() => parseArgs(["--metrics-export", "bogus"], {})).toThrow();
  });

  it("rejects unauthenticated non-loopback HTTP bind in validateStartupOptions (M1)", async () => {
    await expect(
      validateStartupOptions(
        {
          transport: "http",
          serverHost: "0.0.0.0",
          allowedIoRoots: tmpdir(),
        },
        {},
      ),
    ).rejects.toThrow(/non-loopback|unauthenticated/i);

    const allowedWithAuth = await validateStartupOptions(
      {
        transport: "http",
        serverHost: "0.0.0.0",
        authToken: "secret-token",
        allowedIoRoots: tmpdir(),
      },
      {},
    );
    expect(allowedWithAuth.transport).toBe("http");

    const allowedWithOAuth = await validateStartupOptions(
      {
        transport: "http",
        serverHost: "0.0.0.0",
        oauthEnabled: true,
        allowedIoRoots: tmpdir(),
      },
      {},
    );
    expect(allowedWithOAuth.transport).toBe("http");
  });

  it("rejects empty allowedHosts/patroniUrls arrays in config file (L3) and comma-only --allowed-hosts in dump (L4)", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-cli-arr-${randomUUID()}-`));
    try {
      const hostsPath = join(dir, "empty-hosts.json");
      writeFileSync(hostsPath, JSON.stringify({ allowedHosts: [] }), "utf-8");
      expect(() => loadConfigFile(hostsPath)).toThrow();

      const urlsPath = join(dir, "empty-urls.json");
      writeFileSync(urlsPath, JSON.stringify({ patroniUrls: [] }), "utf-8");
      expect(() => loadConfigFile(urlsPath)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(() =>
      buildRedactedConfigDump({ allowedHosts: " , , " }, {}),
    ).toThrow(/--allowed-hosts/);
  });

  it("suppresses config-file pgbouncerHost/Port when CLI --pgbouncer URL is provided (M1)", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-cli-pb-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "pb.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({ pgbouncerHost: "pb.internal", pgbouncerPort: 6432 }),
        "utf-8",
      );
      const cliOpts = {
        config: cfgPath,
        pgbouncer: "postgres://admin:pass@other-pb:6432/pgbouncer",
      };
      const merged = resolveCliOptionsWithConfigFile(
        cliOpts,
        (opt) => opt === "config" || opt === "pgbouncer",
        {},
      );
      expect(merged.pgbouncer).toBe(cliOpts.pgbouncer);
      expect(merged.pgbouncerHost).toBeUndefined();
      expect(merged.pgbouncerPort).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes ALLOW_COPY_PROGRAM=1 to 'true', overrides env true with false, and rejects invalid values at startup (M2)", async () => {
    const envOk: NodeJS.ProcessEnv = { ALLOW_COPY_PROGRAM: "1" };
    await validateStartupOptions({ transport: "stdio" }, envOk);
    expect(envOk["ALLOW_COPY_PROGRAM"]).toBe("true");

    const envOverrideFalse: NodeJS.ProcessEnv = { ALLOW_COPY_PROGRAM: "true" };
    await validateStartupOptions(
      { transport: "stdio", allowCopyProgram: false },
      envOverrideFalse,
    );
    expect(envOverrideFalse["ALLOW_COPY_PROGRAM"]).toBe("false");

    await expect(
      validateStartupOptions({ transport: "stdio" }, { ALLOW_COPY_PROGRAM: "yes" }),
    ).rejects.toThrow(/ALLOW_COPY_PROGRAM/);
  });

  it("honors explicit allowUnauthenticatedNetwork: false and isolated env over global process.env (M1)", async () => {
    const prevUnauth = process.env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"];
    process.env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"] = "true";
    try {
      expect(() =>
        assertHttpBindIsSafe({
          port: 3000,
          host: "0.0.0.0",
          allowUnauthenticatedNetwork: false,
        }),
      ).toThrow(/unauthenticated/i);

      await expect(
        validateStartupOptions(
          {
            transport: "http",
            serverHost: "0.0.0.0",
            allowedIoRoots: tmpdir(),
          },
          {},
        ),
      ).rejects.toThrow(/unauthenticated/i);
    } finally {
      if (prevUnauth === undefined) {
        delete process.env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"];
      } else {
        process.env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"] = prevUnauth;
      }
    }
  });

  it("rejects blank toolFilter in --dump-config and config file schema (M2)", () => {
    expect(() => buildRedactedConfigDump({ toolFilter: "   " }, {})).toThrow(
      ValidationError,
    );

    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-toolfilter-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(cfgPath, JSON.stringify({ toolFilter: "   " }), "utf-8");
      expect(() => loadConfigFile(cfgPath)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prevents PGBOUNCER_SSL=false and pgbouncerSsl: false from downgrading URL sslmode=require (M-A1)", () => {
    const cliCfg = buildPgBouncerConfig(
      { pgbouncer: "postgres://admin:pass@pb.local:6432/pgbouncer?sslmode=require", pgbouncerSsl: false },
      { PGBOUNCER_SSL: "false" },
    );
    expect(cliCfg?.ssl).toBe(true);

    const envCfg = buildPgBouncerConfig(
      {},
      { PGBOUNCER_URL: "postgres://admin:pass@pb.local:6432/pgbouncer?sslmode=require", PGBOUNCER_SSL: "false" },
    );
    expect(envCfg?.ssl).toBe(true);

    expect(() =>
      buildPgBouncerConfig(
        { pgbouncer: "postgres://admin:pass@pb.local:6432/pgbouncer?sslmode=require" },
        { PGBOUNCER_SSL: "maybe" },
      ),
    ).toThrow(ValidationError);
  });

  it("layers PGBOUNCER_SSL=true additively over --pgbouncer and config-file URLs when pgbouncerSsl is unset", () => {
    const cliEnvSsl = buildPgBouncerConfig(
      { pgbouncer: "postgres://admin:pass@pb.local:6432/pgbouncer" },
      { PGBOUNCER_SSL: "true" },
    );
    expect(cliEnvSsl?.ssl).toBe(true);

    const explicitFalse = buildPgBouncerConfig(
      { pgbouncer: "postgres://admin:pass@pb.local:6432/pgbouncer", pgbouncerSsl: false },
      { PGBOUNCER_SSL: "true" },
    );
    expect(explicitFalse?.ssl).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-pb-ssl-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({ pgbouncer: "postgres://admin:pass@pb.local:6432/pgbouncer" }),
        "utf8",
      );
      const env = { PGBOUNCER_SSL: "true" };
      const merged = resolveCliOptionsWithConfigFile({ config: cfgPath }, () => false, env);
      const cfg = buildPgBouncerConfig(merged, env);
      expect(cfg?.ssl).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("awaits auditLogger.close() before rejecting when initSharedHttpAudit fails (M-B1)", async () => {
    const mockAdapter = {
      setAllowedIoRoots: vi.fn(),
      setBackupManager: vi.fn(),
      setAuditInterceptor: vi.fn((interceptor: unknown) => {
        if (interceptor !== null) throw new Error("interceptor boom");
      }),
      setAuditLogger: vi.fn(),
    } as unknown as Parameters<typeof initSharedHttpAudit>[0];

    await expect(
      initSharedHttpAudit(mockAdapter, [], {
        enabled: true,
        logPath: "stderr",
        redact: true,
        auditReads: false,
      }),
    ).rejects.toThrow("interceptor boom");
    expect(mockAdapter.setAuditLogger).toHaveBeenCalledWith(null);
    expect(mockAdapter.setAuditInterceptor).toHaveBeenLastCalledWith(null);
    expect(mockAdapter.setBackupManager).toHaveBeenCalledWith(null);
  });

  it("records teardown failure (exit 1) when systemDb.close throws while still disconnecting adapter (L1)", async () => {
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const onExit = vi.fn();
    const unregister = registerHttpSignalShutdown(
      {
        httpTransport: { stop: vi.fn().mockResolvedValue(undefined) } as never,
        activeSessionServers: new Set(),
        adapter: {
          setSchemaChangeListener: vi.fn(),
          disconnect,
        } as never,
        auditLogger: null,
        backupManager: null,
        systemDb: {
          close: () => {
            throw new Error("sqlite close boom");
          },
        } as never,
        systemDbInitPromise: null,
        stopHealthPoller: vi.fn(),
        sharedSubscriptionManager: { dispose: vi.fn() } as never,
      },
      onExit,
    );
    try {
      process.emit("SIGTERM");
      await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledWith(1);
    } finally {
      unregister();
    }
  });

  it("cites CLI flag labels instead of env var names for explicit out-of-range options (L4)", () => {
    expect(() => buildRedactedConfigDump({ port: 99999 }, {})).toThrow(/--port/);
    expect(() => buildRedactedConfigDump({ port: 99999 }, {})).not.toThrow(/\bPORT\b/);
    expect(() => buildRedactedConfigDump({ metricsPort: 0 }, {})).toThrow(
      /--metrics-port/,
    );
    expect(() =>
      buildPgBouncerConfig(
        { pgbouncerHost: "localhost", pgbouncerPort: 99999 },
        {},
      ),
    ).toThrow(/--pgbouncer-port/);
    expect(() =>
      buildPgBouncerConfig(
        { pgbouncerHost: "localhost", pgbouncerPort: 99999 },
        {},
      ),
    ).not.toThrow(/PGBOUNCER_PORT/);
  });

  it("parses UTF-8 BOM prefixed JSON config files (L2)", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-bom-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(
        cfgPath,
        `\uFEFF${JSON.stringify({ port: 4321 })}`,
        "utf8",
      );
      const loaded = loadConfigFile(cfgPath);
      expect(loaded.port).toBe(4321);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cites winning CLI flag vs env var labels in option-parser and database port errors (L3)", () => {
    expect(() => resolveLogLevelOption("bogus", {})).toThrow(/Invalid --log-level:/);
    expect(() => resolveLogLevelOption(undefined, { LOG_LEVEL: "bogus" })).toThrow(
      /Invalid LOG_LEVEL:/,
    );
    expect(() => resolveTransportOption("ws", {})).toThrow(/Invalid --transport:/);
    expect(() => resolveTransportOption(undefined, { MCP_TRANSPORT: "ws" })).toThrow(
      /Invalid MCP_TRANSPORT:/,
    );
    expect(() => resolveMetricsExportOption("otel", {})).toThrow(
      /Invalid --metrics-export:/,
    );
    expect(() =>
      resolveMetricsExportOption(undefined, { MCP_METRICS_EXPORT: "otel" }),
    ).toThrow(/Invalid MCP_METRICS_EXPORT:/);
    expect(() => buildDatabaseConfig({}, { PGPORT: "99999" })).toThrow(/PGPORT/);
    expect(() => buildDatabaseConfig({}, { POSTGRES_PORT: "99999" })).toThrow(
      /POSTGRES_PORT/,
    );
  });

  it("cites winning source labels in Patroni TLS and URL-list validation errors (L4)", () => {
    const missingPath = join(tmpdir(), `missing-patroni-ca-${randomUUID()}.pem`);
    expect(() =>
      buildPatroniConfig(
        { patroniUrl: "https://patroni.example:8008", patroniTlsCa: missingPath },
        {},
      ),
    ).toThrow(/--patroni-tls-ca/);
    expect(() =>
      buildPatroniConfig(
        { patroniUrl: "https://patroni.example:8008" },
        { PATRONI_TLS_CA_FILE: missingPath },
      ),
    ).toThrow(/PATRONI_TLS_CA_FILE/);
    expect(() => buildPatroniConfig({ patroniUrl: " , , " }, {})).toThrow(
      /Invalid --patroni-url:/,
    );
    expect(() => buildPatroniConfig({}, { PATRONI_URLS: " , , " })).toThrow(
      /Invalid PATRONI_URLS:/,
    );
  });

  it("rejects conflicting --patroni-url and --patroni-urls flags (L1)", () => {
    expect(() =>
      buildPatroniConfig(
        {
          patroniUrl: "https://node1:8008",
          patroniUrls: "https://node2:8008",
        },
        {},
      ),
    ).toThrow(/Cannot specify both --patroni-urls and --patroni-url/);
  });

  it("omits raw YAML snippets from parse errors so camelCase secrets never leak (M1)", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-yaml-secret-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "config.yaml");
      writeFileSync(
        cfgPath,
        "patroniAuthToken: super-secret-camel-token\nport: [unclosed\n",
        "utf8",
      );
      let message = "";
      try {
        loadConfigFile(cfgPath);
      } catch (err: unknown) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("Failed to parse config file");
      expect(message).not.toContain("super-secret-camel-token");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves config-file ssl and pgbouncerSsl when POSTGRES_URL or PGBOUNCER_URL is set (M2)", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-tls-layer-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({ ssl: true, pgbouncerSsl: true }),
        "utf8",
      );
      const env = {
        POSTGRES_URL: "postgres://u:p@db.internal:5432/appdb",
        PGBOUNCER_URL: "postgres://u:p@pb.internal:6432/pgbouncer",
      };
      const merged = resolveCliOptionsWithConfigFile(
        { config: cfgPath },
        () => false,
        env,
      );
      expect(merged.ssl).toBe(true);
      expect(merged.pgbouncerSsl).toBe(true);
      const dbCfg = buildDatabaseConfig(merged, env);
      expect(dbCfg.host).toBe("db.internal");
      expect(dbCfg.options).toEqual({ ssl: true });
      const pbCfg = buildPgBouncerConfig(merged, env);
      expect(pbCfg?.host).toBe("pb.internal");
      expect(pbCfg?.ssl).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects blank --host, --user, and --database eagerly even when --postgres URL is set (L-1)", () => {
    const url = "postgres://u:p@db.internal:5432/appdb";
    expect(() => buildDatabaseConfig({ postgres: url, host: "   " }, {})).toThrow(
      /Invalid --host: must be a non-empty value/,
    );
    expect(() => buildDatabaseConfig({ postgres: url, user: "" }, {})).toThrow(
      /Invalid --user: must be a non-empty value/,
    );
    expect(() =>
      buildDatabaseConfig({ postgres: url, database: "  " }, {}),
    ).toThrow(/Invalid --database: must be a non-empty value/);
  });

  it("keeps heavy auth, yaml, and config-file imports lazy in CLI entrypoints (AG1)", () => {
    const cliSource = readFileSync(
      join(process.cwd(), "src", "cli.ts"),
      "utf8",
    );
    const configSource = readFileSync(
      join(process.cwd(), "src", "cli", "config.ts"),
      "utf8",
    );
    const serverSource = readFileSync(
      join(process.cwd(), "src", "cli", "server.ts"),
      "utf8",
    );
    expect(cliSource).not.toMatch(/^\s*import\b[^;]*from\s+["']\.\/cli\/config-file\.js["']/m);
    expect(cliSource).not.toMatch(/^\s*import\b[^;]*from\s+["']\.\/cli\/config-dump\.js["']/m);
    expect(cliSource).not.toMatch(/^\s*import\b[^;]*from\s+["'](?:yaml|jose)["']/m);
    expect(configSource).not.toMatch(/^\s*import\b[^;]*from\s+["']\.\.\/auth\/index\.js["']/m);
    expect(configSource).not.toMatch(/^\s*import\b[^;]*from\s+["'](?:yaml|jose)["']/m);
    expect(serverSource).not.toMatch(/^\s*(?:import|export)\b(?!\s+type\b)[^;]*from\s+["']\.\/http-server-helpers\.js["']/m);
    expect(serverSource).not.toMatch(/^\s*(?:import|export)\b(?!\s+type\b)[^;]*from\s+["']\.\.\/(?:auth|transports\/http)\/index\.js["']/m);
  });

  it("preserves explicit empty password env vars over config-file passwords", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-empty-pw-env-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          password: "file-db-password",
          pgbouncerPassword: "file-pgb-password",
          patroniPassword: "file-pat-password",
        }),
        "utf8",
      );
      const resolved = resolveCliOptionsWithConfigFile(
        { config: cfgPath },
        () => false,
        {
          PGPASSWORD: "",
          PGBOUNCER_PASSWORD: "",
          PATRONI_PASSWORD: "",
        },
      );
      expect(resolved["password"]).toBeUndefined();
      expect(resolved["pgbouncerPassword"]).toBeUndefined();
      expect(resolved["patroniPassword"]).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates OAuth resourceUri scheme, credentials, and forbidden chars (L2)", async () => {
    const base = {
      oauthEnabled: true,
      oauthIssuer: "https://auth.example.com",
      oauthAudience: "postgres-mcp",
      oauthJwksUri: "https://auth.example.com/jwks",
    };
    const forbiddenCharRe =
      /forbidden quote, backslash, control, whitespace, or non-ASCII characters/;
    const valid = await buildOAuthConfig(
      { ...base, oauthResourceUri: "https://api.example.com/mcp" },
      {},
    );
    expect(valid?.resourceUri).toBe("https://api.example.com/mcp");
    const validHttp = await buildOAuthConfig(
      { ...base, oauthResourceUri: "http://localhost:3000/mcp" },
      {},
    );
    expect(validHttp?.resourceUri).toBe("http://localhost:3000/mcp");
    const validBounds = await buildOAuthConfig(
      { ...base, oauthResourceUri: "https://api.example.com/!~ok" },
      {},
    );
    expect(validBounds?.resourceUri).toBe("https://api.example.com/!~ok");

    await expect(
      buildOAuthConfig({ ...base, oauthResourceUri: "ftp://api.example.com" }, {}),
    ).rejects.toThrow(/scheme must be http: or https:/);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://user:secret@api.example.com/mcp" },
        {},
      ),
    ).rejects.toThrow(/embedded URL credentials/);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: 'https://api.example.com/mcp"injected' },
        {},
      ),
    ).rejects.toThrow(forbiddenCharRe);
    await expect(
      buildOAuthConfig({ ...base, oauthResourceUri: "not-a-uri" }, {}),
    ).rejects.toThrow(/valid absolute http:\/\/ or https:\/\/ URI/);
    await expect(
      buildOAuthConfig(base, { OAUTH_RESOURCE_URI: "https://evil.example.com/\r\nX: 1" }),
    ).rejects.toThrow(/OAUTH_RESOURCE_URI/);
    const trimmed = await buildOAuthConfig(
      { ...base, oauthResourceUri: "  https://api.example.com/mcp  " },
      {},
    );
    expect(trimmed?.resourceUri).toBe("https://api.example.com/mcp");
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://api.example.com/mcp\\bad" },
        {},
      ),
    ).rejects.toThrow(forbiddenCharRe);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://api.example.com/mcp\x9b" },
        {},
      ),
    ).rejects.toThrow(forbiddenCharRe);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://api.example.com/mcp\x7f" },
        {},
      ),
    ).rejects.toThrow(forbiddenCharRe);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://api.example.com/a b" },
        {},
      ),
    ).rejects.toThrow(forbiddenCharRe);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://api.example.com/caf\u00e9" },
        {},
      ),
    ).rejects.toThrow(forbiddenCharRe);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://api.example.com/mcp\u2028bad" },
        {},
      ),
    ).rejects.toThrow(forbiddenCharRe);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://api.example.com/mcp\u2028" },
        {},
      ),
    ).rejects.toThrow(forbiddenCharRe);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://api.example.com/mcp\r\n" },
        {},
      ),
    ).rejects.toThrow(forbiddenCharRe);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://api.example.com/mcp#frag" },
        {},
      ),
    ).rejects.toThrow(/URL fragments are not allowed/);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: "https://api.example.com/mcp#" },
        {},
      ),
    ).rejects.toThrow(/URL fragments are not allowed/);
    await expect(
      buildOAuthConfig(base, {
        OAUTH_RESOURCE_URI: "https://api.example.com/mcp\u2028",
      }),
    ).rejects.toThrow(forbiddenCharRe);
    await expect(
      buildOAuthConfig(base, {
        OAUTH_RESOURCE_URI: "https://api.example.com/mcp\r\n",
      }),
    ).rejects.toThrow(forbiddenCharRe);
    const exactMaxUri = `https://api.example.com/${"a".repeat(2048 - "https://api.example.com/".length)}`;
    const exactMax = await buildOAuthConfig(
      { ...base, oauthResourceUri: exactMaxUri },
      {},
    );
    expect(exactMax?.resourceUri).toBe(exactMaxUri);
    await expect(
      buildOAuthConfig(
        { ...base, oauthResourceUri: `${exactMaxUri}a` },
        {},
      ),
    ).rejects.toThrow(/exceeds maximum length/);
  });

  it("wires --trust-proxy-hops and TRUST_PROXY_HOPS with bounds 1..100 across CLI, config file, dump, and HTTP (L3)", () => {
    expect(resolveTrustProxyHopsOption(undefined, {})).toBeUndefined();
    expect(resolveTrustProxyHopsOption(undefined, { TRUST_PROXY_HOPS: "2" })).toBe(2);
    expect(resolveTrustProxyHopsOption(3, { TRUST_PROXY_HOPS: "2" })).toBe(3);
    expect(() => resolveTrustProxyHopsOption(0, {})).toThrow(/--trust-proxy-hops/);
    expect(() => resolveTrustProxyHopsOption(101, {})).toThrow(/--trust-proxy-hops/);
    expect(() =>
      resolveTrustProxyHopsOption(undefined, { TRUST_PROXY_HOPS: "abc" }),
    ).toThrow(/TRUST_PROXY_HOPS/);

    const httpCfg = buildHttpTransportConfig(
      3000,
      "127.0.0.1",
      undefined,
      { trustProxy: true, trustProxyHops: 2 },
      undefined,
      undefined,
      {},
    );
    expect(httpCfg.trustProxy).toBe(true);
    expect(httpCfg.trustProxyHops).toBe(2);

    const dump = buildRedactedConfigDump({}, { TRUST_PROXY_HOPS: "4" });
    expect((dump["server"] as Record<string, unknown>)["trustProxyHops"]).toBe(4);

    const parsed = parseArgs(["node", "cli", "--trust-proxy-hops", "3"], {});
    expect(parsed.trustProxyHops).toBe(3);
    expect(() => parseArgs(["node", "cli", "--trust-proxy-hops", "0"], {})).toThrow();
    expect(() => parseArgs(["node", "cli", "--trust-proxy-hops", "101"], {})).toThrow();

    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-trust-hops-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(cfgPath, JSON.stringify({ trustProxyHops: 2 }), "utf8");
      const fromFile = resolveCliOptionsWithConfigFile({ config: cfgPath }, () => false, {});
      expect(fromFile["trustProxyHops"]).toBe(2);

      const shadowedByEnv = resolveCliOptionsWithConfigFile(
        { config: cfgPath },
        () => false,
        { TRUST_PROXY_HOPS: "5" },
      );
      expect(shadowedByEnv["trustProxyHops"]).toBeUndefined();

      writeFileSync(cfgPath, JSON.stringify({ trustProxyHops: 0 }), "utf8");
      expect(() =>
        resolveCliOptionsWithConfigFile({ config: cfgPath }, () => false, {}),
      ).toThrow(/trustProxyHops/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates oauthResourceUri in buildRedactedConfigDump regardless of oauthEnabled (M1)", () => {
    expect(() =>
      buildRedactedConfigDump(
        {
          oauthEnabled: false,
          oauthResourceUri: "https://user:secret@api.example.com/mcp",
        },
        {},
      ),
    ).toThrow(/embedded URL credentials/);

    expect(() =>
      buildRedactedConfigDump(
        {
          oauthEnabled: true,
          oauthIssuer: "https://auth.example.com",
          oauthAudience: "postgres-mcp",
          oauthJwksUri: "https://auth.example.com/jwks",
          oauthResourceUri: "https://user:secret@api.example.com/mcp",
        },
        {},
      ),
    ).toThrow(/embedded URL credentials/);

    expect(() =>
      buildRedactedConfigDump(
        {
          oauthEnabled: true,
          oauthIssuer: "https://auth.example.com",
          oauthAudience: "postgres-mcp",
          oauthJwksUri: "https://auth.example.com/jwks",
          oauthResourceUri: "javascript:alert(1)",
        },
        {},
      ),
    ).toThrow(/scheme must be http: or https:/);

    const dump = buildRedactedConfigDump(
      {
        oauthEnabled: true,
        oauthIssuer: "https://auth.example.com",
        oauthAudience: "postgres-mcp",
        oauthJwksUri: "https://auth.example.com/jwks",
        oauthResourceUri: "https://api.example.com/mcp",
      },
      {},
    );
    expect((dump["oauth"] as Record<string, unknown>)["resourceUri"]).toBe(
      "https://api.example.com/mcp",
    );
  });

  it("does not drop config-file postgres/pgbouncer URL on empty password env vars (M2)", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-empty-pw-url-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          postgres: "postgres://app:pw@prod-db:5432/appdb",
          pgbouncer: "postgres://pool:pw@pooler:6432/pgbouncer",
        }),
        "utf8",
      );
      const resolved = resolveCliOptionsWithConfigFile(
        { config: cfgPath },
        () => false,
        {
          PGPASSWORD: "",
          PGBOUNCER_PASSWORD: "",
        },
      );
      expect(resolved["postgres"]).toBe("postgres://app:pw@prod-db:5432/appdb");
      expect(resolved["pgbouncer"]).toBe("postgres://pool:pw@pooler:6432/pgbouncer");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects combining --postgres with individual connection flags while allowing --ssl and --pool-max (M3)", () => {
    const url = "postgres://u:p@host1:5432/db1";
    for (const conflict of [
      { host: "host2" },
      { pgPort: 5433 },
      { user: "other" },
      { password: "secret" },
      { database: "db2" },
    ]) {
      expect(() => buildDatabaseConfig({ postgres: url, ...conflict }, {})).toThrow(
        /Cannot combine --postgres/,
      );
    }
    const allowed = buildDatabaseConfig(
      { postgres: url, ssl: true, poolMax: 10 },
      {},
    );
    expect(allowed.host).toBe("host1");
    expect(allowed.options?.ssl).toBe(true);
    expect(allowed.pool?.max).toBe(10);
  });

  it("rejects empty allowedIoRoots array in config files (L2)", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-empty-io-roots-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(cfgPath, JSON.stringify({ allowedIoRoots: [] }), "utf8");
      expect(() =>
        resolveCliOptionsWithConfigFile({ config: cfgPath }, () => false, {}),
      ).toThrow(/allowedIoRoots/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts issuer/jwksUri userinfo and validates OAUTH_RESOURCE_URI env in --dump-config", () => {
    const dump = buildRedactedConfigDump(
      {
        oauthIssuer: "https://admin:s3cr3t@auth.example.com/issuer",
        oauthJwksUri: "https://client:tok@auth.example.com/jwks",
      },
      {},
    );
    const oauth = dump["oauth"] as Record<string, unknown>;
    expect(oauth["issuer"]).toBe("https://auth.example.com/issuer");
    expect(oauth["jwksUri"]).toBe("https://auth.example.com/jwks");
    expect(JSON.stringify(dump)).not.toContain("s3cr3t");
    expect(JSON.stringify(dump)).not.toContain("tok@");

    expect(() =>
      buildRedactedConfigDump(
        {},
        { OAUTH_RESOURCE_URI: "https://user:secret@api.example.com/mcp" },
      ),
    ).toThrow(/embedded URL credentials/);
  });

  it("rejects blank or relative entries mixed into allowedIoRoots", () => {
    expect(() =>
      resolveHttpBindAndIoConfig(
        { allowedIoRoots: [tmpdir(), "relative/dir"] },
        {},
      ),
    ).toThrow(/absolute directory path/);
    expect(() =>
      resolveHttpBindAndIoConfig({ allowedIoRoots: [tmpdir(), "   "] }, {}),
    ).toThrow(/absolute directory path/);
  });

  it("validates explicit ecosystem ports and timeouts even when unconfigured", () => {
    expect(() => buildPgBouncerConfig({ pgbouncerPort: 99999 }, {})).toThrow(
      /--pgbouncer-port/,
    );
    expect(() => buildPgBouncerConfig({ pgbouncerTimeout: 10 }, {})).toThrow(
      /--pgbouncer-timeout/,
    );
    expect(() => buildPatroniConfig({ patroniTimeout: 10 }, {})).toThrow(
      /--patroni-timeout/,
    );
    expect(() =>
      buildPgBackRestConfig({ pgbackrestTimeout: 10 }, {}),
    ).toThrow(/--pgbackrest-timeout/);
  });

  it("drains activeSessionServers, flushes backupManager, and closes metrics before systemDb on rollback", async () => {
    const order: string[] = [];
    const sessionStop = vi.fn(async () => {
      order.push("sessionServer.stop");
    });
    const backupFlush = vi.fn(async () => {
      order.push("backupManager.flush");
    });
    const systemDbClose = vi.fn(() => {
      order.push("systemDb.close");
    });
    const metricsSpy = vi.spyOn(metrics, "close").mockImplementation(() => {
      order.push("metrics.close");
    });
    const activeSessionServers = new Set([
      { stop: sessionStop } as unknown as Parameters<
        typeof runHttpStartupRollback
      >[0]["activeSessionServers"] extends Set<infer T> | undefined
        ? T
        : never,
    ]);
    try {
      await runHttpStartupRollback({
        activeSessionServers,
        adapter: {
          setAuditLogger: vi.fn(),
          setAuditInterceptor: vi.fn(),
          setBackupManager: vi.fn(),
          setSchemaChangeListener: vi.fn(),
        } as unknown as Parameters<typeof runHttpStartupRollback>[0]["adapter"],
        auditLogger: null,
        backupManager: { flush: backupFlush } as unknown as Parameters<
          typeof runHttpStartupRollback
        >[0]["backupManager"],
        systemDb: { close: systemDbClose },
        systemDbInitPromise: null,
        stopHealthPoller: null,
        sharedSubscriptionManager: null,
      });
      expect(sessionStop).toHaveBeenCalledOnce();
      expect(backupFlush).toHaveBeenCalledOnce();
      expect(activeSessionServers.size).toBe(0);
      expect(order).toEqual([
        "sessionServer.stop",
        "backupManager.flush",
        "metrics.close",
        "systemDb.close",
      ]);
    } finally {
      metricsSpy.mockRestore();
    }
  });

  it("validates oauthResourceUri parity in test-only parseArgs helper", () => {
    expect(() =>
      parseArgs(
        ["--oauth-enabled", "--oauth-resource-uri", "javascript:alert(1)"],
        {},
      ),
    ).toThrow(/--oauth-resource-uri/);
    expect(() =>
      parseArgs(
        [
          "--oauth-enabled",
          "--oauth-resource-uri",
          "https://user:pass@api.example.com/mcp",
        ],
        {},
      ),
    ).toThrow(/--oauth-resource-uri/);
    expect(() =>
      parseArgs(
        [
          "--oauth-enabled",
          "--oauth-resource-uri",
          "https://api.example.com/mcp\r\n",
        ],
        {},
      ),
    ).toThrow(/--oauth-resource-uri/);
    expect(() =>
      parseArgs(["--oauth-enabled"], {
        OAUTH_RESOURCE_URI: "https://api.example.com/mcp\r\n",
      }),
    ).toThrow(/OAUTH_RESOURCE_URI/);

    const valid = parseArgs(
      [
        "--oauth-enabled",
        "--oauth-resource-uri",
        "  https://api.example.com/mcp  ",
      ],
      {},
    );
    expect(valid.oauth?.resourceUri).toBe("https://api.example.com/mcp");
  });

  it("cites MCP_CONFIG_FILE when env config path contains a null byte", () => {
    expect(() =>
      resolveCliOptionsWithConfigFile({}, () => false, {
        MCP_CONFIG_FILE: "/tmp/bad\x00config.json",
      }),
    ).toThrow(/Invalid MCP_CONFIG_FILE file path/);
  });

  it("validates oauthResourceUri in buildOAuthConfig even when OAuth is disabled", async () => {
    await expect(
      buildOAuthConfig(
        {
          oauthEnabled: false,
          oauthResourceUri: "javascript:alert(1)",
        },
        {},
      ),
    ).rejects.toThrow(/--oauth-resource-uri/);
    await expect(
      buildOAuthConfig(
        { oauthEnabled: false },
        { OAUTH_RESOURCE_URI: "https://api.example.com/mcp\r\n" },
      ),
    ).rejects.toThrow(/OAUTH_RESOURCE_URI/);
    expect(() =>
      parseArgs(["--oauth-resource-uri", "javascript:alert(1)"], {}),
    ).toThrow(/--oauth-resource-uri/);
    expect(() =>
      parseArgs([], { OAUTH_RESOURCE_URI: "https://api.example.com/mcp\r\n" }),
    ).toThrow(/OAUTH_RESOURCE_URI/);
  });

  it("preserves config-file serverHost under stdio when HOST/MCP_HOST env is set (L1)", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-stdio-host-${randomUUID()}-`));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(cfgPath, JSON.stringify({ serverHost: "::1" }), "utf8");
      const resolvedStdio = resolveCliOptionsWithConfigFile(
        { config: cfgPath },
        () => false,
        { HOST: "0.0.0.0", MCP_HOST: "0.0.0.0" },
      );
      expect(resolvedStdio.serverHost).toBe("::1");

      const resolvedHttpCli = resolveCliOptionsWithConfigFile(
        { config: cfgPath, transport: " http " },
        (opt) => opt === "transport",
        { HOST: "0.0.0.0" },
      );
      expect(resolvedHttpCli.serverHost).toBeUndefined();

      const resolvedHttpEnv = resolveCliOptionsWithConfigFile(
        { config: cfgPath },
        () => false,
        { MCP_TRANSPORT: "http", MCP_HOST: "0.0.0.0" },
      );
      expect(resolvedHttpEnv.serverHost).toBeUndefined();

      writeFileSync(
        cfgPath,
        JSON.stringify({ transport: "http", serverHost: "::1" }),
        "utf8",
      );
      const resolvedHttpFile = resolveCliOptionsWithConfigFile(
        { config: cfgPath },
        () => false,
        { HOST: "0.0.0.0" },
      );
      expect(resolvedHttpFile.serverHost).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates malformed ecosystem env vars fail-closed even when unconfigured", () => {
    expect(buildPgBouncerConfig({}, {})).toBeUndefined();
    expect(buildPatroniConfig({}, {})).toBeUndefined();
    expect(buildPgBackRestConfig({}, {})).toBeUndefined();

    expect(
      buildPgBouncerConfig({}, {
        PGBOUNCER_PORT: " ",
        PGBOUNCER_TIMEOUT_MS: "",
        PGBOUNCER_SSL: "",
      }),
    ).toBeUndefined();
    expect(
      buildPatroniConfig({}, {
        PATRONI_TIMEOUT_MS: "",
        PATRONI_ALLOW_HTTP: " ",
        PATRONI_ALLOW_PRIVATE_IPS: "",
      }),
    ).toBeUndefined();
    expect(
      buildPgBackRestConfig({}, {
        PGBACKREST_TIMEOUT_MS: "",
        ALLOW_PGBACKREST_RESTORE: " ",
      }),
    ).toBeUndefined();

    expect(() =>
      buildPgBouncerConfig({}, { PGBOUNCER_PORT: "99999" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildPgBouncerConfig({}, { PGBOUNCER_TIMEOUT_MS: "abc" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildPgBouncerConfig({}, { PGBOUNCER_SSL: "not-a-bool" }),
    ).toThrow(ValidationError);

    expect(() =>
      buildPatroniConfig({}, { PATRONI_TIMEOUT_MS: "abc" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildPatroniConfig({}, { PATRONI_ALLOW_HTTP: "yes" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildPatroniConfig({}, { PATRONI_ALLOW_PRIVATE_IPS: "maybe" }),
    ).toThrow(ValidationError);

    expect(() =>
      buildPgBackRestConfig({}, { PGBACKREST_TIMEOUT_MS: "50" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildPgBackRestConfig({}, { ALLOW_PGBACKREST_RESTORE: "yes" }),
    ).toThrow(ValidationError);
  });

  it("rejects control characters and oversized raw paths in pgBackRest CLI and env inputs", () => {
    const oversized = "a".repeat(4097);
    expect(() =>
      buildPgBackRestConfig({ pgbackrestPath: "/usr/bin/pgbackrest\x00evil" }, {}),
    ).toThrow(ValidationError);
    expect(() =>
      buildPgBackRestConfig({ pgbackrestConfig: "/etc/pgbackrest.conf\n" }, {}),
    ).toThrow(ValidationError);
    expect(() =>
      buildPgBackRestConfig({ pgbackrestRepoPath: oversized }, {}),
    ).toThrow(ValidationError);

    expect(() =>
      buildPgBackRestConfig({}, { PGBACKREST_PATH: "\n/usr/bin/pgbackrest" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildPgBackRestConfig({}, { PGBACKREST_CONFIG: "/etc/pgbackrest.conf\r" }),
    ).toThrow(ValidationError);
    expect(() =>
      buildPgBackRestConfig({}, { PGBACKREST_REPO_PATH: oversized }),
    ).toThrow(ValidationError);
  });

  it("rejects control characters in Patroni TLS paths even when loadTlsFiles is false", () => {
    for (const loadTlsFiles of [true, false]) {
      expect(() =>
        buildPatroniConfig(
          {
            patroniUrl: "https://patroni.internal:8008",
            patroniTlsCa: "\n/path/to/ca.pem\r",
          },
          {},
          loadTlsFiles,
        ),
      ).toThrow(ValidationError);
      expect(() =>
        buildPatroniConfig(
          {
            patroniUrl: "https://patroni.internal:8008",
            patroniTlsCert: "/path/to/cert.pem\x00",
          },
          {},
          loadTlsFiles,
        ),
      ).toThrow(ValidationError);
      expect(() =>
        buildPatroniConfig(
          {
            patroniUrl: "https://patroni.internal:8008",
            patroniTlsKey: "a".repeat(4097),
          },
          {},
          loadTlsFiles,
        ),
      ).toThrow(ValidationError);
      expect(() =>
        buildPatroniConfig(
          { patroniUrl: "https://patroni.internal:8008" },
          { PATRONI_TLS_CA_FILE: "\n/path/to/ca.pem\r" },
          loadTlsFiles,
        ),
      ).toThrow(ValidationError);
      expect(() =>
        buildPatroniConfig(
          { patroniUrl: "https://patroni.internal:8008" },
          { PATRONI_TLS_CERT_FILE: "\r/path/to/cert.pem" },
          loadTlsFiles,
        ),
      ).toThrow(ValidationError);
      expect(() =>
        buildPatroniConfig(
          { patroniUrl: "https://patroni.internal:8008" },
          { PATRONI_TLS_KEY_FILE: "/path/to/key.pem\n" },
          loadTlsFiles,
        ),
      ).toThrow(ValidationError);
    }
  });

  it("preserves raw path strings in ConfigFileSchema so downstream validators reject CTLs", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-raw-paths-${randomUUID()}-`));
    const cfgPath = join(dir, "config.json");
    try {
      writeFileSync(
        cfgPath,
        JSON.stringify({
          auditLog: "\n/tmp/audit.jsonl\r",
          patroniTlsCa: "\n/tmp/ca.pem\r",
          pgbackrestPath: "/usr/bin/pgbackrest\n",
        }),
        "utf8",
      );
      const loaded = loadConfigFile(cfgPath);
      expect(loaded.auditLog).toBe("\n/tmp/audit.jsonl\r");
      expect(loaded.patroniTlsCa).toBe("\n/tmp/ca.pem\r");
      expect(loaded.pgbackrestPath).toBe("/usr/bin/pgbackrest\n");
      expect(() => buildAuditConfigFromOptions(loaded, {})).toThrow(
        ValidationError,
      );
      expect(() => buildPatroniConfig(loaded, {}, false)).toThrow(
        ValidationError,
      );
      expect(() => buildPgBackRestConfig(loaded, {})).toThrow(ValidationError);

      writeFileSync(cfgPath, JSON.stringify({ auditLog: "   " }), "utf8");
      expect(() => loadConfigFile(cfgPath)).toThrow(ConfigurationError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects port 0 in Patroni URLs", () => {
    expect(() =>
      buildPatroniConfig({ patroniUrl: "https://patroni.internal:0" }, {}),
    ).toThrow(ValidationError);
    expect(() =>
      buildPatroniConfig(
        { patroniUrls: "https://patroni1.internal:8008,https://patroni2.internal:0" },
        {},
      ),
    ).toThrow(ValidationError);
  });

  it("preserves raw path flags in parseArgs so downstream validators reject control chars (L1)", () => {
    expect(() =>
      parseArgs([
        "--patroni-url",
        "https://patroni.internal:8008",
        "--patroni-tls-ca",
        "\n/etc/ca.pem",
      ]),
    ).toThrow(ValidationError);

    const parsedAudit = parseArgs(["--audit-log", "\n/tmp/audit.jsonl"]);
    expect(parsedAudit.auditLogPath).toBe("\n/tmp/audit.jsonl");
    expect(() =>
      buildAuditConfigFromOptions({ auditLog: parsedAudit.auditLogPath }, {}),
    ).toThrow(ValidationError);
  });

  it("preserves raw allowedIoRoots in ConfigFileSchema and rejects CTLs in parseAllowedIoRoots (L2/L3)", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-io-raw-${randomUUID()}-`));
    const cfgPath = join(dir, "config.json");
    try {
      writeFileSync(
        cfgPath,
        JSON.stringify({ allowedIoRoots: ["\u2028/tmp/safe\n"] }),
        "utf8",
      );
      const loaded = loadConfigFile(cfgPath);
      expect(loaded.allowedIoRoots).toEqual(["\u2028/tmp/safe\n"]);
      expect(() =>
        parseAllowedIoRoots(JSON.stringify(loaded.allowedIoRoots)),
      ).toThrow(ConfigurationError);

      writeFileSync(
        cfgPath,
        JSON.stringify({ allowedIoRoots: "\n/tmp/safe\r" }),
        "utf8",
      );
      const loadedStr = loadConfigFile(cfgPath);
      expect(loadedStr.allowedIoRoots).toBe("\n/tmp/safe\r");
      expect(() =>
        parseAllowedIoRoots(loadedStr.allowedIoRoots as string),
      ).toThrow(ConfigurationError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(() => parseAllowedIoRoots("\n/tmp/root\r")).toThrow(ConfigurationError);
    expect(() => parseArgs(["--allowed-io-roots", "\n/tmp/root\r"])).toThrow(
      ConfigurationError,
    );
    expect(() => parseAllowedIoRoots("/tmp/root\x1b[31m")).toThrow(
      ConfigurationError,
    );
    expect(() => parseAllowedIoRoots("/tmp/root\u202e")).toThrow(
      ConfigurationError,
    );
    expect(() => parseAllowedIoRoots(`/${"a".repeat(4097)}`)).toThrow(
      ConfigurationError,
    );
    expect(() =>
      parseAllowedIoRoots(JSON.stringify(["/tmp/root\x1b[31m"])),
    ).toThrow(ConfigurationError);
    expect(() =>
      parseAllowedIoRoots(JSON.stringify([`/${"a".repeat(4097)}`])),
    ).toThrow(ConfigurationError);
    expect(() =>
      resolveHttpBindAndIoConfig({ allowedIoRoots: ["/tmp/root\x1b[31m"] }, {}),
    ).toThrow(ConfigurationError);
    expect(() =>
      resolveHttpBindAndIoConfig({ allowedIoRoots: [`/${"a".repeat(4097)}`] }, {}),
    ).toThrow(ConfigurationError);
  });

  it("rejects unauthenticated non-loopback stdio metrics bind in validateStartupOptions (L4)", async () => {
    await expect(
      validateStartupOptions(
        {
          transport: "stdio",
          metricsExport: "prometheus",
          serverHost: "0.0.0.0",
        },
        {},
      ),
    ).rejects.toThrow(/Refusing to bind unauthenticated HTTP server/i);

    const loopbackResult = await validateStartupOptions(
      {
        transport: "stdio",
        metricsExport: "prometheus",
        serverHost: "127.0.0.1",
      },
      {},
    );
    expect(loopbackResult.transport).toBe("stdio");

    const authedResult = await validateStartupOptions(
      {
        transport: "stdio",
        metricsExport: "prometheus",
        serverHost: "0.0.0.0",
        authToken: "secret-metrics-token",
      },
      {},
    );
    expect(authedResult.transport).toBe("stdio");

    const optedInResult = await validateStartupOptions(
      {
        transport: "stdio",
        metricsExport: "prometheus",
        serverHost: "0.0.0.0",
        allowUnauthenticatedNetwork: true,
      },
      {},
    );
    expect(optedInResult.transport).toBe("stdio");

    await expect(
      validateStartupOptions(
        {
          transport: "stdio",
          metricsExport: "prometheus",
          serverHost: "0.0.0.0",
          allowUnauthenticatedNetwork: false,
        },
        { MCP_ALLOW_UNAUTHENTICATED_NETWORK: "true" },
      ),
    ).rejects.toThrow(/Refusing to bind unauthenticated HTTP server/i);
  });

  it("forwards allowUnauthenticatedNetwork in startStdioMetricsServer and overrides env", async () => {
    const prevUnauth = process.env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"];
    process.env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"] = "true";
    try {
      expect(() =>
        startStdioMetricsServer({
          port: 0,
          host: "0.0.0.0",
          allowUnauthenticatedNetwork: false,
        }),
      ).toThrow(/Refusing to bind unauthenticated HTTP server/i);
    } finally {
      if (prevUnauth === undefined) {
        delete process.env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"];
      } else {
        process.env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"] = prevUnauth;
      }
    }

    const server = startStdioMetricsServer({
      port: 0,
      host: "0.0.0.0",
      allowUnauthenticatedNetwork: true,
    });
    try {
      expect(server).toBeDefined();
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});

describe("CLI Hardening: Env URL Deactivation & Shutdown Hook Teardown", () => {
  it("preserves config-file PostgreSQL fields when an explicit CLI field deactivates POSTGRES_URL", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-cfg-l1-${randomUUID()}-`));
    const cfgPath = join(dir, "config.json");
    try {
      writeFileSync(
        cfgPath,
        JSON.stringify({
          host: "cfg-host",
          pgPort: 5433,
          user: "cfg-user",
          database: "cfg-db",
        }),
        "utf8",
      );
      const explicitKeys = new Set(["config", "host"]);
      const merged = resolveCliOptionsWithConfigFile(
        { config: cfgPath, host: "cli-host" },
        (opt) => explicitKeys.has(opt),
        {
          POSTGRES_URL: "postgres://env-user:env-pass@env-host:5434/env-db",
        },
      );
      expect(merged.host).toBe("cli-host");
      expect(merged.pgPort).toBe(5433);
      expect(merged.user).toBe("cfg-user");
      expect(merged.database).toBe("cfg-db");

      const withEnvPort = resolveCliOptionsWithConfigFile(
        { config: cfgPath, host: "cli-host" },
        (opt) => explicitKeys.has(opt),
        {
          POSTGRES_URL: "postgres://env-user:env-pass@env-host:5434/env-db",
          PGPORT: "5435",
        },
      );
      expect(withEnvPort.host).toBe("cli-host");
      expect(withEnvPort.pgPort).toBeUndefined();
      expect(withEnvPort.user).toBe("cfg-user");
      expect(withEnvPort.database).toBe("cfg-db");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves config-file PgBouncer fields when an explicit CLI field deactivates PGBOUNCER_URL", () => {
    const dir = mkdtempSync(join(tmpdir(), `pg-mcp-pgb-l1-${randomUUID()}-`));
    const cfgPath = join(dir, "config.json");
    try {
      writeFileSync(
        cfgPath,
        JSON.stringify({
          pgbouncerHost: "cfg-pgb",
          pgbouncerPort: 6433,
          pgbouncerUser: "cfg-pgb-user",
        }),
        "utf8",
      );
      const explicitKeys = new Set(["config", "pgbouncerHost"]);
      const merged = resolveCliOptionsWithConfigFile(
        { config: cfgPath, pgbouncerHost: "cli-pgb" },
        (opt) => explicitKeys.has(opt),
        {
          PGBOUNCER_URL: "postgres://env@env-pgb:6434/pgbouncer",
        },
      );
      expect(merged.pgbouncerHost).toBe("cli-pgb");
      expect(merged.pgbouncerPort).toBe(6433);
      expect(merged.pgbouncerUser).toBe("cfg-pgb-user");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("continues HTTP teardown and exits with code 1 when adapter.setAuditLogger throws", async () => {
    const setAuditInterceptor = vi.fn();
    const setBackupManager = vi.fn();
    const setSchemaChangeListener = vi.fn();
    const disconnect = vi.fn().mockResolvedValue(undefined);
    const flush = vi.fn().mockResolvedValue(undefined);
    const closeAudit = vi.fn().mockResolvedValue(undefined);
    const httpStop = vi.fn().mockResolvedValue(undefined);
    const disposeSubs = vi.fn();

    let exitCode: number | undefined;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const unregister = registerHttpSignalShutdown(
      {
        httpTransport: { stop: httpStop } as never,
        activeSessionServers: new Set(),
        adapter: {
          setSchemaChangeListener,
          setAuditLogger: () => {
            throw new Error("audit hook detach failed");
          },
          setAuditInterceptor,
          setBackupManager,
          disconnect,
        } as never,
        auditLogger: { close: closeAudit } as never,
        backupManager: { flush } as never,
        systemDb: null,
        systemDbInitPromise: null,
        stopHealthPoller: null,
        sharedSubscriptionManager: { dispose: disposeSubs } as never,
      },
      (code) => {
        exitCode = code;
        resolveExit();
      },
    );

    try {
      process.emit("SIGTERM");
      await exitPromise;
      expect(setAuditInterceptor).toHaveBeenCalledWith(null);
      expect(setBackupManager).toHaveBeenCalledWith(null);
      expect(flush).toHaveBeenCalledTimes(1);
      expect(closeAudit).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(exitCode).toBe(1);
    } finally {
      unregister();
    }
  });

  it("continues HTTP startup rollback when adapter.setAuditLogger throws", async () => {
    const setAuditInterceptor = vi.fn();
    const setBackupManager = vi.fn();
    const setSchemaChangeListener = vi.fn();
    const flush = vi.fn().mockResolvedValue(undefined);
    const closeAudit = vi.fn().mockResolvedValue(undefined);
    const systemDbClose = vi.fn();

    await expect(
      runHttpStartupRollback(
        {
          activeSessionServers: new Set(),
          adapter: {
            setSchemaChangeListener,
            setAuditLogger: () => {
              throw new Error("audit hook detach failed");
            },
            setAuditInterceptor,
            setBackupManager,
          } as never,
          auditLogger: { close: closeAudit } as never,
          backupManager: { flush } as never,
          systemDb: { close: systemDbClose } as never,
          systemDbInitPromise: null,
          stopHealthPoller: null,
          sharedSubscriptionManager: { dispose: vi.fn() } as never,
        },
        "HTTP startup cleanup",
      ),
    ).resolves.toBeUndefined();

    expect(setAuditInterceptor).toHaveBeenCalledWith(null);
    expect(setBackupManager).toHaveBeenCalledWith(null);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(closeAudit).toHaveBeenCalledTimes(1);
    expect(systemDbClose).toHaveBeenCalledTimes(1);
  });

  it("rejects control-char-only and oversized whitespace MCP_CONFIG_FILE and --config before trimming", () => {
    for (const badEnvValue of ["\n", "\u2028", " ".repeat(4097)]) {
      expect(() =>
        resolveCliOptionsWithConfigFile({}, () => false, {
          MCP_CONFIG_FILE: badEnvValue,
        }),
      ).toThrow(ConfigurationError);
      expect(() =>
        resolveCliOptionsWithConfigFile({}, () => false, {
          MCP_CONFIG_FILE: badEnvValue,
        }),
      ).toThrow(/Invalid MCP_CONFIG_FILE file path/);
    }

    const baseOptions = { port: 3000 };
    expect(
      resolveCliOptionsWithConfigFile(baseOptions, () => false, {
        MCP_CONFIG_FILE: "   ",
      }),
    ).toBe(baseOptions);

    expect(() =>
      resolveCliOptionsWithConfigFile(
        { config: "\n" },
        (name) => name === "config",
        {},
      ),
    ).toThrow(ConfigurationError);
    expect(() =>
      resolveCliOptionsWithConfigFile(
        { config: "\n" },
        (name) => name === "config",
        {},
      ),
    ).toThrow(/contains control characters/);
  });

  it("fails closed in dist/cli.js subprocess for control-char-only and oversized whitespace MCP_CONFIG_FILE", () => {
    const cliPath = join(process.cwd(), "dist", "cli.js");
    for (const badEnvValue of ["\n", " ".repeat(4097)]) {
      const result = spawnSync(process.execPath, [cliPath, "--dump-config"], {
        env: {
          PATH: process.env["PATH"],
          SystemRoot: process.env["SystemRoot"],
          MCP_CONFIG_FILE: badEnvValue,
        },
        encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        "Configuration error: Invalid MCP_CONFIG_FILE file path:",
      );
    }
  }, 15_000);

  it("eagerly validates HTTP and security env vars in default stdio mode", async () => {
    const cases: Array<{ env: NodeJS.ProcessEnv; expected: RegExp }> = [
      {
        env: { MCP_ALLOW_UNAUTHENTICATED_NETWORK: "yes" },
        expected: /MCP_ALLOW_UNAUTHENTICATED_NETWORK/,
      },
      { env: { TRUST_PROXY: "yes" }, expected: /TRUST_PROXY/ },
      { env: { MCP_ENABLE_HSTS: "yes" }, expected: /MCP_ENABLE_HSTS/ },
      { env: { TRUST_PROXY_HOPS: "999" }, expected: /TRUST_PROXY_HOPS/ },
      { env: { OAUTH_ENABLED: "yes" }, expected: /OAUTH_ENABLED/ },
    ];
    for (const testCase of cases) {
      await expect(
        validateStartupOptions({ transport: "stdio" }, testCase.env),
      ).rejects.toThrow(testCase.expected);
    }
  });

  it("sanitizes ANSI escapes and inline credentials in Commander outputError", () => {
    const cliPath = join(process.cwd(), "dist", "cli.js");
    const result = spawnSync(
      process.execPath,
      [
        cliPath,
        "--bogus-\u001b[31m-postgres://admin:supersecret@db.internal:5432/prod",
      ],
      {
        env: {
          PATH: process.env["PATH"],
          SystemRoot: process.env["SystemRoot"],
        },
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("\u001b");
    expect(result.stderr).not.toContain("supersecret");
  });

  it("bypasses --log-level emergency for fatal startup configuration errors", () => {
    const cliPath = join(process.cwd(), "dist", "cli.js");
    const result = spawnSync(
      process.execPath,
      [cliPath, "--log-level", "emergency", "--transport", "invalid"],
      {
        env: {
          PATH: process.env["PATH"],
          SystemRoot: process.env["SystemRoot"],
        },
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Configuration error:");
  });
});
