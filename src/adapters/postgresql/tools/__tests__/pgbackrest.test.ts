/**
 * postgres-mcp - pgBackRest CLI Tools Unit Tests
 *
 * Tests all 10 pgBackRest tools, strict stanza/set/PITR validation,
 * unconfigured fail-closed errors, triple-gated pg_backrest_restore,
 * and readonly barrier enforcement.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getPgBackRestTools } from "../pgbackrest/index.js";
import {
  assertZeroExit,
  setPgBackRestExecutorForTesting,
} from "../pgbackrest/exec.js";
import { redactSensitiveValue } from "../../../../utils/log-sanitizer.js";
import { runInReadonlyContext } from "../../../../codemode/readonly-context.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  createMockPostgresAdapter,
  createMockRequestContext,
} from "../../../../__tests__/mocks/index.js";

function createConfiguredAdapter(allowRestore = false) {
  const mock = createMockPostgresAdapter();
  (mock as Record<string, unknown>).getEcosystemConfig = vi.fn(() => ({
    pgbackrest: {
      binPath: "pgbackrest",
      stanza: "main",
      timeoutMs: 30_000,
      allowRestore,
    },
  }));
  return mock as unknown as PostgresAdapter;
}

describe("pgBackRest tools", () => {
  let adapter: PostgresAdapter;
  let tools: ReturnType<typeof getPgBackRestTools>;
  let ctx: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = createConfiguredAdapter(false);
    tools = getPgBackRestTools(adapter);
    ctx = createMockRequestContext();
  });

  afterEach(() => {
    setPgBackRestExecutorForTesting(null);
  });

  const findTool = (name: string) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`Tool ${name} not found`);
    return tool;
  };

  it("registers 10 pgbackrest tools with accurate annotations", () => {
    expect(tools).toHaveLength(10);
    expect(findTool("pg_backrest_info").annotations?.readOnlyHint).toBe(true);
    expect(findTool("pg_backrest_check").annotations?.readOnlyHint).toBe(true);
    expect(findTool("pg_backrest_verify").annotations?.readOnlyHint).toBe(true);
    expect(findTool("pg_backrest_version").annotations?.readOnlyHint).toBe(true);
    expect(findTool("pg_backrest_restore").annotations?.destructiveHint).toBe(
      true,
    );
    expect(findTool("pg_backrest_expire").annotations?.destructiveHint).toBe(
      true,
    );
  });

  it("fails closed with PGBACKREST_NOT_CONFIGURED when unconfigured", async () => {
    const unconfigured = createMockPostgresAdapter() as unknown as PostgresAdapter;
    const info = getPgBackRestTools(unconfigured).find(
      (t) => t.name === "pg_backrest_info",
    )!;
    const res = (await info.handler({}, ctx)) as {
      success: boolean;
      code?: string;
    };
    expect(res.success).toBe(false);
    expect(res.code).toBe("PGBACKREST_NOT_CONFIGURED");
  });

  it("validates input schema before checking pgBackRest config when unconfigured", async () => {
    const unconfigured = createMockPostgresAdapter() as unknown as PostgresAdapter;
    const unconfiguredTools = getPgBackRestTools(unconfigured);
    const info = unconfiguredTools.find((t) => t.name === "pg_backrest_info")!;
    const restore = unconfiguredTools.find(
      (t) => t.name === "pg_backrest_restore",
    )!;

    const infoRes = (await info.handler(
      { stanza: "--config=/etc/passwd" },
      ctx,
    )) as { success: boolean; code?: string; category?: string };
    expect(infoRes.success).toBe(false);
    expect(infoRes.code).toBe("VALIDATION_ERROR");
    expect(infoRes.category).toBe("validation");

    const restoreRes = (await restore.handler(
      { targetType: "time" },
      ctx,
    )) as { success: boolean; code?: string; category?: string };
    expect(restoreRes.success).toBe(false);
    expect(restoreRes.code).toBe("VALIDATION_ERROR");
    expect(restoreRes.category).toBe("validation");
  });

  it("rejects option-injection stanza names", async () => {
    const mockExec = vi.fn();
    setPgBackRestExecutorForTesting(mockExec);
    const res = (await findTool("pg_backrest_info").handler(
      { stanza: "--config=/etc/passwd" },
      ctx,
    )) as { success: boolean };
    expect(res.success).toBe(false);
    expect(mockExec).not.toHaveBeenCalled();
  });

  it("parses JSON output in pg_backrest_info", async () => {
    setPgBackRestExecutorForTesting(async (_cfg, args) => {
      expect(args).toEqual(["info", "--output=json", "--stanza=main"]);
      return {
        stdout: JSON.stringify([{ name: "main", backup: [] }]),
        stderr: "",
        exitCode: 0,
      };
    });
    const res = (await findTool("pg_backrest_info").handler({}, ctx)) as {
      stanzas: { name: string }[];
      count: number;
    };
    expect(res.count).toBe(1);
    expect(res.stanzas[0]?.name).toMatch(/<untrusted_remote_content_[0-9a-f]{32}>\nmain\n<\/untrusted_remote_content_[0-9a-f]{32}>/);
  });

  it("executes pg_backrest_backup with explicit type and blocks under readonly context", async () => {
    const mockExec = vi.fn().mockResolvedValue({
      stdout: "backup completed",
      stderr: "",
      exitCode: 0,
    });
    setPgBackRestExecutorForTesting(mockExec);

    const res = (await findTool("pg_backrest_backup").handler(
      { type: "diff" },
      ctx,
    )) as { success: boolean; command: string };
    expect(res.success).toBe(true);
    expect(res.command).toBe("backup --type=diff");
    expect(mockExec).toHaveBeenCalledWith(
      expect.anything(),
      ["--stanza=main", "--type=diff", "backup"],
    );

    const readonlyBlocked = (await runInReadonlyContext(true, () =>
      findTool("pg_backrest_backup").handler({ type: "incr" }, ctx),
    )) as { success: boolean; error: string };
    expect(readonlyBlocked.success).toBe(false);
    expect(readonlyBlocked.error).toMatch(/readonly/i);
  });

  it("defaults pg_backrest_restore to dryRun: true without executing CLI", async () => {
    const mockExec = vi.fn();
    setPgBackRestExecutorForTesting(mockExec);

    const res = (await findTool("pg_backrest_restore").handler({}, ctx)) as {
      dryRun: boolean;
      command: string;
      plannedArgs: string[];
    };
    expect(res.dryRun).toBe(true);
    expect(res.command).toBe("restore");
    expect(res.plannedArgs).toContain("restore");
    expect(mockExec).not.toHaveBeenCalled();
  });

  it("blocks live pg_backrest_restore unless allowRestore flag AND confirm: true are set", async () => {
    const mockExec = vi.fn();
    setPgBackRestExecutorForTesting(mockExec);

    // Gate 1: allowRestore is false
    const deniedFlag = (await findTool("pg_backrest_restore").handler(
      { dryRun: false, confirm: true },
      ctx,
    )) as { success: boolean; error?: string };
    expect(deniedFlag.success).toBe(false);
    expect(deniedFlag.error).toMatch(/allow-pgbackrest-restore/i);

    // Gate 2: allowRestore is true, confirm omitted
    const restoreAdapter = createConfiguredAdapter(true);
    const restoreTools = getPgBackRestTools(restoreAdapter);
    const restoreTool = restoreTools.find(
      (t) => t.name === "pg_backrest_restore",
    )!;
    const deniedConfirm = (await restoreTool.handler(
      { dryRun: false },
      ctx,
    )) as { success: boolean };
    expect(deniedConfirm.success).toBe(false);
    expect(mockExec).not.toHaveBeenCalled();
  });

  it("runs pg_backrest_version without requiring a stanza and fences raw output", async () => {
    setPgBackRestExecutorForTesting(async (_cfg, args) => {
      expect(args).toEqual(["version"]);
      return { stdout: "pgBackRest 2.54.2\n", stderr: "", exitCode: 0 };
    });
    const res = (await findTool("pg_backrest_version").handler({}, ctx)) as {
      version: string;
      raw: string;
    };
    expect(res.version).toBe("2.54.2");
    expect(res.raw).toMatch(/<untrusted_remote_content_[0-9a-f]{32}>\npgBackRest 2\.54\.2\n<\/untrusted_remote_content_[0-9a-f]{32}>/);
  });

  it("nonce-fences CLI stdout and stderr on pg_backrest_backup", async () => {
    setPgBackRestExecutorForTesting(async () => ({
      stdout: "backup ok",
      stderr: "minor warning",
      exitCode: 0,
    }));
    const res = (await findTool("pg_backrest_backup").handler(
      { type: "incr" },
      ctx,
    )) as { stdout: string; stderr: string };
    expect(res.stdout).toMatch(/<untrusted_remote_content_[0-9a-f]{32}>\nbackup ok\n<\/untrusted_remote_content_[0-9a-f]{32}>/);
    expect(res.stderr).toMatch(/<untrusted_remote_content_[0-9a-f]{32}>\nminor warning\n<\/untrusted_remote_content_[0-9a-f]{32}>/);
  });

  it("serializes pg_stat_archiver Date columns to ISO strings (or null for invalid Date) instead of {}", async () => {
    setPgBackRestExecutorForTesting(async () => ({
      stdout: JSON.stringify([
        {
          name: "main",
          archive: [{ min: "000000010000000000000001", max: "00000001000000000000000C" }],
          backup: [{ label: "20261227-010000F" }],
        },
      ]),
      stderr: "",
      exitCode: 0,
    }));
    const validTs = new Date("2026-12-27T09:00:00.000Z");
    const resetTs = new Date("2026-12-20T00:00:00.000Z");
    const invalidTs = new Date("invalid");
    vi.mocked(adapter.executeQuery).mockResolvedValueOnce({
      rows: [
        {
          archived_count: "12",
          last_archived_wal: "00000001000000000000000C",
          last_archived_time: validTs,
          last_failed_time: invalidTs,
          stats_reset: resetTs,
        },
      ],
    });
    const res = (await findTool("pg_backrest_archive_status").handler(
      { stanza: "main" },
      ctx,
    )) as {
      success: boolean;
      pgArchiver: Record<string, unknown>;
    };
    expect(res.success).toBe(true);
    expect(res.pgArchiver["last_archived_time"]).toBe("2026-12-27T09:00:00.000Z");
    expect(res.pgArchiver["last_failed_time"]).toBeNull();
    expect(res.pgArchiver["stats_reset"]).toBe("2026-12-20T00:00:00.000Z");
  });

  it("truncates oversized stderr in assertZeroExit while sanitizing leading secrets", () => {
    const oversized =
      "ERROR: postgresql://admin:supersecret@db.internal/app " +
      "x".repeat(20_000);
    let thrown: unknown;
    try {
      assertZeroExit({ stdout: "", stderr: oversized, exitCode: 1 }, "backup");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const msg = thrown instanceof Error ? thrown.message : "";
    expect(msg).toContain("pgBackRest backup exited with code 1:");
    expect(msg).toContain("postgresql://admin:[REDACTED]@db.internal/app");
    expect(msg).not.toContain("supersecret");
    expect(msg.length).toBeLessThanOrEqual(560);

    let fallbackErr: unknown;
    try {
      assertZeroExit(
        { stdout: "stdout detail", stderr: "   \n  ", exitCode: 2 },
        "info",
      );
    } catch (err) {
      fallbackErr = err;
    }
    expect(fallbackErr instanceof Error ? fallbackErr.message : "").toBe(
      "pgBackRest info exited with code 2: stdout detail",
    );
  });

  it("rejects deeply nested JSON exceeding depth 64 in pg_backrest_info", async () => {
    const deeplyNested = "[".repeat(70) + "]".repeat(70);
    setPgBackRestExecutorForTesting(async () => ({
      stdout: deeplyNested,
      stderr: "",
      exitCode: 0,
    }));
    const res = (await findTool("pg_backrest_info").handler({}, ctx)) as {
      success: boolean;
      error?: string;
    };
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/maximum nesting depth \(64\)/i);
  });

  it("preserves bounded integer repo-key/repo[].key indices while redacting secrets and non-matching shapes", async () => {
    const payload = [
      {
        name: "main",
        key: 1, // root-level key must still redact
        db: [{ id: 1, "repo-key": 1 }],
        repo: [
          {
            key: 1,
            cipher: "none",
            "s3-key": "AKIASECRET",
            "cipher-pass": "super-secret",
            nested: { key: 1 },
          },
          { key: "s3-secret-string" },
          { key: 0 },
          { key: -1 },
          { key: 257 },
          { key: 1.5 },
          [{ key: 1 }], // nested array must clear parentKey
        ],
        archive: [
          {
            database: { id: 1, "repo-key": 2 },
            min: "000000010000000000000001",
            max: "000000010000000000000002",
          },
        ],
        backup: [
          {
            label: "20261230-010000F",
            database: { id: 1, "repo-key": 3 },
            password: "pw",
            token: "tok",
          },
        ],
      },
    ];
    setPgBackRestExecutorForTesting(async () => ({
      stdout: JSON.stringify(payload),
      stderr: "",
      exitCode: 0,
    }));

    const infoRes = (await findTool("pg_backrest_info").handler({}, ctx)) as {
      success: boolean;
      stanzas: Record<string, unknown>[];
    };
    expect(infoRes.success).toBe(true);
    const stanza = infoRes.stanzas[0]!;
    expect(String(stanza["key"])).toContain("[REDACTED]");
    expect((stanza["db"] as { "repo-key": unknown }[])[0]!["repo-key"]).toBe(1);
    const repos = stanza["repo"] as unknown[];
    const repo0 = repos[0] as Record<string, unknown>;
    expect(repo0["key"]).toBe(1);
    expect(String(repo0["s3-key"])).toContain("[REDACTED]");
    expect(String(repo0["cipher-pass"])).toContain("[REDACTED]");
    expect(String((repo0["nested"] as Record<string, unknown>)["key"])).toContain("[REDACTED]");
    expect(String((repos[1] as Record<string, unknown>)["key"])).toContain("[REDACTED]");
    expect(String((repos[2] as Record<string, unknown>)["key"])).toContain("[REDACTED]");
    expect(String((repos[3] as Record<string, unknown>)["key"])).toContain("[REDACTED]");
    expect(String((repos[4] as Record<string, unknown>)["key"])).toContain("[REDACTED]");
    expect(String((repos[5] as Record<string, unknown>)["key"])).toContain("[REDACTED]");
    expect(String(((repos[6] as Record<string, unknown>[])[0]!)["key"])).toContain("[REDACTED]");

    vi.mocked(adapter.executeQuery).mockResolvedValueOnce({ rows: [] });
    const statusRes = (await findTool("pg_backrest_archive_status").handler(
      { stanza: "main" },
      ctx,
    )) as {
      success: boolean;
      archiveRange: { database: { "repo-key": unknown } }[];
      latestBackup: { database: { "repo-key": unknown }; password: unknown; token: unknown };
    };
    expect(statusRes.success).toBe(true);
    expect(statusRes.archiveRange[0]!.database["repo-key"]).toBe(2);
    expect(statusRes.latestBackup.database["repo-key"]).toBe(3);
    expect(String(statusRes.latestBackup.password)).toContain("[REDACTED]");
    expect(String(statusRes.latestBackup.token)).toContain("[REDACTED]");

    // Global default redactSensitiveValue without options must remain fail-closed.
    expect(redactSensitiveValue({ key: 1, "repo-key": 1 })).toEqual({
      key: "[REDACTED]",
      "repo-key": "[REDACTED]",
    });
  });

  it("SQL-redacts and nonce-fences command fields and pgArchiver rows in a single pass without fencing [REDACTED]", async () => {
    setPgBackRestExecutorForTesting(async () => ({
      stdout: JSON.stringify([
        {
          name: "main",
          command: "SELECT 'pgbackrest-secret'\nFROM dual",
          password: "pw",
        },
      ]),
      stderr: "",
      exitCode: 0,
    }));
    const res = (await findTool("pg_backrest_info").handler({}, ctx)) as {
      success: boolean;
      stanzas: Record<string, unknown>[];
    };
    expect(res.success).toBe(true);
    const stanza = res.stanzas[0]!;
    expect(String(stanza["command"])).toMatch(
      /^<untrusted_remote_content_([0-9a-f]{32})>\nSELECT '\*\*\*' FROM dual\n<\/untrusted_remote_content_\1>$/,
    );
    expect(stanza["password"]).toBe("[REDACTED]");

    vi.mocked(adapter.executeQuery).mockResolvedValueOnce({
      rows: [{ last_archived_wal: "00000001\nWAL", token: "secret-tok" }],
    });
    const statusRes = (await findTool("pg_backrest_archive_status").handler(
      { stanza: "main" },
      ctx,
    )) as { success: boolean; pgArchiver: Record<string, unknown> };
    expect(statusRes.success).toBe(true);
    expect(String(statusRes.pgArchiver["last_archived_wal"])).toMatch(
      /^<untrusted_remote_content_([0-9a-f]{32})>\n00000001 WAL\n<\/untrusted_remote_content_\1>$/,
    );
    expect(statusRes.pgArchiver["token"]).toBe("[REDACTED]");
  });
});
