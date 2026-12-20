/**
 * postgres-mcp - POSTGRES_URL environment variable tests
 *
 * Covers precedence (explicit CLI > POSTGRES_URL > individual PG and POSTGRES_ env vars > config file),
 * blank values, credential redaction on parse errors, and --dump-config behavior.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildDatabaseConfig,
  resolveEnvPostgresUrl,
} from "../config.js";
import {
  buildRedactedConfigDump,
  resolveCliOptionsWithConfigFile,
  type MergeableCliOptions,
} from "../config-file.js";

const URL_ENV = "postgres://app%40user:s3cr%3Dt@db.internal:6543/appdb?sslmode=require";

describe("POSTGRES_URL environment variable", () => {
  it("is used when no explicit connection option is set", () => {
    const config = buildDatabaseConfig({}, { POSTGRES_URL: URL_ENV });
    expect(config.host).toBe("db.internal");
    expect(config.port).toBe(6543);
    expect(config.username).toBe("app@user");
    expect(config.password).toBe("s3cr=t");
    expect(config.database).toBe("appdb");
    expect(config.options?.ssl).toBe(true);
  });

  it("overrides the individual PG*/POSTGRES_* environment variables", () => {
    const previous = { ...process.env };
    process.env["PGHOST"] = "ignored-host";
    process.env["POSTGRES_USER"] = "ignored-user";
    try {
      const config = buildDatabaseConfig({}, { POSTGRES_URL: URL_ENV });
      expect(config.host).toBe("db.internal");
      expect(config.username).toBe("app@user");
    } finally {
      process.env = previous;
    }
  });

  it("loses to an explicit --postgres URL", () => {
    const config = buildDatabaseConfig(
      { postgres: "postgres://cli:pw@cli-host:5432/clidb" },
      { POSTGRES_URL: URL_ENV },
    );
    expect(config.host).toBe("cli-host");
    expect(config.database).toBe("clidb");
  });

  it("loses to any explicit individual CLI connection flag", () => {
    const withHost = buildDatabaseConfig(
      { host: "flag-host" },
      { POSTGRES_URL: URL_ENV },
    );
    expect(withHost.host).toBe("flag-host");
    expect(withHost.port).not.toBe(6543);

    for (const options of [
      { pgPort: 5433 },
      { user: "flag-user" },
      { password: "flag-pw" },
      { database: "flag-db" },
    ]) {
      expect(resolveEnvPostgresUrl(options, { POSTGRES_URL: URL_ENV })).toBeUndefined();
    }
    // --ssl layers additively on top of POSTGRES_URL just as it does on --postgres
    expect(resolveEnvPostgresUrl({ ssl: true }, { POSTGRES_URL: URL_ENV })).toBe(URL_ENV);
    const withSsl = buildDatabaseConfig({ ssl: true }, { POSTGRES_URL: URL_ENV });
    expect(withSsl.host).toBe("db.internal");
    expect(withSsl.options).toEqual({ ssl: true });
  });

  it("ignores blank or whitespace-only values", () => {
    expect(resolveEnvPostgresUrl({}, { POSTGRES_URL: "" })).toBeUndefined();
    expect(resolveEnvPostgresUrl({}, { POSTGRES_URL: "   " })).toBeUndefined();
    expect(resolveEnvPostgresUrl({}, {})).toBeUndefined();
  });

  it("names the variable and redacts credentials when the URL is invalid", () => {
    let message = "";
    try {
      buildDatabaseConfig(
        {},
        { POSTGRES_URL: "postgres://user:topsecret@db.internal:notaport/appdb" },
      );
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("POSTGRES_URL");
    expect(message).not.toContain("topsecret");
  });
});

describe("POSTGRES_URL with config files and --dump-config", () => {
  let dir = "";
  let configPath = "";

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), `pg-url-${randomUUID()}-`));
    configPath = join(dir, "postgres-mcp.json");
    writeFileSync(
      configPath,
      JSON.stringify({ host: "file-host", user: "file-user", database: "file-db" }),
    );
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("beats individual config-file connection keys (env > config file)", () => {
    const env = { POSTGRES_URL: URL_ENV };
    const options: MergeableCliOptions = { config: configPath };
    const merged = resolveCliOptionsWithConfigFile(options, () => false, env);
    expect(merged.host).toBeUndefined();
    const config = buildDatabaseConfig(merged, env);
    expect(config.host).toBe("db.internal");
    expect(config.database).toBe("appdb");
  });

  it("still lets the config file supply the connection without POSTGRES_URL", () => {
    const merged = resolveCliOptionsWithConfigFile({ config: configPath }, () => false, {});
    expect(merged.host).toBe("file-host");
  });

  it("keeps an explicit CLI flag above POSTGRES_URL and the config file", () => {
    const env = { POSTGRES_URL: URL_ENV };
    const merged = resolveCliOptionsWithConfigFile(
      { config: configPath, host: "flag-host" },
      (name) => name === "host",
      env,
    );
    expect(buildDatabaseConfig(merged, env).host).toBe("flag-host");
  });

  it("reflects POSTGRES_URL in --dump-config with the password redacted", () => {
    const dump = buildRedactedConfigDump({}, { POSTGRES_URL: URL_ENV });
    const db = dump["database"] as Record<string, unknown>;
    expect(db["host"]).toBe("db.internal");
    expect(db["database"]).toBe("appdb");
    expect(db["password"]).toBe("***REDACTED***");
    expect(JSON.stringify(dump)).not.toContain("s3cr");
  });

  it("preserves explicit --ssl when combined with --postgres URL (H1)", () => {
    const config = buildDatabaseConfig(
      { postgres: "postgres://u:p@db.example.com:5432/app", ssl: true },
      {},
    );
    expect(config.options?.ssl).toBe(true);
  });

  it("rejects non-PostgreSQL URL protocols fail-closed (M1)", () => {
    expect(() =>
      buildDatabaseConfig({ postgres: "http://db.example.com/app" }, {}),
    ).toThrow(/Unsupported protocol/);
    expect(() =>
      buildDatabaseConfig({ postgres: "file:///etc/passwd" }, {}),
    ).toThrow(/Unsupported protocol/);
  });
});
