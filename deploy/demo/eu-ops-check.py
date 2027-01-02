#!/usr/bin/env python3
"""Read-only declarative health, drift, and ops-readiness observer for the Sats4Tokens / EU stack.

Modeled after a declarative read-only observer:
- Never mutates DB, containers, or files; never prints keys, tokens, order IDs, or RPC secrets.
- Checks:
  1. 5 stack containers (running / healthy)
  2. Gateway /healthz (status=ok, mintReady, open orders)
  3. Local /admin pool balance (warn < 150 EUR, fail < 100 EUR) & stable.unmatched == 0
  4. Public HTTPS endpoints for SHOP_URL (/healthz) and CONSOLE_URL (/api/status)
  5. Configured Mint NUT-04 (bolt11/sat), NUT-07, NUT-09, NUT-17
  6. Keyshop access token expiry in user_access_tokens (warns <= 14d, fails if expired)
  7. src/compare.ts CHECKED staleness (>= 25d warn, > 30d fail)
  8. Backup freshness (<= 26h) & dynamic GATEWAY_DATA wiring in backup-eu.sh
  9. Routing, probe coverage, single-route auto_ban, circuit-breaker open channels, and model-health.json
 10. Active change-guard lock detection (warns if stale > 2h)
 11. Optional catalog drift between upstream and EU pricing (excluding model-health hidden models)

Exit codes: 0 = OK, 1 = WARN, 2 = FAIL.
"""
from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

STACK_DIR = Path(os.environ.get("EU_STACK_DIR", Path(__file__).resolve().parent))
BACKUP_DIR = Path(os.environ.get("EU_BACKUP_DIR", "/root/eu-backups"))
GATEWAY_URL = os.environ.get("GATEWAY_URL", "http://127.0.0.1:8531").rstrip("/")
EU_PRICING_URL = os.environ.get("EU_PRICING_URL", "http://127.0.0.1:8530/api/pricing")
CN_PRICING_URL = os.environ.get("CN_PRICING_URL", "http://127.0.0.1:3000/api/pricing")
EU_LOCAL_MODEL = os.environ.get("EU_LOCAL_MODEL", "")
PROBE_EXEMPT_MODELS = {
    m.strip() for m in os.environ.get("PROBE_EXEMPT_MODELS", "claude-haiku-4-5").split(",") if m.strip()
}
MYSQL_CONTAINER = os.environ.get("MYSQL_CONTAINER", "cashu-demo-mysql")
COMPARE_WARN_DAYS = int(os.environ.get("COMPARE_WARN_DAYS", "25"))
COMPARE_STALE_DAYS = int(os.environ.get("COMPARE_STALE_DAYS", "30"))
POOL_WARN_EUR = float(os.environ.get("POOL_WARN_EUR", "150"))
POOL_FAIL_EUR = float(os.environ.get("POOL_FAIL_EUR", "100"))
PAT_WARN_DAYS = int(os.environ.get("PAT_WARN_DAYS", "14"))
CONTAINERS = (
    "cashu-demo-newapi",
    "cashu-demo-gateway",
    "cashu-demo-mysql",
    "cashu-demo-console",
    "cashu-demo-tunnel-named",
)


def _csv_set(raw: str) -> set[str]:
    return {m.strip() for m in raw.split(",") if m.strip()}


def read_env(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not path.is_file():
        return out
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def fetch_json(url: str, timeout: int = 12, headers: dict[str, str] | None = None) -> tuple[int, Any, str | None]:
    req_headers = {
        "accept": "application/json",
        "user-agent": os.environ.get("OPS_HTTP_UA", "sats4tokens-ops-check/1.0"),
    }
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read().decode("utf-8", errors="replace")
            return r.status, json.loads(body), None
    except urllib.error.HTTPError as e:
        return e.code, None, f"HTTP {e.code}"
    except Exception as e:
        return 0, None, str(e)


def run_cmd(args: list[str], stdin_data: str | None = None, timeout: int = 15) -> tuple[int, str, str]:
    try:
        p = subprocess.run(
            args,
            input=stdin_data,
            text=True,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        return p.returncode, p.stdout.strip(), p.stderr.strip()
    except Exception as e:
        return 1, "", str(e)


def check_containers(warns: list[str], fails: list[str]) -> dict[str, Any]:
    res: dict[str, Any] = {}
    for name in CONTAINERS:
        rc, out, _ = run_cmd([
            "docker", "inspect", "-f",
            "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}-{{end}}|{{.RestartCount}}",
            name,
        ])
        if rc != 0 or not out:
            res[name] = {"status": "missing"}
            fails.append(f"container {name} missing")
            continue
        parts = out.split("|")
        status, health, restarts = parts[0], parts[1], int(parts[2])
        res[name] = {"status": status, "health": health, "restarts": restarts}
        if status != "running":
            fails.append(f"container {name} {status}")
        elif health == "unhealthy":
            fails.append(f"container {name} unhealthy")
    return res


def check_healthz(warns: list[str], fails: list[str]) -> dict[str, Any]:
    code, data, err = fetch_json(f"{GATEWAY_URL}/healthz", timeout=10)
    if code != 200 or not isinstance(data, dict) or data.get("status") != "ok":
        fails.append(f"gateway /healthz failed ({err or code})")
        return {"ok": False, "error": err or f"HTTP {code}"}
    if not data.get("mintReady", True):
        warns.append(f"gateway degraded: mint not ready ({data.get('mintError') or 'unknown'})")
    oo = data.get("openOrders") or {}
    if oo.get("paidWithoutDelivery", 0) > 0:
        fails.append(f"paid_without_delivery={oo['paidWithoutDelivery']}")
    if oo.get("needsRefund", 0) > 0:
        fails.append(f"needs_refund={oo['needsRefund']}")
    return {"ok": True, **data}


def check_pool(env: dict[str, str], warns: list[str], fails: list[str]) -> dict[str, Any]:
    admin_key = os.environ.get("ADMIN_KEY") or env.get("ADMIN_KEY") or os.environ.get("EPAY_KEY") or env.get("EPAY_KEY") or ""
    if not admin_key:
        warns.append("admin pool unchecked (ADMIN_KEY missing)")
        return {"checked": False, "reason": "missing ADMIN_KEY"}
    code, data, err = fetch_json(f"{GATEWAY_URL}/admin", timeout=12, headers={"x-admin-key": admin_key})
    if code != 200 or not isinstance(data, dict):
        warns.append(f"admin pool unreadable ({err or code})")
        return {"checked": False, "error": err or f"HTTP {code}"}
    pool = data.get("pool") or {}
    stable = data.get("stable") or {}
    avail_raw = pool.get("available")
    owed_raw = pool.get("owed")
    pending_raw = pool.get("pending")
    fiat = str(data.get("fiat") or "eur").lower()
    unmatched = int(stable.get("unmatched") or 0)
    if unmatched > 0:
        fails.append(f"stable_unmatched={unmatched}")
    if not isinstance(avail_raw, (int, float)):
        warns.append("admin pool available missing")
        return {"checked": False, "stable_unmatched": unmatched}
    avail = round(float(avail_raw), 2)
    owed = round(float(owed_raw), 2) if isinstance(owed_raw, (int, float)) else None
    pending = round(float(pending_raw), 2) if isinstance(pending_raw, (int, float)) else None
    if avail < POOL_FAIL_EUR:
        fails.append(f"pool_available_eur={avail:.2f} (< {POOL_FAIL_EUR:.0f})")
    elif avail < POOL_WARN_EUR:
        warns.append(f"pool_available_eur={avail:.2f} (< {POOL_WARN_EUR:.0f})")
    return {
        "checked": True,
        "available_eur": avail,
        "owed_eur": owed,
        "pending_eur": pending,
        "fiat": fiat,
        "stable_unmatched": unmatched,
    }


def check_public_endpoints(env: dict[str, str], warns: list[str], fails: list[str]) -> dict[str, Any]:
    shop_url = (os.environ.get("SHOP_URL") or env.get("SHOP_URL") or "").strip().rstrip("/")
    console_url = (os.environ.get("CONSOLE_URL") or env.get("CONSOLE_URL") or "").strip().rstrip("/")
    if not shop_url and not console_url:
        return {"checked": False, "reason": "SHOP_URL and CONSOLE_URL unset"}
    info: dict[str, Any] = {"checked": True}
    if shop_url:
        url = f"{shop_url}/healthz"
        code, data, err = fetch_json(url, timeout=15)
        ok = code == 200 and isinstance(data, dict) and data.get("status") == "ok"
        info["shop_healthz"] = {"url": url, "ok": ok, "http": code, "error": err}
        if not ok:
            fails.append(f"public {url} failed ({err or code})")
    if console_url:
        url = f"{console_url}/api/status"
        code, data, err = fetch_json(url, timeout=15)
        ok = code == 200 and isinstance(data, dict)
        info["console_status"] = {"url": url, "ok": ok, "http": code, "error": err}
        if not ok:
            fails.append(f"public {url} failed ({err or code})")
    return info


def check_mint(mint_url: str, warns: list[str], fails: list[str]) -> dict[str, Any]:
    if not mint_url:
        warns.append("MINT_URL missing in .env")
        return {"ok": False, "error": "missing"}
    code, data, err = fetch_json(f"{mint_url.rstrip('/')}/v1/info", timeout=15)
    if code != 200 or not isinstance(data, dict) or not isinstance(data.get("nuts"), dict):
        warns.append(f"mint {mint_url} /v1/info unhealthy ({err or code})")
        return {"ok": False, "url": mint_url, "http": code, "error": err or "not NUT-06 JSON"}
    nuts = data["nuts"]
    n4 = nuts.get("4") or {}
    n4_ok = (not n4.get("disabled")) and any(
        m.get("method") == "bolt11" and m.get("unit") == "sat" for m in (n4.get("methods") or [])
    )
    n7_ok = "7" in nuts and not (isinstance(nuts["7"], dict) and nuts["7"].get("disabled"))
    n9_ok = "9" in nuts and not (isinstance(nuts["9"], dict) and nuts["9"].get("disabled"))
    n17_ok = "17" in nuts
    ok = n4_ok and n7_ok and n9_ok
    if not ok:
        fails.append(f"mint {mint_url} missing required NUTs (4={n4_ok},7={n7_ok},9={n9_ok})")
    return {
        "ok": ok,
        "url": mint_url,
        "name": data.get("name"),
        "version": data.get("version"),
        "nut4": n4_ok,
        "nut7": n7_ok,
        "nut9": n9_ok,
        "nut17": n17_ok,
    }


def check_pat_expiry(user_id: str, warns: list[str], fails: list[str]) -> dict[str, Any]:
    if not user_id or not user_id.isdigit():
        return {"checked": False, "reason": "no numeric NEWAPI_USER_ID"}
    sql = (
        f"SELECT id, expires_at FROM user_access_tokens WHERE user_id = {int(user_id)} ORDER BY id;"
    )
    rc, out, err = run_cmd([
        "docker", "exec", "-i", MYSQL_CONTAINER, "sh", "-c",
        'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B newapi',
    ], stdin_data=sql)
    if rc != 0:
        warns.append("user_access_tokens unreadable")
        return {"checked": False, "error": err[:120]}
    rows = [line.split("\t") for line in out.splitlines() if line.strip()]
    if not rows:
        warns.append(f"no user_access_tokens rows for NEWAPI_USER_ID={user_id}")
        return {"checked": True, "count": 0}
    now = int(time.time())
    expiries = [int(r[1]) for r in rows if len(r) >= 2 and r[1].isdigit()]
    has_never = any(e == 0 for e in expiries)
    soonest = min((e for e in expiries if e > 0), default=0)
    if not has_never and soonest:
        days_left = (soonest - now) / 86400
        if days_left <= 0:
            fails.append(f"keyshop PAT expired ({days_left:.1f}d)")
        elif days_left <= PAT_WARN_DAYS:
            warns.append(f"keyshop PAT expires in {days_left:.1f}d")
        return {"checked": True, "count": len(rows), "never_expires": False, "days_left": round(days_left, 1)}
    return {"checked": True, "count": len(rows), "never_expires": True}


def check_compare_freshness(
    warns: list[str],
    fails: list[str],
    today: dt.date | None = None,
) -> dict[str, Any]:
    override = os.environ.get("COMPARE_TS_PATH", "").strip()
    p = Path(override) if override else (STACK_DIR / "gateway" / "src" / "compare.ts")
    if not p.is_file():
        return {"checked": False}
    m = re.search(
        r"export const CHECKED\s*=\s*['\"](\d{4}-\d{2}-\d{2})['\"]",
        p.read_text(encoding="utf-8", errors="replace"),
    )
    if not m:
        warns.append("compare.ts CHECKED date not found")
        return {"checked": False}
    checked = dt.date.fromisoformat(m.group(1))
    ref_day = today or dt.date.today()
    age_days = (ref_day - checked).days
    if age_days > COMPARE_STALE_DAYS:
        fails.append(f"compare.ts CHECKED {checked} is {age_days}d old (> {COMPARE_STALE_DAYS}d)")
    elif age_days >= COMPARE_WARN_DAYS:
        warns.append(f"compare.ts CHECKED {checked} is {age_days}d old (>= {COMPARE_WARN_DAYS}d)")
    return {"checked": True, "date": checked.isoformat(), "age_days": age_days}


def check_backups(warns: list[str]) -> dict[str, Any]:
    info: dict[str, Any] = {}
    script = STACK_DIR / "backup-eu.sh"
    if script.is_file():
        txt = script.read_text(encoding="utf-8", errors="replace")
        dynamic = "GATEWAY_DATA" in txt
        info["dynamic_wallet_dir"] = dynamic
        if not dynamic:
            warns.append("backup-eu.sh hardcodes WALLET_DIR instead of reading GATEWAY_DATA from .env")
    dumps = sorted(glob.glob(str(BACKUP_DIR / "eu-newapi-*.sql.gz")), key=os.path.getmtime, reverse=True)
    if not dumps:
        warns.append("no eu-newapi backup found")
        info["latest_age_hours"] = None
    else:
        age_h = round((time.time() - os.path.getmtime(dumps[0])) / 3600, 1)
        info["latest_age_hours"] = age_h
        if age_h > 26:
            warns.append(f"latest backup {age_h}h old (> 26h)")
    return info


def parse_circuit_breaker_state(cb_path: Path) -> tuple[list[int], list[int], set[str]]:
    """Return (open_channel_ids, flap_locked_channel_ids, open_channel_models)."""
    open_channels: list[int] = []
    flap_locked: list[int] = []
    open_models: set[str] = set()
    if not cb_path.is_file():
        return open_channels, flap_locked, open_models
    try:
        cb_data = json.loads(cb_path.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return open_channels, flap_locked, open_models
    channels = cb_data.get("channels") if isinstance(cb_data, dict) else None
    if not isinstance(channels, dict):
        return open_channels, flap_locked, open_models
    for key, rec in channels.items():
        if not isinstance(rec, dict):
            continue
        state = str(rec.get("state") or "").upper()
        if state not in ("OPEN", "HALF_OPEN", "FLAP_LOCKED"):
            continue
        cid_raw = rec.get("channel_id", key)
        if isinstance(cid_raw, int) or (isinstance(cid_raw, str) and cid_raw.isdigit()):
            cid = int(cid_raw)
            open_channels.append(cid)
            if state == "FLAP_LOCKED":
                flap_locked.append(cid)
        pairs = rec.get("saved_enabled_abilities") or rec.get("last_known_enabled_abilities") or []
        for pair in pairs:
            if isinstance(pair, list) and len(pair) >= 2 and isinstance(pair[1], str):
                open_models.add(pair[1])
            elif isinstance(pair, str):
                open_models.add(pair)
    return sorted(set(open_channels)), sorted(set(flap_locked)), open_models


def check_catalog_drift(
    warns: list[str],
    env: dict[str, str] | None = None,
    hidden_models: set[str] | None = None,
) -> dict[str, Any]:
    env = env or {}
    hidden = hidden_models or set()
    c_code, c_data, c_err = fetch_json(CN_PRICING_URL, timeout=15)
    e_code, e_data, e_err = fetch_json(EU_PRICING_URL, timeout=15)
    if c_code != 200 or e_code != 200 or not isinstance(c_data, dict) or not isinstance(e_data, dict):
        warns.append(f"catalog pricing unreadable (cn={c_err or c_code}, eu={e_err or e_code})")
        return {"checked": False}
    cn = {m["model_name"]: m for m in c_data.get("data") or []}
    eu = {m["model_name"]: m for m in e_data.get("data") or []}
    eu_local_raw = os.environ.get("EU_LOCAL_MODELS") or env.get("EU_LOCAL_MODELS") or os.environ.get("EU_LOCAL_MODEL") or env.get("EU_LOCAL_MODEL") or EU_LOCAL_MODEL
    cn_only_raw = os.environ.get("CN_ONLY_MODELS") or env.get("CN_ONLY_MODELS") or ""
    eu_local_models = _csv_set(eu_local_raw)
    cn_only_models = _csv_set(cn_only_raw)
    fields = ("quota_type", "model_ratio", "completion_ratio", "cache_ratio", "create_cache_ratio", "model_price", "billing_mode", "billing_expr")
    shared = set(cn) & set(eu)
    raw_only_cn = sorted(set(cn) - set(eu) - cn_only_models)
    hidden_excluded = sorted(m for m in raw_only_cn if m in hidden)
    only_cn = [m for m in raw_only_cn if m not in hidden]
    only_eu = sorted(set(eu) - set(cn) - eu_local_models)
    changed = sorted(m for m in shared if any(cn[m].get(f) != eu[m].get(f) for f in fields))
    drift = only_cn + only_eu + changed
    for lm in sorted(eu_local_models):
        if lm not in eu:
            drift.append(f"missing:{lm}")
    if drift:
        warns.append(f"catalog drift {len(drift)} ({','.join(drift[:4])})")
    return {
        "checked": True,
        "cn_models": len(cn),
        "eu_models": len(eu),
        "drift_count": len(drift),
        "only_cn": only_cn[:10],
        "only_eu": only_eu[:10],
        "changed": changed[:10],
        "hidden_excluded": hidden_excluded,
    }


def check_disk(warns: list[str], fails: list[str]) -> dict[str, Any]:
    rc, out, _ = run_cmd(["df", "--output=pcent,avail", "/"])
    lines = [l.strip() for l in out.splitlines() if l.strip()]
    if rc != 0 or len(lines) < 2:
        warns.append("disk usage unreadable")
        return {"checked": False}
    parts = lines[-1].split()
    pct = int(re.sub(r"[^0-9]", "", parts[0]) or "0")
    avail_gb = round(int(parts[1]) / (1024 * 1024), 1) if len(parts) >= 2 and parts[1].isdigit() else None
    if pct >= 85:
        fails.append(f"disk / {pct}% (>=85%)")
    elif pct >= 75:
        warns.append(f"disk / {pct}% (>=75%)")
    return {"checked": True, "used_pct": pct, "avail_gb": avail_gb}


def is_active_or_disabled_failure(
    model: str,
    probed_models: dict[str, list[str]] | set[str],
    cb_open_set: set[str],
    disabled_set: set[str],
) -> bool:
    return (model not in cb_open_set) or (model in disabled_set) or (model in probed_models)


def check_routing_and_probe_health(
    warns: list[str],
    fails: list[str],
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    env = env or {}
    sql = """
SELECT 'S3', id, models FROM channels WHERE status = 3 ORDER BY id;
SELECT 'AB', id FROM channels WHERE status = 1 AND auto_ban = 1 ORDER BY id;
SELECT 'DEF', a.model, GROUP_CONCAT(DISTINCT a.channel_id ORDER BY a.channel_id)
FROM abilities a JOIN channels c ON c.id = a.channel_id
WHERE a.`group`='default' AND a.enabled=1 AND c.status=1
GROUP BY a.model ORDER BY a.model;
SELECT 'PRB', a.model, GROUP_CONCAT(DISTINCT a.channel_id ORDER BY a.channel_id)
FROM abilities a JOIN channels c ON c.id = a.channel_id
WHERE a.`group`='internal-status-probe' AND a.enabled=1 AND c.status=1
GROUP BY a.model ORDER BY a.model;
"""
    rc, out, err = run_cmd([
        "docker", "exec", "-i", MYSQL_CONTAINER, "sh", "-c",
        'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --default-character-set=utf8mb4 -uroot -N -B newapi',
    ], stdin_data=sql)
    if rc != 0:
        warns.append("routing/probe SQL unreadable")
        return {"checked": False, "error": err[:120]}

    s3_ids: list[int] = []
    ab_ids: set[str] = set()
    def_m: dict[str, list[str]] = {}
    prb_m: dict[str, list[str]] = {}
    for line in out.splitlines():
        parts = line.split("\t")
        if not parts:
            continue
        tag = parts[0]
        if tag == "S3" and len(parts) >= 2 and parts[1].isdigit():
            s3_ids.append(int(parts[1]))
        elif tag == "AB" and len(parts) >= 2:
            ab_ids.add(parts[1])
        elif tag == "DEF" and len(parts) >= 3:
            def_m[parts[1]] = [x for x in parts[2].split(",") if x]
        elif tag == "PRB" and len(parts) >= 3:
            prb_m[parts[1]] = [x for x in parts[2].split(",") if x]

    if s3_ids:
        warns.append(f"auto-disabled channels status=3 ({','.join(f'ch{i}' for i in s3_ids)})")

    eu_local_raw = os.environ.get("EU_LOCAL_MODELS") or env.get("EU_LOCAL_MODELS") or os.environ.get("EU_LOCAL_MODEL") or env.get("EU_LOCAL_MODEL") or EU_LOCAL_MODEL
    exempt = set(PROBE_EXEMPT_MODELS) | _csv_set(eu_local_raw)
    probe_gap = sorted(set(def_m) - set(prb_m) - exempt)
    if probe_gap:
        warns.append(f"probe coverage gap {len(probe_gap)} ({','.join(probe_gap[:4])})")

    single_autoban = sorted(
        f"ch{cid}" for cid in ab_ids
        if any(cs == [cid] for cs in def_m.values()) or any(cs == [cid] for cs in prb_m.values())
    )
    if single_autoban:
        warns.append(f"single-route auto_ban=1 ({','.join(single_autoban)})")

    cb_override = os.environ.get("CB_STATE_FILE", "").strip()
    cb_path = Path(cb_override) if cb_override else (STACK_DIR / "monitor" / "state" / "channel-circuit-breaker-eu-state.json")
    cb_open_channels, cb_flap_locked, cb_open_models = parse_circuit_breaker_state(cb_path)
    if cb_flap_locked:
        warns.append(f"circuit-breaker FLAP_LOCKED ({','.join(f'ch{i}' for i in cb_flap_locked)})")

    mh_info: dict[str, Any] = {"checked": False, "disabled": [], "cb_open": []}
    mh_path = STACK_DIR / "model-health.json"
    if mh_path.is_file():
        try:
            mh = json.loads(mh_path.read_text(encoding="utf-8", errors="replace"))
            models = mh.get("models", mh) if isinstance(mh, dict) else {}
            disabled = sorted(
                k for k, v in models.items()
                if isinstance(v, dict) and bool(v.get("disabled"))
            )
            raw_failing = sorted(
                k for k, v in models.items()
                if isinstance(v, dict) and (v.get("fails", 0) > 0 or v.get("disabled"))
            )
            cb_open = sorted(k for k in raw_failing if k in cb_open_models)
            disabled_set = set(disabled)
            failing = [
                k for k in raw_failing
                if is_active_or_disabled_failure(k, prb_m, cb_open_models, disabled_set)
            ]
            now_utc = dt.datetime.now(dt.timezone.utc)
            stale: list[str] = []
            for k in sorted(prb_m):
                v = models.get(k)
                if not isinstance(v, dict):
                    continue
                parsed_ts: list[dt.datetime] = []
                for field in ("last_ok", "last_fail"):
                    ts = v.get(field)
                    if ts:
                        try:
                            parsed_ts.append(dt.datetime.fromisoformat(ts.replace("Z", "+00:00")))
                        except Exception:
                            pass
                if parsed_ts and (now_utc - max(parsed_ts)).total_seconds() > 8 * 3600:
                    stale.append(k)
            if failing:
                warns.append(f"model-health failing {len(failing)} ({','.join(failing[:4])})")
            if stale:
                warns.append(f"model-health stale >8h {len(stale)} ({','.join(stale[:4])})")
            mh_info = {
                "checked": True,
                "failing": failing,
                "disabled": disabled,
                "cb_open": cb_open,
                "stale_gt_8h": stale,
            }
        except Exception as e:
            warns.append("model-health.json unreadable")
            mh_info = {"checked": False, "disabled": [], "cb_open": [], "error": str(e)[:80]}

    return {
        "checked": True,
        "status3_channels": s3_ids,
        "probe_gap": probe_gap,
        "single_route_autoban": single_autoban,
        "cb_open_channels": cb_open_channels,
        "cb_flap_locked": cb_flap_locked,
        "model_health": mh_info,
    }


def check_active_guard(warns: list[str]) -> dict[str, Any]:
    active = STACK_DIR / "snapshots" / "changes" / ".active"
    if not active.is_file():
        return {"active": False}
    age_min = round((time.time() - active.stat().st_mtime) / 60, 1)
    if age_min > 120:
        warns.append(f"stale active change guard ({age_min}m old)")
    return {"active": True, "age_minutes": age_min}


def main() -> int:
    ap = argparse.ArgumentParser(description="Read-only EU ops & drift observer")
    ap.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    ap.add_argument("--skip-catalog", action="store_true", help="skip upstream-vs-EU pricing comparison")
    ap.add_argument("--skip-public", action="store_true", help="skip public HTTPS endpoint checks")
    args = ap.parse_args()

    warns: list[str] = []
    fails: list[str] = []
    env = read_env(STACK_DIR / ".env")

    routing = check_routing_and_probe_health(warns, fails, env)
    hidden_models = set((routing.get("model_health") or {}).get("disabled") or [])

    report: dict[str, Any] = {
        "captured_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "containers": check_containers(warns, fails),
        "healthz": check_healthz(warns, fails),
        "pool": check_pool(env, warns, fails),
        "mint": check_mint(env.get("MINT_URL", ""), warns, fails),
        "pat": check_pat_expiry(env.get("NEWAPI_USER_ID", ""), warns, fails),
        "compare": check_compare_freshness(warns, fails),
        "disk": check_disk(warns, fails),
        "backups": check_backups(warns),
        "routing": routing,
        "guard": check_active_guard(warns),
    }
    if not args.skip_public:
        report["public"] = check_public_endpoints(env, warns, fails)
    if not args.skip_catalog:
        report["catalog"] = check_catalog_drift(warns, env=env, hidden_models=hidden_models)

    verdict = "FAIL" if fails else ("WARN" if warns else "OK")
    report["verdict"] = verdict
    report["warnings"] = warns
    report["failures"] = fails

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))
    else:
        print(f"== EU ops check {report['captured_at']} ==")
        print(f"  verdict: {verdict}")
        print(f"  healthz: ok={report['healthz'].get('ok')} mintReady={report['healthz'].get('mintReady')} open={report['healthz'].get('openOrders')}")
        print(f"  pool:    {report['pool']}")
        if "public" in report:
            print(f"  public:  {report['public']}")
        print(f"  mint:    ok={report['mint'].get('ok')} name={report['mint'].get('name')} ver={report['mint'].get('version')} nut4={report['mint'].get('nut4')} nut7={report['mint'].get('nut7')} nut9={report['mint'].get('nut9')} nut17={report['mint'].get('nut17')}")
        print(f"  pat:     {report['pat']}")
        print(f"  compare: {report['compare']}")
        print(f"  disk:    {report['disk']}")
        print(f"  backups: {report['backups']}")
        r = report["routing"]
        mh = r.get("model_health") or {}
        print(f"  routing: status3={len(r.get('status3_channels', []))} probe_gap={len(r.get('probe_gap', []))} single_autoban={len(r.get('single_route_autoban', []))} cb_open_ch={r.get('cb_open_channels', [])} mh_fail={len(mh.get('failing', []))} mh_cb_open={len(mh.get('cb_open', []))} mh_stale={len(mh.get('stale_gt_8h', []))}")
        if "catalog" in report:
            c = report["catalog"]
            print(f"  catalog: cn={c.get('cn_models')} eu={c.get('eu_models')} drift={c.get('drift_count')} hidden_excluded={len(c.get('hidden_excluded', []))}")
        for w in warns:
            print(f"  WARN: {w}")
        for f in fails:
            print(f"  FAIL: {f}")

    return 2 if fails else (1 if warns else 0)


if __name__ == "__main__":
    sys.exit(main())
