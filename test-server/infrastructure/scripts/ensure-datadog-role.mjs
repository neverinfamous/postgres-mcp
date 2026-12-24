/**
 * Ensure the least-privilege `datadog` monitoring role exists on a running
 * `postgres-server` container without recreating the `postgres-data-v2` volume.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const rawPassword = process.env.DD_PG_PASSWORD || "datadog";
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
GRANT USAGE ON SCHEMA cron TO datadog;
GRANT SELECT ON ALL TABLES IN SCHEMA cron TO datadog;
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
