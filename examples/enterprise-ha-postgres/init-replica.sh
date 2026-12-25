#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${PGDATA:-/var/lib/postgresql/18/docker}"
DATA_DIR_NO_SLASH="${DATA_DIR}"
while [[ "${DATA_DIR_NO_SLASH}" == */ ]]; do
  DATA_DIR_NO_SLASH="${DATA_DIR_NO_SLASH%/}"
done
if [ -z "${DATA_DIR_NO_SLASH}" ] || [ -L "${DATA_DIR_NO_SLASH}" ]; then
  echo "ERROR: Refusing symlink or root DATA_DIR=${DATA_DIR}" >&2
  exit 1
fi
CANON_DIR="$(realpath -m -- "${DATA_DIR}")"
case "${CANON_DIR}" in
  /var/lib/postgresql/*)
    subpath="${CANON_DIR#/var/lib/postgresql/}"
    if [ -z "${subpath}" ] || [ "${subpath}" = "/" ]; then
      echo "ERROR: Refusing empty subpath in DATA_DIR=${DATA_DIR}" >&2
      exit 1
    fi
    ;;
  *)
    echo "ERROR: Refusing to initialize unsafe DATA_DIR=${DATA_DIR} (resolved: ${CANON_DIR})" >&2
    exit 1
    ;;
esac
DATA_DIR="${CANON_DIR}"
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
  # Connect with the dedicated least-privilege REPLICATION-only role provisioned on the primary.
  gosu postgres pg_basebackup -h "$POSTGRES_PRIMARY_HOST" -D "$DATA_DIR" -U "$POSTGRES_USER" -Fp -Xs -P -R
fi

unset PGPASSWORD
exec docker-entrypoint.sh postgres -c hot_standby=on -c shared_preload_libraries=pg_stat_statements -c track_io_timing=on -c track_functions=all
