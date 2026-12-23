/**
 * postgres-mcp - examples/oauth-keycloak regression guard
 *
 * Keeps the Keycloak Compose stack, its realm export, and its README consistent so the
 * issues found while running it for real cannot silently return (wrong audience, drifting
 * issuer, non-loopback OAuth URLs, PostgreSQL 18 volume layout, unpinned Keycloak version).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const EXAMPLE_DIR = join(process.cwd(), "examples", "oauth-keycloak");
const EXPECTED = {
  realm: "postgres-mcp",
  clientId: "postgres-mcp-client",
  audience: "postgres-mcp-client",
  server: "postgres-mcp",
} as const;

const EnvSchema = z.union([
  z.array(z.string()),
  z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
]);
const ServiceSchema = z.object({
  image: z.string().optional(),
  network_mode: z.string().optional(),
  command: z.union([z.array(z.string()), z.string()]).optional(),
  environment: EnvSchema.optional(),
  security_opt: z.array(z.string()).optional(),
  tmpfs: z.array(z.string()).optional(),
  volumes: z.array(z.string()).optional(),
  ports: z.array(z.string()).optional(),
  healthcheck: z
    .object({
      interval: z.string(),
      retries: z.number(),
      start_period: z.string().optional(),
    })
    .optional(),
});
const ComposeSchema = z.object({
  services: z.record(z.string(), ServiceSchema),
});
const RealmSchema = z.object({
  realm: z.string(),
  clientScopes: z.array(z.object({ name: z.string() })),
  clients: z.array(
    z.object({
      clientId: z.string(),
      publicClient: z.boolean(),
      fullScopeAllowed: z.boolean(),
      serviceAccountsEnabled: z.boolean(),
      secret: z.string().optional(),
      redirectUris: z.array(z.string()),
      attributes: z.record(z.string(), z.string()),
      defaultClientScopes: z.array(z.string()),
      optionalClientScopes: z.array(z.string()),
      protocolMappers: z.array(
        z.object({
          protocolMapper: z.string(),
          config: z.record(z.string(), z.string()),
        }),
      ),
    }),
  ),
});

type Service = z.infer<typeof ServiceSchema>;

function readText(name: string): string {
  return readFileSync(join(EXAMPLE_DIR, name), "utf8");
}

function envOf(service: Service | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const env = service?.environment;
  if (env === undefined) return out;
  if (Array.isArray(env)) {
    for (const entry of env) {
      const idx = entry.indexOf("=");
      if (idx > 0) out[entry.slice(0, idx)] = entry.slice(idx + 1);
    }
    return out;
  }
  for (const [key, value] of Object.entries(env)) out[key] = String(value ?? "");
  return out;
}

/** Parses Compose durations of the form `<integer>s`; anything else fails the test loudly. */
function seconds(duration: string | undefined): number {
  if (duration === undefined) return 0;
  expect(duration.endsWith("s"), `unsupported duration ${duration}`).toBe(true);
  const value = Number(duration.slice(0, -1));
  expect(Number.isSafeInteger(value) && value >= 0, `bad duration ${duration}`).toBe(true);
  return value;
}

const composeText = readText("docker-compose.yml");
const compose = ComposeSchema.parse(parseYaml(composeText));
const realmText = readText("realm-export.json");
const realm = RealmSchema.parse(JSON.parse(realmText));
const readme = readText("README.md");
const keycloak = compose.services["keycloak"];
const server = compose.services[EXPECTED.server];
const serverEnv = envOf(server);
const keycloakEnv = envOf(keycloak);

describe("examples/oauth-keycloak consistency", () => {
  it("pins Keycloak to an exact 26.x release that the README names", () => {
    const match = /^quay\.io\/keycloak\/keycloak:(26\.\d+\.\d+)$/.exec(keycloak?.image ?? "");
    expect(match, "keycloak image must be pinned to an exact 26.x.y tag").not.toBeNull();
    expect(readme).toContain(`Keycloak ${match?.[1] ?? "?"}`);
  });

  it("starts Keycloak in dev mode with realm import and an all-interface bind (26.6+)", () => {
    const command = Array.isArray(keycloak?.command) ? keycloak.command : [];
    expect(command).toEqual(
      expect.arrayContaining(["start-dev", "--import-realm", "--http-host=0.0.0.0"]),
    );
  });

  it("gives a slow first boot enough health budget before dependents fail", () => {
    const hc = keycloak?.healthcheck;
    expect(hc, "keycloak healthcheck must exist").toBeDefined();
    const budget = seconds(hc?.start_period) + (hc?.retries ?? 0) * seconds(hc?.interval);
    expect(budget).toBeGreaterThanOrEqual(300);
  });

  it("imports a realm that matches the configured issuer and JWKS URI", () => {
    expect(realm.realm).toBe(EXPECTED.realm);
    expect(serverEnv["OAUTH_ISSUER"]).toBe(`http://localhost:8080/realms/${realm.realm}`);
    expect(serverEnv["OAUTH_JWKS_URI"]).toBe(
      `http://localhost:8080/realms/${realm.realm}/protocol/openid-connect/certs`,
    );
  });

  it("pins the token issuer with KC_HOSTNAME so host ports can be overridden", () => {
    expect(keycloakEnv["KC_HOSTNAME"]).toBe("http://localhost:8080");
    expect(keycloak?.ports).toEqual(
      expect.arrayContaining([
        expect.stringContaining("${KC_HOST_PORT:-8080}:8080"),
        expect.stringContaining("${MCP_HOST_PORT:-3000}:3000"),
      ]),
    );
  });

  it("keeps the MCP server in Keycloak's network namespace so OAuth URLs stay on loopback", () => {
    expect(server?.network_mode).toBe("service:keycloak");
    for (const key of ["OAUTH_ISSUER", "OAUTH_JWKS_URI"] as const) {
      const value = serverEnv[key] ?? "";
      expect(new URL(value).hostname, `${key} must be loopback`).toBe("localhost");
    }
  });

  it("matches OAUTH_AUDIENCE to an audience mapper on a confidential service-account client", () => {
    expect(serverEnv["OAUTH_AUDIENCE"]).toBe(EXPECTED.audience);
    const client = realm.clients.find((c) => c.clientId === EXPECTED.clientId);
    expect(client, "client must exist in the realm export").toBeDefined();
    expect(client?.publicClient).toBe(false);
    expect(client?.fullScopeAllowed).toBe(false);
    expect(client?.serviceAccountsEnabled).toBe(true);
    expect(client?.attributes["pkce.code.challenge.method"]).toBe("S256");
    expect(client?.redirectUris.length).toBeGreaterThan(0);
    for (const uri of client?.redirectUris ?? []) {
      expect(uri, `wildcard redirect URI not allowed: ${uri}`).not.toContain("*");
    }
    const audiences = (client?.protocolMappers ?? [])
      .filter((m) => m.protocolMapper === "oidc-audience-mapper")
      .map((m) => m.config["included.custom.audience"]);
    expect(audiences).toContain(serverEnv["OAUTH_AUDIENCE"]);
  });

  it("defines read (default) plus write, admin, and full scopes", () => {
    const scopes = realm.clientScopes.map((s) => s.name);
    expect(scopes).toEqual(expect.arrayContaining(["read", "write", "admin", "full"]));
    const client = realm.clients.find((c) => c.clientId === EXPECTED.clientId);
    expect(client?.defaultClientScopes).toEqual(["read"]);
    expect(client?.optionalClientScopes).toEqual(
      expect.arrayContaining(["write", "admin", "full"]),
    );
  });

  it("only ships a documented dev secret and no private IP addresses", () => {
    const client = realm.clients.find((c) => c.clientId === EXPECTED.clientId);
    expect(client?.secret).toBe("dev-local-client-secret-replace-me");
    expect(readme).toContain("dev-local-client-secret-replace-me");
    const privateIp =
      /\b(?:192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b/;
    for (const text of [composeText, realmText, readme]) {
      expect(text).not.toMatch(privateIp);
    }
  });

  it("mounts PostgreSQL 18+ data at /var/lib/postgresql (not .../data)", () => {
    const postgres = compose.services["postgres"];
    expect(postgres?.image ?? "").toMatch(/^postgres:18\.\d+-alpine$/);
    const volumes = postgres?.volumes ?? [];
    expect(volumes.some((v) => v.endsWith(":/var/lib/postgresql"))).toBe(true);
    expect(volumes.some((v) => v.endsWith(":/var/lib/postgresql/data"))).toBe(false);
  });

  it("pins default postgres-mcp image and applies container hardening options", () => {
    expect(server?.image ?? "").not.toMatch(/:latest\}?$/);
    expect(compose.services["postgres"]?.security_opt).toContain(
      "no-new-privileges:true",
    );
    expect(keycloak?.security_opt).toContain("no-new-privileges:true");
    const tmpMount = (server?.tmpfs ?? []).find((entry) =>
      entry.startsWith("/tmp"),
    );
    expect(tmpMount).toBeDefined();
    expect(tmpMount).toContain("noexec");
    expect(tmpMount).toContain("nosuid");
    expect(tmpMount).toContain("nodev");
  });

  it("connects through variables the server actually reads", () => {
    expect(serverEnv["POSTGRES_HOST"]).toBe("postgres");
    expect(serverEnv["POSTGRES_USER"]).toBeDefined();
    expect(serverEnv["POSTGRES_PASSWORD"]).toBeDefined();
  });
});
