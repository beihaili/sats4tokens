#!/usr/bin/env bash
# Daily backup for the relay/demo stack. Run as root from cron/systemd timer.
# Writes to $EU_BACKUP_DIR (dir 700, files 600), keeps 14 days, one log line per run in backup.log.
# Copies stay local unencrypted (root-only). Anything copied off-host must be encrypted first (e.g. age).
# Strictly isolated to this stack directory.
set -euo pipefail
umask 077

STACK="${EU_STACK_DIR:-/opt/cashu-epay-demo}"
GATEWAY_DATA=$(grep -E "^GATEWAY_DATA=" "$STACK/.env" | tail -1 | cut -d= -f2- | tr -d "\"'")
WALLET_DIR="$STACK/data/${GATEWAY_DATA:?GATEWAY_DATA missing in .env}"
OUT="${EU_BACKUP_DIR:-/root/eu-backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"
TS=$(date -u +%Y%m%d-%H%M)
LOG="$OUT/backup.log"

mkdir -p "$OUT"
chmod 700 "$OUT"

log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }

notify_failure() {
  local reason="$1"
  local gate="${ALERT_GATE:-$STACK/monitor/alert-gate.sh}"
  local notifier="${NOTIFY_SCRIPT:-$STACK/monitor/notify.sh}"
  local msg="EU backup failed: ${reason}"
  if [ -x "$gate" ]; then
    printf '%s\n' "$msg" | \
      ALERT_BYPASS_BUDGET=1 \
      NOTIFY_SOURCE="${NOTIFY_SOURCE:-backup-eu.sh}" \
      ALERT_GATE_STATE="${ALERT_GATE_STATE:-$STACK/monitor/state/alert-gate.state}" \
      BARK_KEY_FILE="${BARK_KEY_FILE:-$STACK/secrets/bark-key}" \
      SENDKEY_FILE="${SENDKEY_FILE:-$STACK/secrets/serverchan-sendkey}" \
      PUSHPLUS_TOKEN_FILE="${PUSHPLUS_TOKEN_FILE:-$STACK/secrets/pushplus-token}" \
      "$gate" critical "${BACKUP_DEDUP_KEY:-eu-backup-failed}" "EU backup failed" - >/dev/null 2>&1 || true
  elif [ -x "$notifier" ]; then
    printf '%s\n' "$msg" | \
      NOTIFY_SOURCE="${NOTIFY_SOURCE:-backup-eu.sh}" \
      BARK_KEY_FILE="${BARK_KEY_FILE:-$STACK/secrets/bark-key}" \
      SENDKEY_FILE="${SENDKEY_FILE:-$STACK/secrets/serverchan-sendkey}" \
      PUSHPLUS_TOKEN_FILE="${PUSHPLUS_TOKEN_FILE:-$STACK/secrets/pushplus-token}" \
      "$notifier" critical "EU backup failed" - >/dev/null 2>&1 || true
  fi
}

fail() {
  trap - ERR
  local reason="$*"
  log "FAIL $reason"
  notify_failure "$reason"
  rm -f "$OUT"/.tmp-*
  exit 1
}
trap 'fail "line $LINENO"' ERR

# 1) new-api database. Password stays inside the container via MYSQL_PWD.
DB="$OUT/eu-newapi-$TS.sql.gz"
docker exec cashu-demo-mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot --single-transaction --routines --triggers --databases newapi' \
  | gzip -9 > "$OUT/.tmp-db.gz"
gzip -t "$OUT/.tmp-db.gz" || fail "mysqldump gzip corrupt"
tail_line="$(gzip -dc "$OUT/.tmp-db.gz" | tail -n 1 || true)"
printf '%s\n' "$tail_line" | grep -q 'Dump completed' || fail "mysqldump incomplete"
mv "$OUT/.tmp-db.gz" "$DB"

# 2) gateway ledger (wallet proofs = money) + funnel + .env. Seed stays backed up offline separately.
[ -s "$WALLET_DIR/ledger.json" ] || fail "no ledger.json in $WALLET_DIR"
LEDGER_REL="${WALLET_DIR#$STACK/}/ledger.json"
FUNNEL_REL="${WALLET_DIR#$STACK/}/funnel.json"
FILES="$OUT/eu-gateway-$TS.tgz"
tar -czf "$OUT/.tmp-files.tgz" -C "$STACK" "$LEDGER_REL" "$FUNNEL_REL" .env
tar -xzOf "$OUT/.tmp-files.tgz" "$LEDGER_REL" | python3 -m json.tool >/dev/null 2>&1 \
  || fail "ledger.json failed JSON validation in archive"
mv "$OUT/.tmp-files.tgz" "$FILES"
chmod 600 "$DB" "$FILES"

# 3) retention
find "$OUT" -maxdepth 1 -type f \( -name 'eu-newapi-*.sql.gz' -o -name 'eu-gateway-*.tgz' \) -mtime +"$KEEP_DAYS" -delete

log "ok db=$(du -h "$DB" | cut -f1) files=$(du -h "$FILES" | cut -f1) $TS"
