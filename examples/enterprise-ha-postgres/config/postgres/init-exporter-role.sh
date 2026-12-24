#!/bin/sh
set -eu

: "${METRICS_EXPORTER_PASSWORD:?Set METRICS_EXPORTER_PASSWORD}"
: "${PGBOUNCER_AUTH_PASSWORD:?Set PGBOUNCER_AUTH_PASSWORD}"
: "${REPLICATION_PASSWORD:?Set REPLICATION_PASSWORD}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'EOSQL'
\getenv exporter_pass METRICS_EXPORTER_PASSWORD
\getenv pgbouncer_pass PGBOUNCER_AUTH_PASSWORD
\getenv replication_pass REPLICATION_PASSWORD
SELECT set_config('app.exporter_pass', :'exporter_pass', false);
SELECT set_config('app.pgbouncer_pass', :'pgbouncer_pass', false);
SELECT set_config('app.replication_pass', :'replication_pass', false);
DO $$
DECLARE
  v_pass text := current_setting('app.exporter_pass', false);
  v_pgb_pass text := current_setting('app.pgbouncer_pass', false);
  v_repl_pass text := current_setting('app.replication_pass', false);
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'metrics_exporter') THEN
    EXECUTE format('CREATE ROLE metrics_exporter WITH LOGIN PASSWORD %L', v_pass);
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'pgbouncer_auth') THEN
    EXECUTE format('CREATE ROLE pgbouncer_auth WITH LOGIN PASSWORD %L', v_pgb_pass);
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'replicator') THEN
    EXECUTE format('CREATE ROLE replicator WITH REPLICATION LOGIN PASSWORD %L', v_repl_pass);
  END IF;
END
$$;
RESET app.exporter_pass;
RESET app.pgbouncer_pass;
RESET app.replication_pass;

CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
GRANT USAGE ON SCHEMA public TO metrics_exporter;
GRANT pg_monitor TO metrics_exporter;

CREATE SCHEMA IF NOT EXISTS pgbouncer;
CREATE OR REPLACE FUNCTION pgbouncer.get_auth(p_usename text)
RETURNS TABLE(usename name, passwd text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.usename, s.passwd
  FROM pg_catalog.pg_shadow AS s
  WHERE s.usename = p_usename;
$$;
REVOKE ALL ON FUNCTION pgbouncer.get_auth(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA pgbouncer TO pgbouncer_auth;
GRANT EXECUTE ON FUNCTION pgbouncer.get_auth(text) TO pgbouncer_auth;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
    GRANT USAGE ON SCHEMA cron TO metrics_exporter;
    GRANT SELECT ON ALL TABLES IN SCHEMA cron TO metrics_exporter;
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
GRANT USAGE ON SCHEMA datadog TO metrics_exporter;
GRANT EXECUTE ON FUNCTION datadog.explain_statement(TEXT) TO metrics_exporter;
EOSQL
