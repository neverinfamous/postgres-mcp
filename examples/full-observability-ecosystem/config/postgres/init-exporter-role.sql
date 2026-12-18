-- Least-privilege monitoring role for postgres_exporter (pg_monitor)
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'metrics_exporter') THEN
    CREATE ROLE metrics_exporter WITH LOGIN PASSWORD 'metrics_exporter_pass';
  END IF;
END
$$;

GRANT pg_monitor TO metrics_exporter;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
    GRANT USAGE ON SCHEMA cron TO metrics_exporter;
    GRANT SELECT ON ALL TABLES IN SCHEMA cron TO metrics_exporter;
  END IF;
END
$$;
