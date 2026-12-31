/**
 * Ensure the least-privilege `datadog` monitoring role exists on a running
 * `postgres-server` container without recreating the `postgres-data-v2` volume.
 */

import { execFileSync } from "node:child_process";

const rawPassword = process.env.DD_PG_PASSWORD?.trim();
if (!rawPassword) {
  console.error("❌ DD_PG_PASSWORD is required (refusing to fall back to a default password).");
  process.exit(1);
}
if (/[\r\n\0]/.test(rawPassword)) {
  console.error("❌ Invalid DD_PG_PASSWORD: control characters (CR/LF/NUL) are not allowed.");
  process.exit(1);
}
const sql = `
\\getenv dd_pass DD_PG_PASSWORD
SELECT set_config('app.dd_pass', :'dd_pass', false);
DO $$
DECLARE
  v_pass text := current_setting('app.dd_pass', false);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'datadog') THEN
    EXECUTE format('CREATE ROLE datadog WITH LOGIN PASSWORD %L', v_pass);
  ELSE
    EXECUTE format('ALTER ROLE datadog WITH LOGIN PASSWORD %L', v_pass);
  END IF;
END
$$;
RESET app.dd_pass;
GRANT pg_monitor TO datadog;
GRANT USAGE ON SCHEMA public TO datadog;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
    GRANT USAGE ON SCHEMA cron TO datadog;
    GRANT SELECT ON ALL TABLES IN SCHEMA cron TO datadog;
  END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS datadog;
-- [INVARIANT]: SECURITY DEFINER is required by Datadog DBM to EXPLAIN plans without broad table SELECT grants.
-- Containment: OPEN curs FOR EXECUTE enforces single-statement parsing, fixed (FORMAT JSON) omits ANALYZE,
-- octet_length <= 65536 + statement_timeout/lock_timeout prevent planner/lock DoS, and the leading-verb
-- check rejects common utility/DDL prefixes after stripping leading whitespace and SQL comments.
CREATE OR REPLACE FUNCTION datadog.explain_statement(
  l_query TEXT,
  OUT explain JSON
)
RETURNS SETOF JSON AS
$fn$
DECLARE
  curs REFCURSOR;
  plan JSON;
  l_trimmed TEXT;
  l_prev TEXT;
BEGIN
  IF pg_catalog.octet_length(l_query) > 65536 THEN
    RAISE EXCEPTION 'Query exceeds maximum allowed length for explain_statement (65536 bytes)';
  END IF;
  l_trimmed := pg_catalog.btrim(l_query, E' \\t\\r\\n');
  LOOP
    l_prev := l_trimmed;
    l_trimmed := pg_catalog.regexp_replace(l_trimmed, '^--[^\\r\\n]*(?:\\r?\\n|\\r|$)', '');
    l_trimmed := pg_catalog.regexp_replace(l_trimmed, '^/\\*[\\s\\S]*?\\*/', '');
    l_trimmed := pg_catalog.btrim(l_trimmed, E' \\t\\r\\n');
    EXIT WHEN l_trimmed = l_prev;
  END LOOP;
  IF l_trimmed = '' THEN
    RAISE EXCEPTION 'Query must not be empty';
  END IF;
  IF l_trimmed ~* '^(CREATE|EXECUTE|DECLARE|REFRESH|EXPLAIN)([^[:alnum:]_$]|$)' THEN
    RAISE EXCEPTION 'Disallowed statement type for explain_statement';
  END IF;
  OPEN curs FOR EXECUTE pg_catalog.concat('EXPLAIN (FORMAT JSON) ', l_trimmed);
  FETCH curs INTO plan;
  CLOSE curs;
  RETURN QUERY SELECT plan;
END;
$fn$
LANGUAGE 'plpgsql'
RETURNS NULL ON NULL INPUT
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '1s';
REVOKE ALL ON FUNCTION datadog.explain_statement(TEXT) FROM PUBLIC;
GRANT USAGE ON SCHEMA datadog TO datadog;
GRANT EXECUTE ON FUNCTION datadog.explain_statement(TEXT) TO datadog;
`;

const dockerCmd = process.platform === "win32" ? "wsl" : "docker";
const args =
  process.platform === "win32"
    ? ["--exec", "docker", "exec", "-i", "-e", "DD_PG_PASSWORD", "postgres-server", "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres"]
    : ["exec", "-i", "-e", "DD_PG_PASSWORD", "postgres-server", "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres"];
// [BOUNDARY]: Forward DD_PG_PASSWORD via environment (WSLENV=.../u on Windows) and read with psql \getenv
// so the credential never appears in process argv, listings, or SQL template interpolation.
const childEnv =
  process.platform === "win32"
    ? {
        ...process.env,
        DD_PG_PASSWORD: rawPassword,
        WSLENV: process.env.WSLENV ? `${process.env.WSLENV}:DD_PG_PASSWORD/u` : "DD_PG_PASSWORD/u",
      }
    : { ...process.env, DD_PG_PASSWORD: rawPassword };

const escapedPassword = rawPassword.replace(/'/g, "''");
function redactSecrets(text) {
  let out = String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
  if (escapedPassword) out = out.split(escapedPassword).join("<redacted>");
  out = out.split(rawPassword).join("<redacted>");
  return out;
}

try {
  execFileSync(dockerCmd, args, { input: sql, env: childEnv, stdio: ["pipe", "pipe", "pipe"], timeout: 15_000 });
  console.log("✅ Ensured least-privilege `datadog` monitoring role on postgres-server.");
} catch (err) {
  const rawMsg = err instanceof Error ? err.message : String(err);
  const rawStderr =
    err && typeof err === "object" && "stderr" in err && err.stderr != null
      ? String(err.stderr).trim().slice(0, 2000)
      : "";
  const detail = rawStderr && !rawMsg.includes(rawStderr) ? `${rawMsg}: ${rawStderr}` : rawMsg;
  console.error(`❌ Failed to ensure datadog role: ${redactSecrets(detail)}`);
  process.exit(1);
}
