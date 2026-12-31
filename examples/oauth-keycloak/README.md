# Keycloak OAuth 2.1 Local Development Guide

Run `postgres-mcp` over Streamable HTTP with full OAuth 2.1 JWT/JWKS validation backed by **Keycloak 26.8.4**.

> [!WARNING]
> This setup is for **local development only** (`start-dev`, plaintext loopback issuer, and a sample dev client secret). See the production hardening checklist at the bottom before exposing over a network.

---

## Included Files

- [`docker-compose.yml`](./docker-compose.yml) — Launches PostgreSQL 18, Keycloak 26.8.4 (`:8080`) with realm auto-import, and `postgres-mcp` (`:3000`) sharing Keycloak's loopback network namespace.
- [`realm-export.json`](./realm-export.json) — Pre-configured `postgres-mcp` realm defining the 4 access scopes (`read`, `write`, `admin`, `full`), the confidential `postgres-mcp-client` service-account client (hardened with `fullScopeAllowed: false`, PKCE `S256`, and `redirectUris: ["http://localhost:3000/callback"]`), and an OIDC Audience Mapper setting `aud: "postgres-mcp-client"`.

---

## Option A: Docker Compose Quick Start (Recommended)

```bash
docker compose -f examples/oauth-keycloak/docker-compose.yml up -d
```

Wait until `pg-oauth-dev-db`, `pg-keycloak-dev` (`9000/health/ready`), and `pg-mcp-oauth-dev` (`3000/health`) all report `healthy`.

**Ports already in use?** Override the published host ports with `KC_HOST_PORT` / `MCP_HOST_PORT` (for example `KC_HOST_PORT=18080 MCP_HOST_PORT=13000 docker compose -f ... up -d`). The token `iss` claim stays `http://localhost:8080/realms/postgres-mcp` regardless, because `KC_HOSTNAME` pins it. Request tokens from whichever host port you published.

**Testing unreleased source?** Build an image (`docker build -t postgres-mcp:local .`) and set `POSTGRES_MCP_IMAGE=postgres-mcp:local`. The published `writenotenow/postgres-mcp:v4.0.0` can lag behind the repository.

## Option B: Local Keycloak Binary + Host `postgres-mcp`

If you already run Keycloak 26.8.4 locally on the host:

```bash
# Terminal 1: Start Keycloak in dev mode importing realm-export.json
./bin/kc.sh start-dev --import-realm   # (or kc.bat start-dev --import-realm on Windows)

# Terminal 2: Start postgres-mcp on localhost with OAuth 2.1 enabled
node dist/cli.js \
  --transport http --port 3000 \
  --allowed-io-roots /var/lib/postgres-mcp-audit \
  --postgres "postgres://postgres:postgres@localhost:5432/postgres" \
  --oauth-enabled \
  --oauth-issuer http://localhost:8080/realms/postgres-mcp \
  --oauth-audience postgres-mcp-client
```

> [!NOTE]
> **Upgrading from 26.4.x & v4.0.0 SSRF Guard:** Keycloak 26.6+ binds `start-dev` to `localhost` by default, so the Compose file passes `--http-host=0.0.0.0` (needed for the published ports). For Option B on the host, loopback binding is sufficient. `postgres-mcp` v4.0.0 enforces HTTPS + DNS-pinned SSRF protection on non-loopback OAuth URLs, automatically allowing plaintext `http://localhost:...` for local dev. In Docker, `network_mode: service:keycloak` keeps discovery and JWKS fetches on loopback without weakening production security. If you reuse an existing Keycloak volume, a minor-version upgrade requires a full shutdown (no mixed-version rolling).

---

## Verify OAuth 2.1 Flows (`curl`)

### 1. Inspect RFC 9728 Protected Resource Metadata

```bash
curl -s http://localhost:3000/.well-known/oauth-protected-resource | jq .
```

Expected fields include `authorization_servers: ["http://localhost:8080/realms/postgres-mcp"]` and `scopes_supported`.

### 2. Fetch Scoped Access Tokens (`client_credentials`)

```bash
# Minimal read-only token (default client scope)
READ_TOKEN=$(curl -s -X POST http://localhost:8080/realms/postgres-mcp/protocol/openid-connect/token \
  -d 'grant_type=client_credentials' \
  -d 'client_id=postgres-mcp-client' \
  -d 'client_secret=dev-local-client-secret-replace-me' \
  -d 'scope=read' | jq -r '.access_token')

# Full administrative token (includes Code Mode)
FULL_TOKEN=$(curl -s -X POST http://localhost:8080/realms/postgres-mcp/protocol/openid-connect/token \
  -d 'grant_type=client_credentials' \
  -d 'client_id=postgres-mcp-client' \
  -d 'client_secret=dev-local-client-secret-replace-me' \
  -d 'scope=full' | jq -r '.access_token')
```

### 3. Call MCP Streamable HTTP (`POST /mcp`)

```bash
# Unauthenticated requests fail closed (401 + WWW-Authenticate)
curl -i -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl-oauth-test","version":"1.0"}}}'

# Initialize session with OAuth Bearer token (200 OK)
SESSION_ID=$(curl -si -X POST http://localhost:3000/mcp \
  -H "Authorization: Bearer $FULL_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl-oauth-test","version":"1.0"}}}' \
  | awk -F': ' 'tolower($1)=="mcp-session-id"{print $2}' | tr -d '\r')

# List tools inside the authenticated session
curl -s -X POST http://localhost:3000/mcp \
  -H "Authorization: Bearer $FULL_TOKEN" \
  -H "mcp-session-id: $SESSION_ID" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' | jq '.result.tools | length'
```

---

## Troubleshooting

- **`dependency failed to start: container pg-keycloak-dev is unhealthy`**: the first start imports the realm and initializes Keycloak's database, which can take 1-3 minutes (longer on a busy machine). The health check allows about 5 minutes; if it still times out, re-run `docker compose -f examples/oauth-keycloak/docker-compose.yml up -d` once `docker compose -f examples/oauth-keycloak/docker-compose.yml logs keycloak` shows Keycloak has started.
- **`port is already allocated`**: publish on free host ports with `KC_HOST_PORT` / `MCP_HOST_PORT`. If your shell environment variables do not reach Docker (for example Docker running inside WSL), put them in `examples/oauth-keycloak/.env` or pass `--env-file <file>`.
- **`401` with a valid-looking token**: tokens must come from the `postgres-mcp` realm and carry `aud: postgres-mcp-client`; the `iss` claim is always `http://localhost:8080/realms/postgres-mcp` (pinned by `KC_HOSTNAME`), even when you request the token from another host port.

---

## Production Hardening Checklist

Before deploying outside localhost:

1. **Terminate TLS** in front of both Keycloak (`https://auth.example.com`) and `postgres-mcp` (`https://mcp.example.com`), and enable HSTS / `--trust-proxy` (plus `--trust-proxy-hops` / `TRUST_PROXY_HOPS`, config key `trustProxyHops`, when behind internal reverse proxies) as appropriate. Replace the dev `redirectUris: ["http://localhost:3000/callback"]` in `realm-export.json` with your production HTTPS callback URI.
2. **Use public/non-private HTTPS issuer URLs**: `postgres-mcp` v4.0.0 rejects non-loopback `http://` URLs and private/reserved IPs (SSRF protection) for RFC 8414 discovery and JWKS fetches.
3. **Run Keycloak in production mode** (`kc.sh start` backed by PostgreSQL) instead of `start-dev`.
4. **Rotate all credentials**: regenerate the `postgres-mcp-client` secret in Keycloak, change bootstrap admin and PostgreSQL credentials, and inject secrets via your secret manager.
5. **Least-privilege scopes**: issue client tokens with only the required scopes (`read`, `write`, `db:{name}`, `schema:{name}`, `table:{schema}:{table}`) rather than `full` / `admin`.
6. **Lock down host and filesystem boundaries**: set explicit `ALLOWED_IO_ROOTS` (mandatory for `--transport http` host file I/O such as audit logs, snapshots, and `pg_copy_import`) and configure `MCP_ALLOWED_HOSTS` (`--allowed-hosts`) to restrict accepted `Host` header hostnames.
