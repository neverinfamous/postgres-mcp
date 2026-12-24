#!/bin/sh
set -eu

: "${METRICS_EXPORTER_PASSWORD:?Set METRICS_EXPORTER_PASSWORD}"

# [INVARIANT]: Read METRICS_EXPORTER_PASSWORD via \getenv to avoid exposing it in psql argv / /proc/<pid>/cmdline.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'EOSQL'
\getenv exporter_pass METRICS_EXPORTER_PASSWORD
SELECT set_config('app.exporter_pass', :'exporter_pass', false);
DO $$
DECLARE
  v_pass text := current_setting('app.exporter_pass', false);
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'metrics_exporter') THEN
    EXECUTE format('CREATE ROLE metrics_exporter WITH LOGIN PASSWORD %L', v_pass);
  END IF;
END
$$;
RESET app.exporter_pass;

CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
GRANT USAGE ON SCHEMA public TO metrics_exporter;
GRANT pg_monitor TO metrics_exporter;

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
