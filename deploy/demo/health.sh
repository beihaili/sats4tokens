#!/usr/bin/env bash
# Read-only health check for the demo/relay stack. Install at $EU_STACK_DIR/health.sh (mode 700); no arguments.
# Prints one screen of counts and states, never an order id, key, token, NWC string, invoice, or IP.
# Last line: OK, WARN <reasons> (exit 1) or FAIL <reasons> (exit 2; FAIL wins). Changes nothing.
# Pair with a daily timer/cron that forwards non-zero output to your configured alerting hook.
set -uo pipefail
cd "${EU_STACK_DIR:-/opt/cashu-epay-demo}" || { echo "FAIL no stack dir"; exit 2; }
BACKUPS="${EU_BACKUP_DIR:-/root/eu-backups}"
MINT_ERR_WARN="${MINT_ERR_WARN:-3}"
PROBE_USER_ID="${PROBE_USER_ID:-6}"
OPS_CHECK="${EU_OPS_CHECK:-$PWD/eu-ops-check.py}"

read_env() {
  local key="$1"
  [ -f .env ] || return 0
  grep -E "^${key}=" .env | tail -1 | cut -d= -f2- | tr -d "\"'" || true
}

WARN=(); FAIL=()
warn() { WARN+=("$1"); }
fail() { FAIL+=("$1"); }
since=24h

echo "== EU health $(date -u +%FT%TZ)"

# 1) containers
for c in cashu-demo-newapi cashu-demo-gateway cashu-demo-mysql cashu-demo-console cashu-demo-tunnel-named; do
  s=$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}-{{end}} {{.RestartCount}} {{.State.StartedAt}}' "$c" 2>/dev/null) \
    || { echo "  $c MISSING"; fail "$c missing"; continue; }
  read -r st he rc started <<< "$s"
  printf '  %-24s %-8s health=%-9s restarts=%s since %s\n' "$c" "$st" "$he" "$rc" "${started%.*}"
  [ "$st" = running ] || fail "$c $st"
  [ "$he" = unhealthy ] && fail "$c unhealthy"
  [ $(( $(date +%s) - $(date -d "$started" +%s) )) -lt 86400 ] && warn "$c started ${started%.*}Z"
done

# 2) disk
use=$(df --output=pcent / | tail -1 | tr -dc 0-9)
echo "  disk / ${use}%"
[ "$use" -ge 85 ] && fail "disk ${use}%"

# 3) backups
last=$(tail -n 1 "$BACKUPS/backup.log" 2>/dev/null || echo "none")
newest=$(ls -t "$BACKUPS"/eu-newapi-*.sql.gz 2>/dev/null | head -1)
if [ -n "$newest" ]; then
  age_h=$(( ( $(date +%s) - $(stat -c %Y "$newest") ) / 3600 ))
  echo "  backup: newest ${age_h}h old · log: $last"
  [ "$age_h" -gt 26 ] && warn "backup ${age_h}h old"
else
  echo "  backup: none · log: $last"; warn "no backup"
fi
case "$last" in *" ok "*) ;; *) warn "backup log not ok" ;; esac

# 4) gateway log, last 24h (counts only)
G=$(docker logs --since $since cashu-demo-gateway 2>&1)
n() { [ -z "$G" ] && echo 0 || grep -ciE "$1" <<< "$G"; }
pbe=$(n '^tick .*Payment backend error')
err=$( [ -z "$G" ] && echo 0 || { grep -iE '^(tick |💥)|failed \(#|top-up paid but NOT applied' <<< "$G" | grep -civ '^tick .*Payment backend error' || true; } )
minterr=$( [ -z "$G" ] && echo 0 || { grep -iE '^tick ' <<< "$G" | grep -civ 'Payment backend error' || true; } )
sub=$(n 'subscription error'); r429=$(n '\b429\b'); low=$(n 'key pool low'); nr=$(n 'needs a refund|needsRefund')
orders=$(n 'key order|top-up of token'); paid=$(n 'paid via (lightning|cashu)'); keys=$(n 'key created|top-up added')
echo "  gateway 24h: orders=$orders paid=$paid keys/top-ups made=$keys · errors=$err (+$sub ws drops, expired-quote-pbe=$pbe) 429=$r429 pool-low=$low needs-refund=$nr"
[ "$r429" -gt 0 ] && warn "429 from mint ×$r429"
[ "$low" -gt 0 ] && warn "key pool low logged"
[ "$nr" -gt 0 ] && warn "needs refund in log ×$nr"
[ "$err" -ge 20 ] && warn "gateway errors $err"

# 4b) new-api error logs (type 5), last 24h: separate real customer errors from synthetic probe history
E=$(docker exec -i cashu-demo-mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B newapi' 2>/dev/null <<SQL
SELECT CONCAT(k, '×', COUNT(*)) FROM (
  SELECT CONCAT(IFNULL(JSON_UNQUOTE(JSON_EXTRACT(other,'$.status_code')),'?'), '/', IFNULL(JSON_UNQUOTE(JSON_EXTRACT(other,'$.error_type')),'?')) k
  FROM logs WHERE type = 5 AND user_id <> ${PROBE_USER_ID} AND created_at > UNIX_TIMESTAMP() - 86400) t GROUP BY k ORDER BY COUNT(*) DESC;
SQL
)
EP=$(docker exec -i cashu-demo-mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B newapi' 2>/dev/null <<< "SELECT COUNT(*) FROM logs WHERE type = 5 AND user_id = ${PROBE_USER_ID} AND created_at > UNIX_TIMESTAMP() - 86400;")
if [ $? -ne 0 ]; then echo "  new-api errors 24h: unreadable"; warn "error log unreadable"
else
  ne=$(awk -F '×' '{ total += $NF } END { print total + 0 }' <<< "$E")
  pe="${EP:-0}"
  echo "  new-api errors 24h: customer=$ne$( [ -n "$E" ] && echo " ($(paste -sd' ' - <<< "$E"))") · probe-history=$pe"
  [ "$ne" -ge 10 ] && warn "new-api customer errors $ne"
  grep -qE '^(401|402|403|429)/' <<< "$E" && warn "new-api customer 401/402/403/429 errors"
fi

# 4c) auto-disabled channels (status=3) & model-health.json failures
S3=$(docker exec -i cashu-demo-mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B newapi' 2>/dev/null <<< 'SELECT COUNT(*) FROM channels WHERE status = 3;')
if [ -n "$S3" ] && [[ "$S3" =~ ^[0-9]+$ ]]; then
  echo "  channels auto-disabled (status=3): $S3"
  [ "$S3" -gt 0 ] && warn "auto-disabled channels ×$S3"
else
  echo "  channels auto-disabled (status=3): unreadable"; warn "channels status unreadable"
fi
if [ -f model-health.json ]; then
  MHF=$(python3 -c 'import json; d=json.load(open("model-health.json")); m=d.get("models",d); print(sum(1 for v in m.values() if isinstance(v,dict) and (v.get("fails",0)>0 or v.get("disabled"))))' 2>/dev/null || echo ERR)
  echo "  model-health failing/disabled: $MHF"
  if [ "$MHF" = ERR ]; then warn "model-health.json unreadable"
  elif [ "$MHF" -gt 0 ]; then warn "model-health failing ×$MHF"
  fi
fi

# 5) tunnel reconnects, last 24h
T=$(docker logs --since $since cashu-demo-tunnel-named 2>&1)
rec=$( [ -z "$T" ] && echo 0 || grep -ciE 'Retrying connection|Connection terminated' <<< "$T")
echo "  tunnel 24h: reconnects=$rec"
[ "$rec" -gt 10 ] && warn "tunnel reconnects $rec"

# 6) public endpoints (read from SHOP_URL / CONSOLE_URL in .env)
SHOP_URL="${SHOP_URL:-$(read_env SHOP_URL)}"
CONSOLE_URL="${CONSOLE_URL:-$(read_env CONSOLE_URL)}"
PUB_URLS=()
[ -n "$SHOP_URL" ] && PUB_URLS+=("${SHOP_URL%/}/healthz" "${SHOP_URL%/}/api/shop")
[ -n "$CONSOLE_URL" ] && PUB_URLS+=("${CONSOLE_URL%/}/api/status")
for u in "${PUB_URLS[@]}"; do
  r=$(curl -s -o /dev/null -m 15 -w '%{http_code} %{time_total}s' "$u")
  echo "  $u → $r"
  [ "${r%% *}" = 200 ] || fail "$u ${r%% *}"
done

# 6b) the mint (third party: issues and settles Lightning invoices)
MINT=$(read_env MINT_URL)
if [ -z "$MINT" ]; then echo "  mint: no MINT_URL in .env"; warn "mint unknown"
else
  R=$(curl -s -m 15 -w '\n%{http_code} %{time_total}s' "${MINT%/}/v1/info")
  code=$(tail -n 1 <<< "$R")
  sed '$d' <<< "$R" | python3 -c 'import json, sys; j = json.load(sys.stdin); sys.exit(0 if isinstance(j, dict) and "nuts" in j else 1)' 2>/dev/null \
    && up=1 || up=0
  echo "  mint ${MINT%/}/v1/info → $code$( [ $up = 1 ] || echo ' (not mint info)') · failed mint checks 24h: $minterr (expired-quote-pbe=$pbe)"
  [ $up = 1 ] || warn "mint ${code%% *}"
  [ $up = 0 ] && [ "$pbe" -gt 0 ] && warn "mint pbe during outage ×$pbe"
fi
[ "$minterr" -ge "$MINT_ERR_WARN" ] && warn "mint check errors $minterr"

# 7) admin summary (key read from .env, sent to curl on stdin, never printed or in argv)
K=$(read_env ADMIN_KEY)
[ -n "$K" ] || K=$(read_env EPAY_KEY)
A=$(printf 'url = "http://127.0.0.1:8531/admin"\nheader = "x-admin-key: %s"\n' "$K" | curl -s -m 15 -K -)
unset K
S=$(python3 -c '
import json, sys, time
try: j = json.loads(sys.stdin.read())
except Exception: print("ERR"); sys.exit()
now = time.time() * 1000
os_ = [o for o in j.get("orders", []) if o.get("kind") in ("key", "keytopup")]
pend = sum(1 for o in os_ if o.get("state") == "PENDING" and o.get("expiresAt", 0) > now)
sett = sum(1 for o in os_ if o.get("state") == "SETTLING")
stuck = sum(1 for o in os_ if o.get("state") == "PAID" and not (o.get("notify") or {}).get("done"))
nr = sum(1 for o in os_ if (o.get("topup") or {}).get("needsRefund"))
p = j.get("pool") or {}
st = j.get("stable") or {}
f = lambda x: "?" if x is None else "%.2f" % x
print(f(p.get("available")), f(p.get("pending")), f(p.get("alert")), pend, sett, stuck, nr, int(st.get("unmatched") or 0), j.get("fiat", "?"))
' <<< "$A")
unset A
if [ "$S" = ERR ] || [ -z "$S" ]; then
  echo "  admin: unreadable"; warn "admin unreadable"
else
  read -r av pe al pend sett stuck nr unm fiat <<< "$S"
  echo "  pool: available=$av pending=$pe alert=$al $fiat · open orders: pending=$pend settling=$sett paid-without-key=$stuck · needs-refund=$nr · stable-unmatched=$unm"
  if [ "$av" = "?" ]; then
    warn "pool available unknown"
  else
    python3 -c "import sys; v=float('$av'); sys.exit(2 if v < float('${POOL_FAIL_EUR:-100}') else (1 if v < float('${POOL_WARN_EUR:-150}') else 0))"
    prc=$?
    [ "$prc" -eq 2 ] && fail "pool_available_eur=$av (< ${POOL_FAIL_EUR:-100})"
    [ "$prc" -eq 1 ] && warn "pool_available_eur=$av (< ${POOL_WARN_EUR:-150})"
  fi
  [ "$stuck" -gt 0 ] && fail "paid without key/top-up ×$stuck"
  [ "$nr" -gt 0 ] && fail "needs refund ×$nr"
  [ "$unm" -gt 0 ] && fail "stable unmatched ×$unm"
fi

if [ -f "$OPS_CHECK" ]; then
  OPS_ARGS=(--json --skip-public)
  [ "${SKIP_CATALOG_CHECK:-0}" = "1" ] && OPS_ARGS+=(--skip-catalog)
  OPS_JSON="$(python3 "$OPS_CHECK" "${OPS_ARGS[@]}" 2>/dev/null || true)"
  if [ -z "$OPS_JSON" ]; then
    echo "  ops-check: unreadable"; warn "eu-ops-check unreadable"
  else
    while IFS= read -r line; do
      case "$line" in
        PRINT\ *) echo "  ${line#PRINT }" ;;
        WARN\ *)  warn "${line#WARN }" ;;
        FAIL\ *)  fail "${line#FAIL }" ;;
      esac
    done < <(OPS_JSON="$OPS_JSON" python3 - <<'PY'
import json, os, sys
try:
    d = json.loads(os.environ.get("OPS_JSON", ""))
except Exception:
    print("PRINT ops-check: invalid JSON")
    print("WARN eu-ops-check invalid JSON")
    sys.exit(0)

cmp_ = d.get("compare") or {}
pat = d.get("pat") or {}
mint = d.get("mint") or {}
r = d.get("routing") or {}
mh = r.get("model_health") or {}
guard = d.get("guard") or {}
cat = d.get("catalog")

print(
    "PRINT ops-check ({verdict}): compare={cdate}({cage}d) · "
    "pat_never={pnever} days_left={pdays} · "
    "nuts=4:{n4}/7:{n7}/9:{n9}/17:{n17} · guard_active={gact}".format(
        verdict=d.get("verdict", "?"),
        cdate=cmp_.get("date", "?"),
        cage=cmp_.get("age_days", "?"),
        pnever=pat.get("never_expires", "?"),
        pdays=pat.get("days_left", "-"),
        n4=mint.get("nut4"),
        n7=mint.get("nut7"),
        n9=mint.get("nut9"),
        n17=mint.get("nut17"),
        gact=guard.get("active", False),
    )
)
print(
    "PRINT routing-check: probe_gap={pg} · single_autoban={sa} · "
    "cb_open_ch={cbc} · mh_cb_open={mcb} · mh_stale={mst}".format(
        pg=len(r.get("probe_gap", [])),
        sa=len(r.get("single_route_autoban", [])),
        cbc=r.get("cb_open_channels", []),
        mcb=len(mh.get("cb_open", [])),
        mst=len(mh.get("stale_gt_8h", [])),
    )
)
if isinstance(cat, dict) and cat.get("checked"):
    print(
        "PRINT catalog: main={cn} · EU={eu} · drift={dr} · hidden_excluded={he}".format(
            cn=cat.get("cn_models"),
            eu=cat.get("eu_models"),
            dr=cat.get("drift_count"),
            he=len(cat.get("hidden_excluded", [])),
        )
    )

SKIP_PREFIXES = (
    "container ",
    "disk /",
    "latest backup",
    "no eu-newapi backup",
    "auto-disabled channels status=3",
    "model-health failing",
    "pool_available_eur=",
    "paid_without_delivery=",
    "needs_refund=",
    "stable_unmatched=",
    "mint ",
)
for f in d.get("failures") or []:
    if f.startswith("mint ") and "missing required NUTs" in f:
        print(f"FAIL {f}")
    elif not f.startswith(SKIP_PREFIXES):
        print(f"FAIL {f}")
for w in d.get("warnings") or []:
    if not w.startswith(SKIP_PREFIXES):
        print(f"WARN {w}")
PY
    )
  fi
elif [ "${SKIP_CATALOG_CHECK:-0}" != "1" ]; then
  CAT=$(python3 -c '
import json, os, sys, urllib.request
F = ("quota_type", "model_ratio", "completion_ratio", "cache_ratio", "create_cache_ratio", "model_price", "billing_mode", "billing_expr")
def load(u):
    with urllib.request.urlopen(u, timeout=15) as r:
        return {m["model_name"]: m for m in json.load(r)["data"]}
try: cn, eu = load(sys.argv[1]), load(sys.argv[2])
except Exception: print("ERR"); sys.exit()
local_model = os.environ.get("EU_LOCAL_MODEL", "").strip()
exempt = {local_model} if local_model else set()
shared = set(cn) & set(eu)
diff = sorted(((set(cn) ^ set(eu)) - exempt) | {m for m in shared if any(cn[m].get(f) != eu[m].get(f) for f in F)})
print(len(cn), len(eu), len(diff), ",".join(diff[:3]) + ("…" if len(diff) > 3 else ""))
' "${CN_PRICING_URL:-http://127.0.0.1:3000/api/pricing}" "${EU_PRICING_URL:-http://127.0.0.1:8530/api/pricing}")
  if [ "$CAT" = ERR ] || [ -z "$CAT" ]; then echo "  catalog: unreadable"; warn "catalog unreadable"
  else
    read -r ncn neu ndiff names <<< "$CAT"
    echo "  catalog: main site $ncn models · EU $neu · differing $ndiff${names:+ ($names)}"
    [ "$ndiff" -eq 0 ] || warn "catalog drift $ndiff (${names})"
  fi
fi

if [ ${#FAIL[@]} -gt 0 ]; then echo "FAIL $(IFS=';'; echo "${FAIL[*]}${WARN[*]:+;${WARN[*]}}")"; exit 2; fi
if [ ${#WARN[@]} -gt 0 ]; then echo "WARN $(IFS=';'; echo "${WARN[*]}")"; exit 1; fi
echo "OK"
