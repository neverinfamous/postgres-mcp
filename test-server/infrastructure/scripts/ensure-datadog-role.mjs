/**
 * Ensure the least-privilege `datadog` monitoring role exists on a running
 * `postgres-server` container without recreating the `postgres-data-v2` volume.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const rawPassword = process.env.DD_PG_PASSWORD?.trim();
if (!rawPassword) {
  console.error("❌ DD_PG_PASSWORD is required (refusing to fall back to a default password).");
  process.exit(1);
}
if (/[\r\n\0]/.test(rawPassword)) {
  console.error("❌ Invalid DD_PG_PASSWORD: control characters (CR/LF/NUL) are not allowed.");
  process.exit(1);
}
const ddPassword = rawPassword.replace(/'/g, "''");
let tag = `$dd_${randomBytes(8).toString("hex")}$`;
while (ddPassword.includes(tag)) {
  tag = `$dd_${randomBytes(8).toString("hex")}$`;
}
const sql = `
DO ${tag}
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'datadog') THEN
    CREATE ROLE datadog WITH LOGIN PASSWORD '${ddPassword}';
  ELSE
    ALTER ROLE datadog WITH LOGIN PASSWORD '${ddPassword}';
  END IF;
END
${tag};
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
CREATE OR REPLACE FUNCTION datadog.explain_statement(
  l_query TEXT,
  OUT explain JSON
)
RETURNS SETOF JSON AS
$fn$
DECLARE
  curs REFCURSOR;
  plan JSON;
BEGIN
  OPEN curs FOR EXECUTE pg_catalog.concat('EXPLAIN (FORMAT JSON) ', l_query);
  FETCH curs INTO plan;
  CLOSE curs;
  RETURN QUERY SELECT plan;
END;
$fn$
LANGUAGE 'plpgsql'
RETURNS NULL ON NULL INPUT
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION datadog.explain_statement(TEXT) FROM PUBLIC;
GRANT USAGE ON SCHEMA datadog TO datadog;
GRANT EXECUTE ON FUNCTION datadog.explain_statement(TEXT) TO datadog;
`;

const dockerCmd = process.platform === "win32" ? "wsl" : "docker";
const args =
  process.platform === "win32"
    ? ["--exec", "docker", "exec", "-i", "postgres-server", "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres"]
    : ["exec", "-i", "postgres-server", "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres"];

try {
  execFileSync(dockerCmd, args, { input: sql, stdio: ["pipe", "inherit", "inherit"], timeout: 15_000 });
  console.log("✅ Ensured least-privilege `datadog` monitoring role on postgres-server.");
} catch (err) {
  console.error(`❌ Failed to ensure datadog role: ${err.message}`);
  process.exit(1);
}
