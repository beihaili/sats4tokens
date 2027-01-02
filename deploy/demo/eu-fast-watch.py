#!/usr/bin/env python3
"""Read-only 5-minute fast sentinel for the Sats4Tokens / EU stack.

Strictly zero DB writes (read-only SELECT only) and zero container mutations.
Checks:
  - Sev0 (critical, bypass budget):
      * Gateway /healthz non-200 or status != ok
      * paidWithoutDelivery > 0, needsRefund > 0, stable.unmatched > 0
      * mintReady == false for > 300s (tracked in state)
      * Any of the 5 EU containers missing / not running / unhealthy
      * pool.available < 100 EUR (G1 guardrail)
      * backup.log failure or latest backup stale (> 26h)
  - Sev1 (warn, bypass budget):
      * channels.status = 3 (auto-disabled channels)
  - G2 Business Signal (paymentsuccess sound, bypass budget):
      * New external PAID orders (kind in key/keytopup, paid.via != proof, excluding self-test refs/hashes)
      * Emits scrubbed summary ONLY (kind, fiat amount, via, ref, 14d paid count) — NEVER order IDs, keys, or /pay/ URLs.

State file (atomic tmp + os.replace, mode 0600):
  {
    "last_seen_paid_ts": int,
    "seen_order_hashes": [sha256_prefix...],
    "active_alerts": { dedup_key: level },
    "mint_down_since": int | null
  }
"""
from __future__ import annotations

import argparse
import dataclasses
import glob
import hashlib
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
MYSQL_CONTAINER = os.environ.get("MYSQL_CONTAINER", "cashu-demo-mysql")
CONTAINERS = (
    "cashu-demo-newapi",
    "cashu-demo-gateway",
    "cashu-demo-mysql",
    "cashu-demo-console",
    "cashu-demo-tunnel-named",
)
LEVEL_RANK = {"info": 1, "warn": 2, "critical": 3}
MAX_SEEN_HASHES = 500
ORDER_ID_LIKE_RE = re.compile(r"^CK[A-Za-z0-9]{4,}$")
KEY_LIKE_RE = re.compile(r"^sk-", re.IGNORECASE)


@dataclasses.dataclass(frozen=True)
class WatchConfig:
    pool_fail_eur: float = 100.0
    pool_urgent_eur: float = 30.0
    mint_down_alert_sec: int = 300
    backup_max_age_hours: float = 26.0
    self_test_refs: frozenset[str] = frozenset({"test", "self-test", "selftest", "internal"})
    self_test_order_hashes: frozenset[str] = frozenset()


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


def normalize_epoch_sec(raw: Any) -> int:
    if isinstance(raw, (int, float)):
        val = int(raw)
        return val // 1000 if val > 10**11 else val
    if isinstance(raw, str) and raw.isdigit():
        val = int(raw)
        return val // 1000 if val > 10**11 else val
    return 0


def sanitize_ref(raw: Any) -> str:
    if not isinstance(raw, str):
        return "direct"
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "", raw.strip())[:32]
    if not cleaned or ORDER_ID_LIKE_RE.match(cleaned) or KEY_LIKE_RE.match(cleaned):
        return "direct"
    return cleaned


def sanitize_via(raw: Any) -> str:
    if not isinstance(raw, str):
        return "unknown"
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "", raw.strip().lower())[:24]
    return cleaned or "unknown"


def hash_order(order: dict[str, Any]) -> str:
    oid = str(order.get("id") or "").strip()
    if oid:
        material = f"id:{oid}"
    else:
        paid = order.get("paid") or {}
        material = "|".join([
            str(order.get("kind") or ""),
            str(order.get("money") or ""),
            str(order.get("createdAt") or ""),
            str(paid.get("at") or ""),
            str(paid.get("via") or ""),
        ])
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:16]


def load_state(path: Path) -> tuple[dict[str, Any], bool]:
    if not path.is_file():
        return {
            "last_seen_paid_ts": 0,
            "seen_order_hashes": [],
            "active_alerts": {},
            "mint_down_since": None,
        }, True
    try:
        raw = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        if isinstance(raw, dict):
            return {
                "last_seen_paid_ts": int(raw.get("last_seen_paid_ts") or 0),
                "seen_order_hashes": [str(x) for x in (raw.get("seen_order_hashes") or []) if x][-MAX_SEEN_HASHES:],
                "active_alerts": {
                    str(k): str(v) for k, v in (raw.get("active_alerts") or {}).items()
                } if isinstance(raw.get("active_alerts"), dict) else {},
                "mint_down_since": int(raw["mint_down_since"]) if isinstance(raw.get("mint_down_since"), (int, float)) else None,
            }, False
    except Exception:
        pass
    return {
        "last_seen_paid_ts": 0,
        "seen_order_hashes": [],
        "active_alerts": {},
        "mint_down_since": None,
    }, True


def save_state(path: Path, state: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.tmp"
    payload = json.dumps(state, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.fchmod(fd, 0o600)
        os.write(fd, payload.encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)


def fetch_json(url: str, timeout: int = 8, headers: dict[str, str] | None = None) -> tuple[int, Any, str | None]:
    req_headers = {"accept": "application/json"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8", errors="replace")), None
    except urllib.error.HTTPError as e:
        return e.code, None, f"HTTP {e.code}"
    except Exception as e:
        return 0, None, str(e)


def run_cmd(args: list[str], stdin_data: str | None = None, timeout: int = 10) -> tuple[int, str, str]:
    try:
        p = subprocess.run(args, input=stdin_data, text=True, capture_output=True, timeout=timeout, check=False)
        return p.returncode, p.stdout.strip(), p.stderr.strip()
    except Exception as e:
        return 1, "", str(e)


def collect_live_snapshot(env: dict[str, str], now_ts: int) -> dict[str, Any]:
    h_code, h_data, h_err = fetch_json(f"{GATEWAY_URL}/healthz", timeout=8)
    healthz: dict[str, Any] = (
        {"http": h_code, "ok": h_code == 200 and isinstance(h_data, dict) and h_data.get("status") == "ok", **(h_data if isinstance(h_data, dict) else {})}
    )
    if h_err:
        healthz["error"] = h_err

    admin_key = os.environ.get("ADMIN_KEY") or env.get("ADMIN_KEY") or os.environ.get("EPAY_KEY") or env.get("EPAY_KEY") or ""
    admin_data: dict[str, Any] | None = None
    admin_err: str | None = None
    if admin_key:
        a_code, a_body, a_err = fetch_json(f"{GATEWAY_URL}/admin", timeout=10, headers={"x-admin-key": admin_key})
        if a_code == 200 and isinstance(a_body, dict):
            admin_data = a_body
        else:
            admin_err = a_err or f"HTTP {a_code}"

    containers: dict[str, dict[str, Any]] = {}
    for name in CONTAINERS:
        rc, out, _ = run_cmd([
            "docker", "inspect", "-f",
            "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}-{{end}}",
            name,
        ])
        if rc != 0 or not out:
            containers[name] = {"status": "missing", "health": "-"}
        else:
            st, he = (out.split("|", 1) + ["-"])[:2]
            containers[name] = {"status": st, "health": he}

    status3_channels: list[int] = []
    rc, out, _ = run_cmd([
        "docker", "exec", "-i", MYSQL_CONTAINER, "sh", "-c",
        'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot -N -B newapi',
    ], stdin_data="SELECT id FROM channels WHERE status = 3 ORDER BY id;\n")
    if rc == 0:
        status3_channels = [int(tok) for tok in out.split() if tok.isdigit()]

    backup_log = BACKUP_DIR / "backup.log"
    backup_last = ""
    if backup_log.is_file():
        lines = [ln.strip() for ln in backup_log.read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip()]
        backup_last = lines[-1] if lines else ""
    dumps = sorted(glob.glob(str(BACKUP_DIR / "eu-newapi-*.sql.gz")), key=os.path.getmtime, reverse=True)
    backup_age_hours = round((now_ts - os.path.getmtime(dumps[0])) / 3600, 1) if dumps else None

    return {
        "now_ts": now_ts,
        "healthz": healthz,
        "admin": admin_data,
        "admin_error": admin_err,
        "containers": containers,
        "status3_channels": status3_channels,
        "backup_log_last_line": backup_last,
        "backup_age_hours": backup_age_hours,
    }


def _count_paid_14d(admin: dict[str, Any], now_ts: int, config: WatchConfig) -> int:
    funnel = admin.get("funnel")
    if isinstance(funnel, list) and funnel:
        total = 0
        for row in funnel:
            if not isinstance(row, dict):
                continue
            ref = sanitize_ref(row.get("ref"))
            if ref.lower() in config.self_test_refs:
                continue
            total += int(row.get("paid") or 0)
        return total
    cutoff = now_ts - 14 * 86400
    cnt = 0
    for o in admin.get("orders") or []:
        if not isinstance(o, dict) or o.get("state") != "PAID":
            continue
        if o.get("kind") not in ("key", "keytopup"):
            continue
        via = sanitize_via((o.get("paid") or {}).get("via"))
        if via == "proof":
            continue
        if sanitize_ref(o.get("ref")).lower() in config.self_test_refs:
            continue
        if hash_order(o) in config.self_test_order_hashes:
            continue
        pts = normalize_epoch_sec((o.get("paid") or {}).get("at") or o.get("paidAt") or o.get("createdAt"))
        if pts >= cutoff:
            cnt += 1
    return cnt


def evaluate_snapshot(
    snapshot: dict[str, Any],
    state: dict[str, Any],
    *,
    first_run: bool,
    now_ts: int,
    config: WatchConfig,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Pure evaluation of a snapshot against prior state. Returns (alerts_to_emit, next_state)."""
    conditions: dict[str, dict[str, Any]] = {}
    healthz = snapshot.get("healthz") or {}
    admin = snapshot.get("admin") or {}
    containers = snapshot.get("containers") or {}

    hz_ok = bool(healthz.get("ok")) or (
        healthz.get("status") == "ok" and healthz.get("http", 200) == 200
    )
    if not hz_ok:
        err = healthz.get("error") or f"HTTP {healthz.get('http', 'err')}"
        conditions["eu-fw-healthz"] = {
            "level": "critical",
            "dedup_key": "eu-fw-healthz",
            "title": "EU gateway /healthz failed",
            "body": f"gateway /healthz unhealthy ({err})",
            "bypass_budget": True,
        }

    oo = healthz.get("openOrders") or {}
    orders = admin.get("orders") if isinstance(admin, dict) else None
    paid_no_delivery = int(oo.get("paidWithoutDelivery") or 0)
    needs_refund = int(oo.get("needsRefund") or 0)
    if isinstance(orders, list):
        admin_stuck = sum(
            1 for o in orders
            if isinstance(o, dict)
            and o.get("kind") in ("key", "keytopup")
            and o.get("state") == "PAID"
            and not (o.get("notify") or {}).get("done")
        )
        admin_nr = sum(
            1 for o in orders
            if isinstance(o, dict) and (o.get("topup") or {}).get("needsRefund")
        )
        paid_no_delivery = max(paid_no_delivery, admin_stuck)
        needs_refund = max(needs_refund, admin_nr)

    if paid_no_delivery > 0:
        conditions["eu-fw-paid-no-delivery"] = {
            "level": "critical",
            "dedup_key": "eu-fw-paid-no-delivery",
            "title": f"EU paidWithoutDelivery={paid_no_delivery}",
            "body": f"Sev0 settlement alert: paidWithoutDelivery={paid_no_delivery}. Inspect locally; never auto-refund.",
            "bypass_budget": True,
        }
    if needs_refund > 0:
        conditions["eu-fw-needs-refund"] = {
            "level": "critical",
            "dedup_key": "eu-fw-needs-refund",
            "title": f"EU needsRefund={needs_refund}",
            "body": f"Sev0 settlement alert: needsRefund={needs_refund}. Manual review required.",
            "bypass_budget": True,
        }

    stable_unmatched = int(((admin.get("stable") or {}).get("unmatched")) or 0) if isinstance(admin, dict) else 0
    if stable_unmatched > 0:
        conditions["eu-fw-stable-unmatched"] = {
            "level": "critical",
            "dedup_key": "eu-fw-stable-unmatched",
            "title": f"EU stable.unmatched={stable_unmatched}",
            "body": f"Sev0 stablecoin reconciliation alert: unmatched={stable_unmatched}.",
            "bypass_budget": True,
        }

    mint_down_since = state.get("mint_down_since")
    if hz_ok and healthz.get("mintReady") is False:
        if mint_down_since is None:
            mint_down_since = now_ts
        down_sec = max(0, now_ts - int(mint_down_since))
        if down_sec > config.mint_down_alert_sec:
            conditions["eu-fw-mint-down"] = {
                "level": "critical",
                "dedup_key": "eu-fw-mint-down",
                "title": f"EU mint degraded >{down_sec // 60}m",
                "body": f"mintReady=false for {down_sec}s (err={healthz.get('mintError') or 'unknown'}). Do NOT restart gateway.",
                "bypass_budget": True,
            }
    elif hz_ok and healthz.get("mintReady") is True:
        mint_down_since = None

    bad_containers: list[str] = []
    for name in CONTAINERS:
        info = containers.get(name)
        if not isinstance(info, dict):
            bad_containers.append(f"{name}=missing")
            continue
        st = info.get("status", "missing")
        he = info.get("health", "-")
        if st != "running":
            bad_containers.append(f"{name}={st}")
        elif he == "unhealthy":
            bad_containers.append(f"{name}=unhealthy")
    if bad_containers:
        conditions["eu-fw-containers"] = {
            "level": "critical",
            "dedup_key": "eu-fw-containers",
            "title": f"EU container unhealthy ({len(bad_containers)})",
            "body": "Containers degraded: " + ", ".join(bad_containers),
            "bypass_budget": True,
        }

    pool = (admin.get("pool") or {}) if isinstance(admin, dict) else {}
    avail = pool.get("available")
    if isinstance(avail, (int, float)) and float(avail) < config.pool_fail_eur:
        urgent = " URGENT" if float(avail) < config.pool_urgent_eur else ""
        conditions["eu-fw-pool-low"] = {
            "level": "critical",
            "dedup_key": "eu-fw-pool-low",
            "title": f"EU pool low{urgent}: {float(avail):.2f} EUR",
            "body": f"pool_available_eur={float(avail):.2f} is below guardrail ({config.pool_fail_eur:.0f} EUR).",
            "bypass_budget": True,
        }

    backup_last = str(snapshot.get("backup_log_last_line") or "").strip()
    backup_age = snapshot.get("backup_age_hours")
    backup_problems: list[str] = []
    if backup_last and ("FAIL" in backup_last or " ok " not in f" {backup_last} "):
        backup_problems.append("backup.log reports failure")
    if isinstance(backup_age, (int, float)) and float(backup_age) > config.backup_max_age_hours:
        backup_problems.append(f"latest backup {float(backup_age):.1f}h old (> {config.backup_max_age_hours:.0f}h)")
    if backup_problems:
        conditions["eu-fw-backup"] = {
            "level": "critical",
            "dedup_key": "eu-fw-backup",
            "title": "EU backup alert",
            "body": "; ".join(backup_problems),
            "bypass_budget": True,
        }

    s3 = [int(x) for x in (snapshot.get("status3_channels") or []) if isinstance(x, int) or (isinstance(x, str) and x.isdigit())]
    if s3:
        ch_list = ",".join(f"ch{i}" for i in sorted(set(s3)))
        conditions["eu-fw-status3"] = {
            "level": "warn",
            "dedup_key": "eu-fw-status3",
            "title": f"EU auto-disabled channels ({len(set(s3))})",
            "body": f"channels.status=3 detected: {ch_list}",
            "bypass_budget": True,
        }

    prev_active = state.get("active_alerts") or {}
    emitted: list[dict[str, Any]] = []
    next_active: dict[str, str] = {}
    for key, alert in conditions.items():
        lvl = alert["level"]
        next_active[key] = lvl
        prev_lvl = prev_active.get(key)
        if prev_lvl is None or LEVEL_RANK.get(lvl, 0) > LEVEL_RANK.get(prev_lvl, 0):
            emitted.append(alert)

    seen_list = list(state.get("seen_order_hashes") or [])
    seen_set = set(seen_list)
    last_seen_paid_ts = int(state.get("last_seen_paid_ts") or 0)

    if isinstance(orders, list):
        paid_14d = _count_paid_14d(admin, now_ts, config)
        fiat_default = str(admin.get("fiat") or "eur").upper()
        for o in orders:
            if not isinstance(o, dict) or o.get("state") != "PAID":
                continue
            kind = str(o.get("kind") or "")
            if kind not in ("key", "keytopup"):
                continue
            paid = o.get("paid") or {}
            via = sanitize_via(paid.get("via"))
            if via == "proof":
                continue
            ref = sanitize_ref(o.get("ref"))
            if ref.lower() in config.self_test_refs:
                continue
            ohash = hash_order(o)
            if ohash in config.self_test_order_hashes:
                continue
            pts = normalize_epoch_sec(paid.get("at") or o.get("paidAt") or o.get("createdAt"))
            if ohash in seen_set:
                continue
            seen_set.add(ohash)
            seen_list.append(ohash)
            if pts > last_seen_paid_ts:
                last_seen_paid_ts = pts
            if first_run:
                continue
            fiat = str(o.get("fiat") or fiat_default).upper()
            try:
                amount_str = f"{float(o.get('money')):.2f}"
            except (TypeError, ValueError):
                amount_str = "0.00"
            emitted.append({
                "level": "info",
                "dedup_key": f"eu-g2-paid-{ohash}",
                "title": f"New EU {kind} paid ({amount_str} {fiat})",
                "body": f"G2 paid signal: kind={kind} amount={amount_str} {fiat} via={via} ref={ref} paid_14d={paid_14d}",
                "bypass_budget": True,
                "bark_level": "active",
                "bark_sound": "paymentsuccess",
            })

    next_state = {
        "last_seen_paid_ts": last_seen_paid_ts,
        "seen_order_hashes": seen_list[-MAX_SEEN_HASHES:],
        "active_alerts": next_active,
        "mint_down_since": mint_down_since,
    }
    return emitted, next_state


def dispatch_alert(alert: dict[str, Any], *, dry_run: bool) -> dict[str, Any]:
    if dry_run:
        return {"dispatched": False, "dry_run": True, "dedup_key": alert["dedup_key"]}
    gate = Path(os.environ.get("ALERT_GATE", str(STACK_DIR / "monitor" / "alert-gate.sh")))
    notifier = Path(os.environ.get("NOTIFY_SCRIPT", str(STACK_DIR / "monitor" / "notify.sh")))
    env = dict(os.environ)
    env.setdefault("NOTIFY_SOURCE", "eu-fast-watch.py")
    if alert.get("bypass_budget"):
        env["ALERT_BYPASS_BUDGET"] = "1"
    if alert.get("bark_level"):
        env["BARK_LEVEL"] = str(alert["bark_level"])
    if alert.get("bark_sound"):
        env["BARK_SOUND"] = str(alert["bark_sound"])
    if gate.is_file() and os.access(gate, os.X_OK):
        cmd = [str(gate), alert["level"], alert["dedup_key"], alert["title"], "-"]
    elif notifier.is_file() and os.access(notifier, os.X_OK):
        cmd = [str(notifier), alert["level"], alert["title"], "-"]
    else:
        return {"dispatched": False, "error": "no executable alert-gate.sh or notify.sh"}
    p = subprocess.run(cmd, input=alert["body"] + "\n", text=True, capture_output=True, env=env, timeout=20, check=False)
    return {"dispatched": p.returncode == 0, "rc": p.returncode, "out": p.stdout.strip()[:200]}


def build_config() -> WatchConfig:
    extra_refs = {
        r.strip().lower()
        for r in os.environ.get("SELF_TEST_REFS", "test,self-test,selftest,internal").split(",")
        if r.strip()
    }
    extra_hashes = {
        h.strip().lower()
        for h in os.environ.get("SELF_TEST_ORDER_HASHES", "").split(",")
        if h.strip()
    }
    return WatchConfig(
        pool_fail_eur=float(os.environ.get("POOL_FAIL_EUR", "100")),
        pool_urgent_eur=float(os.environ.get("POOL_URGENT_EUR", "30")),
        mint_down_alert_sec=int(os.environ.get("MINT_DOWN_ALERT_SEC", "300")),
        backup_max_age_hours=float(os.environ.get("BACKUP_MAX_AGE_HOURS", "26")),
        self_test_refs=frozenset(extra_refs),
        self_test_order_hashes=frozenset(extra_hashes),
    )


def main() -> int:
    t0 = time.monotonic()
    ap = argparse.ArgumentParser(description="Read-only 5-minute EU fast sentinel")
    ap.add_argument("--state", default="", help="path to atomic JSON state file")
    ap.add_argument("--fixture-json", default="", help="replay offline JSON snapshot instead of live queries")
    ap.add_argument("--dry-run", action="store_true", help="do not send network notifications")
    ap.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    args = ap.parse_args()

    state_path = Path(args.state) if args.state else (STACK_DIR / "monitor" / "state" / "eu-fast-watch-state.json")
    state, first_run = load_state(state_path)
    config = build_config()

    if args.fixture_json:
        snapshot = json.loads(Path(args.fixture_json).read_text(encoding="utf-8"))
        now_ts = int(snapshot.get("now_ts") or time.time())
    else:
        env = read_env(STACK_DIR / ".env")
        now_ts = int(time.time())
        snapshot = collect_live_snapshot(env, now_ts)

    emitted, next_state = evaluate_snapshot(
        snapshot,
        state,
        first_run=first_run,
        now_ts=now_ts,
        config=config,
    )

    results = [dispatch_alert(a, dry_run=args.dry_run) for a in emitted]

    if (not args.dry_run) or (args.fixture_json and args.state):
        save_state(state_path, next_state)

    elapsed_ms = round((time.monotonic() - t0) * 1000, 1)
    summary = {
        "ok": True,
        "first_run": first_run,
        "dry_run": args.dry_run,
        "emitted_count": len(emitted),
        "emitted": emitted,
        "dispatch": results,
        "active_alerts": next_state["active_alerts"],
        "mint_down_since": next_state["mint_down_since"],
        "elapsed_ms": elapsed_ms,
    }

    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2, allow_nan=False))
    else:
        print(
            f"eu-fast-watch: emitted={len(emitted)} active={len(next_state['active_alerts'])} "
            f"elapsed={elapsed_ms}ms dry_run={args.dry_run}"
        )
        for a in emitted:
            print(f"  [{a['level']}] {a['dedup_key']}: {a['title']} — {a['body']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
