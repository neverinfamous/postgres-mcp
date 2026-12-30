/**
 * Unit tests for `--pgbackrest-docker-user` / `PGBACKREST_DOCKER_USER`
 * validation and `buildSpawnSpec` `-u` argument placement.
 */

import { describe, expect, it } from "vitest";
import { buildSpawnSpec } from "../../adapters/postgresql/tools/pgbackrest/exec.js";
import { parseArgs } from "../args.js";
import {
  ConfigFileSchema,
  OPTION_ENV_OVERRIDES,
} from "../config-file-schema.js";
import { buildPgBackRestConfig } from "../pgbackrest-options.js";

describe("pgbackrest dockerUser option", () => {
  it("parses --pgbackrest-docker-user via CLI args and env var", () => {
    const cliCfg = buildPgBackRestConfig(
      {
        pgbackrestDockerContainer: "postgres-server",
        pgbackrestDockerUser: "postgres",
        pgbackrestStanza: "main",
      },
      {},
    );
    expect(cliCfg?.dockerContainer).toBe("postgres-server");
    expect(cliCfg?.dockerUser).toBe("postgres");

    const envCfg = buildPgBackRestConfig(
      {},
      {
        PGBACKREST_DOCKER_CONTAINER: "postgres-server",
        PGBACKREST_DOCKER_USER: "1000:1000",
        PGBACKREST_STANZA: "main",
      },
    );
    expect(envCfg?.dockerUser).toBe("1000:1000");

    const parsed = parseArgs([
      "--pgbackrest-docker-container",
      "postgres-server",
      "--pgbackrest-docker-user",
      "postgres",
      "--pgbackrest-stanza",
      "main",
    ]);
    expect(parsed.ecosystem?.pgbackrest?.dockerUser).toBe("postgres");
  });

  it("rejects dockerUser without dockerContainer", () => {
    expect(() =>
      buildPgBackRestConfig({ pgbackrestDockerUser: "postgres" }, {}),
    ).toThrow(/requires --pgbackrest-docker-container/);

    expect(() =>
      buildPgBackRestConfig({}, { PGBACKREST_DOCKER_USER: "postgres" }),
    ).toThrow(/PGBACKREST_DOCKER_USER requires --pgbackrest-docker-container/);
  });

  it.each([
    "",
    "   ",
    " postgres",
    "postgres ",
    "postgres\n",
    "-u",
    "--privileged",
    "root user",
    "postgres;id",
    ":",
    "::",
    "postgres:",
    ":1000",
    "a:b:c",
  ])("rejects invalid dockerUser value %j", (bad) => {
    expect(() =>
      buildPgBackRestConfig(
        {
          pgbackrestDockerContainer: "postgres-server",
          pgbackrestDockerUser: bad,
        },
        {},
      ),
    ).toThrow();
  });

  it("mirrors pgbackrestDockerUser in ConfigFileSchema and OPTION_ENV_OVERRIDES", () => {
    const parsed = ConfigFileSchema.parse({
      pgbackrestDockerContainer: "postgres-server",
      pgbackrestDockerUser: "postgres",
      pgbackrestStanza: "main",
    });
    expect(parsed.pgbackrestDockerUser).toBe("postgres");
    expect(OPTION_ENV_OVERRIDES.pgbackrestDockerUser).toEqual([
      "PGBACKREST_DOCKER_USER",
    ]);
  });

  it("preserves raw untrimmed pgbackrestDockerUser in ConfigFileSchema so buildPgBackRestConfig rejects it", () => {
    for (const raw of ["postgres\n", " postgres "]) {
      const parsed = ConfigFileSchema.parse({
        pgbackrestDockerContainer: "postgres-server",
        pgbackrestDockerUser: raw,
      });
      expect(parsed.pgbackrestDockerUser).toBe(raw);
      expect(() => buildPgBackRestConfig(parsed, {})).toThrow(
        /Invalid --pgbackrest-docker-user Docker user/,
      );
    }
  });

  it("preserves raw untrimmed pgbackrestDockerUser in parseArgs so buildPgBackRestConfig rejects it", () => {
    expect(() =>
      parseArgs([
        "--pgbackrest-docker-container",
        "postgres-server",
        "--pgbackrest-docker-user",
        " postgres ",
      ]),
    ).toThrow(/Invalid --pgbackrest-docker-user Docker user/);
  });

  it("prepends -u <user> before container name in buildSpawnSpec", () => {
    const spec = buildSpawnSpec(
      {
        binPath: "pgbackrest",
        dockerContainer: "postgres-server",
        dockerUser: "postgres",
        stanza: "main",
        timeoutMs: 60000,
        allowRestore: false,
      },
      ["--stanza=main", "check"],
    );
    const execIdx = spec.finalArgs.indexOf("exec");
    expect(execIdx).toBeGreaterThanOrEqual(0);
    expect(spec.finalArgs.slice(execIdx, execIdx + 7)).toEqual([
      "exec",
      "-u",
      "postgres",
      "postgres-server",
      "pgbackrest",
      "--stanza=main",
      "check",
    ]);
  });

  it("defensively rejects invalid dockerUser in buildSpawnSpec", () => {
    expect(() =>
      buildSpawnSpec(
        {
          binPath: "pgbackrest",
          dockerContainer: "postgres-server",
          dockerUser: "-root",
          timeoutMs: 60000,
          allowRestore: false,
        },
        ["version"],
      ),
    ).toThrow(/Invalid pgBackRest dockerUser/);
  });
});
