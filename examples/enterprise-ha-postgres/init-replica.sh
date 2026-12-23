#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${PGDATA:-/var/lib/postgresql/18/docker}"
if [ ! -s "${DATA_DIR}/PG_VERSION" ]; then
  echo "Bootstrapping streaming standby replica from ${POSTGRES_PRIMARY_HOST}..."
  rm -rf "${DATA_DIR:?}"/*
  mkdir -p "${DATA_DIR}"
  chown -R postgres:postgres "${DATA_DIR}"
  chmod 700 "${DATA_DIR}"
  retries=0
  max_retries=60
  until pg_isready -h "${POSTGRES_PRIMARY_HOST}" -U "${POSTGRES_USER}"; do
    retries=$((retries + 1))
    if [ "${retries}" -ge "${max_retries}" ]; then
      echo "ERROR: Primary ${POSTGRES_PRIMARY_HOST} did not become ready after ${max_retries} attempts." >&2
      exit 1
    fi
    sleep 2
  done
  # Production recommendation: use a dedicated least-privilege REPLICATION role instead of POSTGRES_USER.
  gosu postgres pg_basebackup -h "$POSTGRES_PRIMARY_HOST" -D "$DATA_DIR" -U "$POSTGRES_USER" -Fp -Xs -P -R
fi

unset PGPASSWORD
exec docker-entrypoint.sh postgres -c hot_standby=on
