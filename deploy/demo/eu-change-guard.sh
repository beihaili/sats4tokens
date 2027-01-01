#!/usr/bin/env bash
# Production change guard for the Sats4Tokens / EU relay stack.
# Modeled on the relay change-guard workflow: zero-inflight order gate, Mint NUT-06 pre-flight check,
# automatic rollback Docker image tag, routing DB snapshot, managed file SHA-256 diff, and post-change verification.
#
# Strictly isolated to this stack directory; never writes outside it and never prints secrets or order IDs.
#
# Usage:
#   ./eu-change-guard.sh begin <change-id> "<one-line summary>"
#   ./eu-change-guard.sh finish <change-id>
#   ./eu-change-guard.sh status
#   ./eu-change-guard.sh abort <change-id> "<reason>"
set -euo pipefail
umask 077

STACK_DIR="${STACK_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
GUARD_ROOT="${GUARD_ROOT:-$STACK_DIR/snapshots/changes}"
ACTIVE_FILE="$GUARD_ROOT/.active"
GATEWAY_IMAGE="${GATEWAY_IMAGE:-cashu-epay:demo}"
GATEWAY_URL="${GATEWAY_URL:-http://127.0.0.1:8531}"
NEWAPI_URL="${NEWAPI_URL:-http://127.0.0.1:8530}"
MYSQL_CONTAINER="${MYSQL_CONTAINER:-cashu-demo-mysql}"

die() { echo "ERROR: $*" >&2; exit 1; }
now_utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

valid_change_id() {
  [[ "$1" =~ ^[a-z0-9][a-z0-9._-]{2,80}$ ]] || die "invalid change-id '$1' (use lowercase alnum, ., _, -)"
}

read_env_var() {
  local key="$1"
  [ -f "$STACK_DIR/.env" ] || return 0
  grep -E "^${key}=" "$STACK_DIR/.env" | tail -n 1 | cut -d= -f2- | tr -d "\"'" || true
}

check_inflight() {
  local k out
  k="$(read_env_var ADMIN_KEY)"
  [ -n "$k" ] || k="$(read_env_var EPAY_KEY)"
  [ -n "$k" ] || die "ADMIN_KEY/EPAY_KEY missing in $STACK_DIR/.env"
  out="$(printf 'url = "%s/admin"\nheader = "x-admin-key: %s"\n' "$GATEWAY_URL" "$k" | curl -fsS -m 15 -K - | python3 -c '
import json, sys, time
j = json.load(sys.stdin)
now = time.time() * 1000
orders = j.get("orders") or []
pend = sum(1 for o in orders if o.get("state") == "PENDING" and o.get("expiresAt", 0) > now)
sett = sum(1 for o in orders if o.get("state") == "SETTLING")
stuck = sum(1 for o in orders if o.get("state") == "PAID" and not (o.get("notify") or {}).get("done"))
nr = sum(1 for o in orders if (o.get("topup") or {}).get("needsRefund"))
print(f"{pend},{sett},{stuck},{nr}")
')" || die "cannot query $GATEWAY_URL/admin for in-flight check"
  unset k
  echo "$out"
}

check_mint() {
  local mint="$1"
  [ -n "$mint" ] || { echo "NO_MINT_URL"; return 1; }
  local resp code body
  resp="$(curl -sS -m 15 -w '\n%{http_code}' "${mint%/}/v1/info" 2>/dev/null || true)"
  code="$(tail -n 1 <<< "$resp")"
  body="$(sed '$d' <<< "$resp")"
  if [ "$code" != "200" ]; then
    echo "HTTP_${code:-000}"
    return 1
  fi
  python3 -c '
import json, sys
j = json.loads(sys.stdin.read())
nuts = j.get("nuts") or {}
n4 = nuts.get("4") or {}
n4_ok = (not n4.get("disabled")) and any(m.get("method") == "bolt11" and m.get("unit") == "sat" for m in (n4.get("methods") or []))
n7_ok = "7" in nuts and not (isinstance(nuts["7"], dict) and nuts["7"].get("disabled"))
n9_ok = "9" in nuts and not (isinstance(nuts["9"], dict) and nuts["9"].get("disabled"))
if not (n4_ok and n7_ok and n9_ok):
    sys.exit(1)
print("OK")
' <<< "$body" 2>/dev/null || { echo "INVALID_NUTS"; return 1; }
}

capture_hashes() {
  local out="$1"
  : > "$out"
  local f
  for f in docker-compose.yml sync-channels.sh export-upstreams.sh patch-console.py \
           backup-eu.sh health.sh model-health.py model-health.sh eu-change-guard.sh \
           eu-ops-check.py console-nginx.conf english-logs.sql; do
    if [ -f "$STACK_DIR/$f" ]; then
      (cd "$STACK_DIR" && sha256sum "$f") >> "$out"
    fi
  done
  if [ -f "$STACK_DIR/gateway/src/compare.ts" ]; then
    (cd "$STACK_DIR" && sha256sum gateway/src/compare.ts gateway/src/gateway.ts gateway/src/server.ts gateway/web/checkout.html gateway/web/checkout.js 2>/dev/null || true) >> "$out"
  fi
  sort -k2 "$out" -o "$out"
}

capture_runtime() {
  local out="$1"
  (
    cd "$STACK_DIR"
    echo "captured_at=$(now_utc)"
    docker compose ps --format '{{.Name}}\t{{.Image}}\t{{.Status}}' 2>/dev/null || true
  ) > "$out"
}

cmd_status() {
  if [ -f "$ACTIVE_FILE" ]; then
    echo "ACTIVE CHANGE GUARD:"
    cat "$ACTIVE_FILE"
  else
    echo "No active change guard in $GUARD_ROOT"
  fi
}

cmd_begin() {
  local cid="${1:-}" summary="${2:-}"
  [ -n "$cid" ] && [ -n "$summary" ] || die "usage: $0 begin <change-id> \"<summary>\""
  valid_change_id "$cid"
  mkdir -p "$GUARD_ROOT"
  chmod 700 "$GUARD_ROOT"
  [ ! -f "$ACTIVE_FILE" ] || die "another change is active: $(cat "$ACTIVE_FILE")"

  local cdir="$GUARD_ROOT/$cid"
  [ ! -e "$cdir" ] || die "change directory already exists: $cdir"

  echo "== Pre-flight gates ($cid) =="
  local inflight
  inflight="$(check_inflight)"
  echo "  in-flight orders (pending,settling,paid_without_delivery,needs_refund): $inflight"
  if [ "${ALLOW_INFLIGHT:-0}" != "1" ]; then
    IFS=',' read -r pend sett stuck _nr <<< "$inflight"
    [ "$pend" = "0" ] && [ "$sett" = "0" ] && [ "$stuck" = "0" ] \
      || die "non-zero in-flight/undelivered orders ($inflight); wait or pass ALLOW_INFLIGHT=1"
  fi

  local mint mint_state
  mint="$(read_env_var MINT_URL)"
  if mint_state="$(check_mint "$mint")"; then
    echo "  mint ($mint): $mint_state (NUT-04/07/09 verified)"
  else
    echo "  mint ($mint): FAIL ($mint_state)"
    [ "${ALLOW_DEGRADED:-0}" = "1" ] || die "mint check failed ($mint_state); refusing to guard a gateway restart without ALLOW_DEGRADED=1"
  fi

  mkdir -p "$cdir/before"
  chmod 700 "$cdir" "$cdir/before"

  local rollback_tag="cashu-epay:rollback-${cid}"
  if docker image inspect "$GATEWAY_IMAGE" >/dev/null 2>&1; then
    docker tag "$GATEWAY_IMAGE" "$rollback_tag"
    echo "  rollback image tagged: $rollback_tag"
  else
    echo "  rollback image skipped ($GATEWAY_IMAGE not present)"
  fi

  if [ -f "$STACK_DIR/.env" ]; then
    cp -p "$STACK_DIR/.env" "$cdir/before/env.bak"
    chmod 600 "$cdir/before/env.bak"
  fi

  if docker ps --format '{{.Names}}' | grep -qx "$MYSQL_CONTAINER"; then
    docker exec "$MYSQL_CONTAINER" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot --single-transaction --no-tablespaces --set-gtid-purged=OFF newapi channels abilities options' \
      | gzip -9 > "$cdir/before/db-routing.sql.gz"
    chmod 600 "$cdir/before/db-routing.sql.gz"
    echo "  DB routing snapshot saved: $cdir/before/db-routing.sql.gz"
  fi

  capture_hashes "$cdir/before-deployment.sha256"
  capture_runtime "$cdir/before-runtime.tsv"

  cat > "$cdir/meta.env" <<EOF
CHANGE_ID=$cid
STATE=active
STARTED_AT=$(now_utc)
SUMMARY=$summary
ROLLBACK_TAG=$rollback_tag
INFLIGHT_BEFORE=$inflight
MINT_STATE_BEFORE=$mint_state
EOF
  chmod 600 "$cdir/meta.env"
  printf 'change_id=%s\nstarted_at=%s\nsummary=%s\n' "$cid" "$(now_utc)" "$summary" > "$ACTIVE_FILE"
  chmod 600 "$ACTIVE_FILE"
  echo "BEGIN OK: $cid"
}

cmd_finish() {
  local cid="${1:-}"
  [ -n "$cid" ] || die "usage: $0 finish <change-id>"
  valid_change_id "$cid"
  [ -f "$ACTIVE_FILE" ] || die "no active change guard"
  grep -q "^change_id=${cid}$" "$ACTIVE_FILE" || die "active change does not match '$cid': $(cat "$ACTIVE_FILE")"

  local cdir="$GUARD_ROOT/$cid"
  capture_hashes "$cdir/after-deployment.sha256"
  capture_runtime "$cdir/after-runtime.tsv"
  diff -u "$cdir/before-deployment.sha256" "$cdir/after-deployment.sha256" > "$cdir/deployment.diff" || true

  echo "== Post-change verification ($cid) =="
  local hz
  hz="$(curl -fsS -m 10 "$GATEWAY_URL/healthz" 2>/dev/null || true)"
  echo "  gateway /healthz: ${hz:-UNREACHABLE}"
  python3 -c 'import json, sys; j = json.loads(sys.argv[1]); assert j.get("status") == "ok"' "$hz" \
    || die "gateway /healthz failed"

  local st
  st="$(curl -fsS -m 10 "$NEWAPI_URL/api/status" 2>/dev/null || true)"
  python3 -c 'import json, sys; j = json.loads(sys.argv[1]); assert j.get("success") is True' "$st" \
    || die "new-api /api/status failed"
  echo "  new-api /api/status: OK"

  if [ -x "$STACK_DIR/health.sh" ]; then
    set +e
    "$STACK_DIR/health.sh" > "$cdir/health.log" 2>&1
    local hrc=$?
    set -e
    cat "$cdir/health.log"
    echo "  health.sh exit code: $hrc"
    [ "$hrc" -ne 2 ] || die "health.sh reported FAIL (exit 2); leaving guard active for review"
    if grep -qE "catalog drift [1-9]|mint [0-9]{3}" "$cdir/health.log"; then
      [ "${ALLOW_HEALTH_WARN:-0}" = "1" ] || die "health.sh reported catalog drift or mint error; fix or pass ALLOW_HEALTH_WARN=1"
    fi
  fi

  {
    echo "STATE=complete"
    echo "FINISHED_AT=$(now_utc)"
  } >> "$cdir/meta.env"
  rm -f "$ACTIVE_FILE"
  echo "FINISH OK: $cid (diff at $cdir/deployment.diff)"
}

cmd_abort() {
  local cid="${1:-}" reason="${2:-aborted}"
  [ -n "$cid" ] || die "usage: $0 abort <change-id> \"<reason>\""
  valid_change_id "$cid"
  [ -f "$ACTIVE_FILE" ] || die "no active change guard"
  grep -q "^change_id=${cid}$" "$ACTIVE_FILE" || die "active change does not match '$cid'"
  local cdir="$GUARD_ROOT/$cid"
  {
    echo "STATE=aborted"
    echo "ABORTED_AT=$(now_utc)"
    echo "ABORT_REASON=$reason"
  } >> "$cdir/meta.env"
  rm -f "$ACTIVE_FILE"
  echo "ABORT OK: $cid (no automatic rollback performed; snapshots preserved in $cdir)"
}

case "${1:-}" in
  begin)  shift; cmd_begin "$@" ;;
  finish) shift; cmd_finish "$@" ;;
  status) cmd_status ;;
  abort)  shift; cmd_abort "$@" ;;
  *)      die "usage: $0 {begin|finish|status|abort} ..." ;;
esac
