#!/usr/bin/env python3
"""Read-only declarative health, drift, and ops-readiness observer for the Sats4Tokens / EU stack.

Modeled after the main relay's read-only observer:
- Never mutates DB, containers, or files; never prints keys, tokens, order IDs, or RPC secrets.
- Checks:
  1. 5 stack containers (running / healthy)
  2. Gateway /healthz (status=ok, mintReady, open orders)
  3. Configured Mint NUT-04 (bolt11/sat), NUT-07, NUT-09, NUT-17
  4. Keyshop access token expiry in user_access_tokens (warns <= 14d, fails if expired)
  5. src/compare.ts CHECKED staleness (> 30d warn)
  6. Backup freshness (<= 26h) & dynamic GATEWAY_DATA wiring in backup-eu.sh
  7. Optional catalog drift between CN_PRICING_URL and EU_PRICING_URL
  8. Active change-guard lock detection (warns if stale > 2h)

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
EU_LOCAL_MODEL = os.environ.get("EU_LOCAL_MODEL", "deepseek-v4.1-flash-uncensored")
MYSQL_CONTAINER = os.environ.get("MYSQL_CONTAINER", "cashu-demo-mysql")
COMPARE_STALE_DAYS = int(os.environ.get("COMPARE_STALE_DAYS", "30"))
PAT_WARN_DAYS = int(os.environ.get("PAT_WARN_DAYS", "14"))
CONTAINERS = (
    "cashu-demo-newapi",
    "cashu-demo-gateway",
    "cashu-demo-mysql",
    "cashu-demo-console",
    "cashu-demo-tunnel-named",
)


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


def fetch_json(url: str, timeout: int = 12) -> tuple[int, Any, str | None]:
    req = urllib.request.Request(url, headers={"accept": "application/json"})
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


def check_compare_freshness(warns: list[str]) -> dict[str, Any]:
    p = STACK_DIR / "gateway" / "src" / "compare.ts"
    if not p.is_file():
        return {"checked": False}
    m = re.search(r"export const CHECKED\s*=\s*['\"](\d{4}-\d{2}-\d{2})['\"]", p.read_text(encoding="utf-8", errors="replace"))
    if not m:
        warns.append("compare.ts CHECKED date not found")
        return {"checked": False}
    checked = dt.date.fromisoformat(m.group(1))
    age_days = (dt.date.today() - checked).days
    if age_days > COMPARE_STALE_DAYS:
        warns.append(f"compare.ts CHECKED {checked} is {age_days}d old (> {COMPARE_STALE_DAYS}d)")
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


def check_catalog_drift(warns: list[str]) -> dict[str, Any]:
    c_code, c_data, c_err = fetch_json(CN_PRICING_URL, timeout=15)
    e_code, e_data, e_err = fetch_json(EU_PRICING_URL, timeout=15)
    if c_code != 200 or e_code != 200 or not isinstance(c_data, dict) or not isinstance(e_data, dict):
        warns.append(f"catalog pricing unreadable (cn={c_err or c_code}, eu={e_err or e_code})")
        return {"checked": False}
    cn = {m["model_name"]: m for m in c_data.get("data") or []}
    eu = {m["model_name"]: m for m in e_data.get("data") or []}
    fields = ("quota_type", "model_ratio", "completion_ratio", "cache_ratio", "create_cache_ratio", "model_price", "billing_mode", "billing_expr")
    shared = set(cn) & set(eu)
    only_cn = sorted(set(cn) - set(eu))
    only_eu = sorted(set(eu) - set(cn) - ({EU_LOCAL_MODEL} if EU_LOCAL_MODEL else set()))
    changed = sorted(m for m in shared if any(cn[m].get(f) != eu[m].get(f) for f in fields))
    drift = only_cn + only_eu + changed
    if EU_LOCAL_MODEL and EU_LOCAL_MODEL not in eu:
        drift.append(f"missing:{EU_LOCAL_MODEL}")
    if drift:
        warns.append(f"catalog drift {len(drift)} ({','.join(drift[:4])})")
    return {
        "checked": True,
        "cn_models": len(cn),
        "eu_models": len(eu),
        "drift_count": len(drift),
        "only_cn": only_cn[:10],
        "changed": changed[:10],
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
    ap.add_argument("--skip-catalog", action="store_true", help="skip main-vs-EU pricing comparison")
    args = ap.parse_args()

    warns: list[str] = []
    fails: list[str] = []
    env = read_env(STACK_DIR / ".env")

    report: dict[str, Any] = {
        "captured_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "containers": check_containers(warns, fails),
        "healthz": check_healthz(warns, fails),
        "mint": check_mint(env.get("MINT_URL", ""), warns, fails),
        "pat": check_pat_expiry(env.get("NEWAPI_USER_ID", ""), warns, fails),
        "compare": check_compare_freshness(warns),
        "backups": check_backups(warns),
        "guard": check_active_guard(warns),
    }
    if not args.skip_catalog:
        report["catalog"] = check_catalog_drift(warns)

    verdict = "FAIL" if fails else ("WARN" if warns else "OK")
    report["verdict"] = verdict
    report["warnings"] = warns
    report["failures"] = fails

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"== EU ops check {report['captured_at']} ==")
        print(f"  verdict: {verdict}")
        print(f"  healthz: ok={report['healthz'].get('ok')} mintReady={report['healthz'].get('mintReady')} open={report['healthz'].get('openOrders')}")
        print(f"  mint:    ok={report['mint'].get('ok')} name={report['mint'].get('name')} ver={report['mint'].get('version')} nut17={report['mint'].get('nut17')}")
        print(f"  pat:     {report['pat']}")
        print(f"  compare: {report['compare']}")
        print(f"  backups: {report['backups']}")
        if "catalog" in report:
            c = report["catalog"]
            print(f"  catalog: cn={c.get('cn_models')} eu={c.get('eu_models')} drift={c.get('drift_count')}")
        for w in warns:
            print(f"  WARN: {w}")
        for f in fails:
            print(f"  FAIL: {f}")

    return 2 if fails else (1 if warns else 0)


if __name__ == "__main__":
    sys.exit(main())
