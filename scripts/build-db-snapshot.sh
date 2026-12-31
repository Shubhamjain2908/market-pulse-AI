#!/usr/bin/env bash
# Build pre-made DB snapshots for Nginx X-Accel-Redirect delivery.
# Run from cron twice a day (08:00 and 20:00 IST).
set -euo pipefail

BACKUP_DIR="/var/backups/market-pulse-ai"
LOCK_FILE="${BACKUP_DIR}/.snapshot.lock"
REPO_ROOT="/home/ubuntu/market-pulse-ai"
DATA_DIR="${REPO_ROOT}/data"
SOURCE_DB="${DATA_DIR}/market-pulse.db"
CUE_DB_DIR="/home/ubuntu/cue/db"

MAIN_STAGE="${BACKUP_DIR}/stage-market"
MAIN_TMP="${BACKUP_DIR}/.market-pulse-data.tmp.zip"
MAIN_FINAL="${BACKUP_DIR}/market-pulse-data.zip"
CUE_STAGE="${BACKUP_DIR}/stage-cue"
CUE_TMP="${BACKUP_DIR}/.cue-data.tmp.zip"
CUE_FINAL="${BACKUP_DIR}/cue-data.zip"

mkdir -p "${BACKUP_DIR}"

exec 200>"${LOCK_FILE}"
flock -n 200 || exit 0

cleanup() {
  rm -rf "${MAIN_STAGE}" "${CUE_STAGE}" "${MAIN_TMP}" "${CUE_TMP}"
}
trap cleanup EXIT

# Need room for the SQLite backup and the zip.
avail_kb="$(df -Pk "${BACKUP_DIR}" | awk 'NR==2 {print $4}')"
if [ "${avail_kb}" -lt 1572864 ]; then
  echo "Not enough free disk space in ${BACKUP_DIR}" >&2
  exit 1
fi

# Main market-pulse snapshot (keeps data/ path for deploy/pull-db.sh).
rm -rf "${MAIN_STAGE}"
mkdir -p "${MAIN_STAGE}/data"
sqlite3 "${SOURCE_DB}" ".backup '${MAIN_STAGE}/data/market-pulse.db'"
for f in backfill_errors.json quality_garp_funnel.jsonl trading.db; do
  if [ -f "${DATA_DIR}/${f}" ]; then
    cp -p "${DATA_DIR}/${f}" "${MAIN_STAGE}/data/"
  fi
done
(cd "${MAIN_STAGE}" && nice -n 19 ionice -c 3 zip -r -1 "${MAIN_TMP}" data/)
mv -f "${MAIN_TMP}" "${MAIN_FINAL}"
chmod 644 "${MAIN_FINAL}"

# CUE snapshot (keeps db/ path). CUE is a separate app on this VM.
if [ -d "${CUE_DB_DIR}" ]; then
  rm -rf "${CUE_STAGE}"
  mkdir -p "${CUE_STAGE}/db"
  sqlite3 "${CUE_DB_DIR}/cue.db" ".backup '${CUE_STAGE}/db/cue.db'"
  (cd "${CUE_STAGE}" && nice -n 19 ionice -c 3 zip -r -1 "${CUE_TMP}" db/)
  mv -f "${CUE_TMP}" "${CUE_FINAL}"
  chmod 644 "${CUE_FINAL}"
fi
