/**
 * Phase 2 Unit Tests — Config File Support (`A2`), Redacted Config Dump (`A4`),
 * Runtime `pg_server_config` Tool (`A3`), and Workload `META_GROUPS` (§1 Row 19).
 */

import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  buildRedactedConfigDump,
  loadConfigFile,
  resolveCliOptionsWithConfigFile,
} from "../cli/config-file.js";
import { ConfigurationError } from "../types/index.js";
import { createServerConfigTool } from "../adapters/postgresql/tools/admin/server-config.js";
import { logger } from "../utils/logger.js";
import { runWithAuthContext } from "../auth/auth-context.js";
import { runInReadonlyContext } from "../codemode/readonly-context.js";
import { parseToolFilter } from "../filtering/tool-filter.js";

describe("A2 & A4: YAML/JSON Config File & Redacted Config Dump", () => {
  it("loads YAML and JSON config files and enforces CLI > env > file > defaults precedence", () => {
    const tempDir = mkdtempSync(join(tmpdir(), `pg-mcp-cfg-${randomUUID()}-`));
    try {
      const yamlPath = join(tempDir, "server.yaml");
      writeFileSync(
        yamlPath,
        [
          "host: yaml-db.internal",
          "pgPort: 5433",
          "user: yaml_user",
          "password: super_secret_password",
          "toolFilter: starter",
          "logLevel: warning",
          "port: 4100",
          "allowedIoRoots:",
          `  - ${JSON.stringify(tempDir)}`,
        ].join("\n"),
      );

      const loaded = loadConfigFile(yamlPath);
      expect(loaded.host).toBe("yaml-db.internal");
      expect(loaded.pgPort).toBe(5433);

      // CLI overrides env and file; env overrides file; file overrides defaults
      const merged = resolveCliOptionsWithConfigFile(
        {
          config: yamlPath,
          port: 4200, // explicit CLI flag
        },
        (name) => name === "config" || name === "port",
        {
          PGHOST: "env-db.internal", // env overrides file's yaml-db.internal
        },
      );

      expect(merged.port).toBe(4200); // CLI won
      expect(merged.host).toBeUndefined(); // Left undefined on options so buildDatabaseConfig reads PGHOST from env!
      expect(merged.pgPort).toBe(5433); // File won (no CLI or PGPORT env)
      expect(merged.toolFilter).toBe("starter"); // File won
      expect(merged.logLevel).toBe("warning"); // File won

      const dump = buildRedactedConfigDump(merged, {
        PGHOST: "env-db.internal",
        MCP_AUTH_TOKEN: "top-secret-bearer",
      });
      const dbDump = dump["database"] as Record<string, unknown>;
      const srvDump = dump["server"] as Record<string, unknown>;
      expect(dbDump["host"]).toBe("env-db.internal");
      expect(dbDump["port"]).toBe(5433);
      expect(dbDump["password"]).toBe("***REDACTED***");
      expect(srvDump["port"]).toBe(4200);
      expect(srvDump["authToken"]).toBe("***REDACTED***");
      expect(JSON.stringify(dump)).not.toContain("super_secret_password");
      expect(JSON.stringify(dump)).not.toContain("top-secret-bearer");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects unknown keys (.strict()) and unsupported extensions", () => {
    const tempDir = mkdtempSync(
      join(tmpdir(), `pg-mcp-cfg-bad-${randomUUID()}-`),
    );
    try {
      const badJson = join(tempDir, "bad.json");
      writeFileSync(badJson, JSON.stringify({ unknownKey: true }));
      expect(() => loadConfigFile(badJson)).toThrow(ConfigurationError);

      const badExt = join(tempDir, "bad.toml");
      writeFileSync(badExt, "port = 3000");
      expect(() => loadConfigFile(badExt)).toThrow(ConfigurationError);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("A3: pg_server_config Runtime Tool", () => {
  const ctx = { timestamp: new Date(), requestId: "req-cfg-1" };

  it("gets and updates runtime logLevel and enforces OAuth admin scope & readonly Code Mode block", async () => {
    const tool = createServerConfigTool();
    const initialLevel = logger.getLevel();
    try {
      const getRes = (await tool.handler({ action: "get" }, ctx)) as Record<
        string,
        unknown
      >;
      expect(getRes["success"]).toBe(true);
      expect(
        (getRes["config"] as Record<string, unknown>)["logLevel"],
      ).toBe(initialLevel);

      const setRes = (await tool.handler(
        { action: "set", setting: "logLevel", value: "warning" },
        ctx,
      )) as Record<string, unknown>;
      expect(setRes["success"]).toBe(true);
      expect(logger.getLevel()).toBe("warning");

      // Invalid level returns structured ValidationError
      const badRes = (await tool.handler(
        { action: "set", setting: "logLevel", value: "invalid_lvl" },
        ctx,
      )) as Record<string, unknown>;
      expect(badRes["success"]).toBe(false);
      expect(badRes["code"]).toBe("VALIDATION_ERROR");

      // Readonly Code Mode blocks set action
      const roRes = (await runInReadonlyContext(true, () =>
        tool.handler(
          { action: "set", setting: "logLevel", value: "debug" },
          ctx,
        ),
      )) as Record<string, unknown>;
      expect(roRes["success"]).toBe(false);

      // OAuth non-admin scope rejected
      const unauthRes = (await runWithAuthContext(
        {
          authenticated: true,
          scopes: ["read"],
          claims: { sub: "reader", scopes: ["read"], exp: 9999999999, iat: 1 },
        },
        () => tool.handler({ action: "get" }, ctx),
      )) as Record<string, unknown>;
      expect(unauthRes["success"]).toBe(false);
    } finally {
      logger.setLevel(initialLevel);
    }
  });

  it("supports negative and composite META_GROUPS in parseToolFilter", () => {
    const essential = parseToolFilter("essential");
    expect(essential.enabledTools.has("pg_read_query")).toBe(true);
    expect(essential.enabledTools.has("pg_transaction_begin")).toBe(true);
    expect(essential.enabledTools.has("pg_execute_code")).toBe(true);
    expect(essential.enabledTools.has("pg_vector_search")).toBe(false);

    const combined = parseToolFilter("essential,+ai-vector,-pg_write_query");
    expect(combined.enabledTools.has("pg_vector_search")).toBe(true);
    expect(combined.enabledTools.has("pg_write_query")).toBe(false);
  });
});
