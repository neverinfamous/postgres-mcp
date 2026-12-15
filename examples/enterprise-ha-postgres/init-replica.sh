#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${PGDATA:-/var/lib/postgresql/18/docker}"
if [ ! -s "${DATA_DIR}/PG_VERSION" ]; then
  echo "Bootstrapping streaming standby replica from ${POSTGRES_PRIMARY_HOST}..."
  rm -rf "${DATA_DIR:?}"/*
  mkdir -p "${DATA_DIR}"
  chown -R postgres:postgres "${DATA_DIR}"
  chmod 700 "${DATA_DIR}"
  until pg_isready -h "${POSTGRES_PRIMARY_HOST}" -U "${POSTGRES_USER}"; do
    sleep 2
  done
  su - postgres -c "PGPASSWORD='${PGPASSWORD}' pg_basebackup -h '${POSTGRES_PRIMARY_HOST}' -D '${DATA_DIR}' -U '${POSTGRES_USER}' -Fp -Xs -P -R"
fi

exec docker-entrypoint.sh postgres -c hot_standby=on
