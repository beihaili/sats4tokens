#!/usr/bin/env python3
"""Read-only operator key-health digest for the Sats4Tokens / EU relay.

Strictly zero SQL writes (read-only SELECT only) and strictly masked output:
- Outputs ONLY tok#<id> identifiers — NEVER prints API keys, token names, usernames, emails, IPs, or order IDs.
- Reports:
  * total_sold_keys, activated_keys (>= 1 billed/ok call), activation_rate_pct
  * zero_call_keys (tok#<id>, age_days, quota_eur)
  * low_runway_keys (active activated keys with < 20% remaining quota, tok#<id>)
  * error_histogram_30d (counts by status_code/error_type from recent error logs)
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

STACK_DIR = Path(os.environ.get("EU_STACK_DIR", Path(__file__).resolve().parent))
MYSQL_CONTAINER = os.environ.get("MYSQL_CONTAINER", "cashu-demo-mysql")
DEFAULT_QUOTA_PER_UNIT = 500000.0
DEFAULT_UNIT_PRICE_EUR = 0.133333333333
CAT_SAFE_RE = re.compile(r"[^A-Za-z0-9_./:-]")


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


def run_readonly_sql(sql: str, *, mysql_container: str, ssh_host: str = "") -> str:
    mysql_cmd = (
        f'docker exec -i {mysql_container} sh -c '
        '\'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --default-character-set=utf8mb4 -uroot -N -B newapi\''
    )
    if ssh_host:
        cmd = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ssh_host, mysql_cmd]
    else:
        cmd = [
            "docker", "exec", "-i", mysql_container, "sh", "-c",
            'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --default-character-set=utf8mb4 -uroot -N -B newapi',
        ]
    p = subprocess.run(cmd, input=sql, text=True, capture_output=True, timeout=20, check=False)
    if p.returncode != 0:
        raise RuntimeError(p.stderr.strip()[:200] or f"mysql rc={p.returncode}")
    return p.stdout


def load_live_data(
    *,
    mysql_container: str,
    ssh_host: str,
    user_id: int | None,
    window_days: int,
    prefixes: list[str],
) -> dict[str, Any]:
    if user_id is None:
        out = run_readonly_sql(
            "SELECT id FROM users WHERE username = 'keyshop' LIMIT 1;\n",
            mysql_container=mysql_container,
            ssh_host=ssh_host,
        ).strip()
        if not out.isdigit():
            raise RuntimeError("keyshop user_id not found")
        user_id = int(out)

    safe_prefixes = [re.sub(r"[^A-Za-z0-9_-]", "", p) for p in prefixes if p.strip()]
    safe_prefixes = [p for p in safe_prefixes if p] or ["btc-", "s4t-"]
    prefix_cond = " OR ".join(f"name LIKE '{p}%'" for p in safe_prefixes)

    sql = f"""
SELECT 'OPT', `key`, value FROM options WHERE `key` IN ('QuotaPerUnit', 'Price');
SELECT 'TOK', id, status, created_time, used_quota, remain_quota, COALESCE(unlimited_quota, 0)
FROM tokens
WHERE user_id = {int(user_id)}
  AND deleted_at IS NULL
  AND ({prefix_cond})
ORDER BY id;
SELECT 'OKC', token_id, COUNT(*)
FROM logs
WHERE user_id = {int(user_id)} AND type = 2
GROUP BY token_id;
SELECT 'ERR',
  CONCAT(
    IFNULL(JSON_UNQUOTE(JSON_EXTRACT(other, '$.status_code')), '?'),
    '/',
    IFNULL(JSON_UNQUOTE(JSON_EXTRACT(other, '$.error_type')), '?')
  ) AS cat,
  COUNT(*) AS cnt
FROM logs
WHERE user_id = {int(user_id)}
  AND type = 5
  AND created_at > UNIX_TIMESTAMP() - {int(window_days)} * 86400
GROUP BY cat
ORDER BY cnt DESC
LIMIT 20;
"""
    raw = run_readonly_sql(sql, mysql_container=mysql_container, ssh_host=ssh_host)
    qpu = DEFAULT_QUOTA_PER_UNIT
    unit_price = DEFAULT_UNIT_PRICE_EUR
    tokens: list[dict[str, Any]] = []
    ok_calls: dict[str, int] = {}
    errors: dict[str, int] = {}

    for line in raw.splitlines():
        parts = line.split("\t")
        if not parts:
            continue
        tag = parts[0]
        if tag == "OPT" and len(parts) >= 3:
            try:
                if parts[1] == "QuotaPerUnit":
                    qpu = float(parts[2])
                elif parts[1] == "Price":
                    unit_price = float(parts[2])
            except ValueError:
                pass
        elif tag == "TOK" and len(parts) >= 7 and parts[1].isdigit():
            tokens.append({
                "id": int(parts[1]),
                "status": int(parts[2]) if parts[2].isdigit() else 0,
                "created_time": int(parts[3]) if parts[3].isdigit() else 0,
                "used_quota": int(parts[4]) if parts[4].lstrip("-").isdigit() else 0,
                "remain_quota": int(parts[5]) if parts[5].lstrip("-").isdigit() else 0,
                "unlimited_quota": parts[6] == "1",
            })
        elif tag == "OKC" and len(parts) >= 3 and parts[1].isdigit() and parts[2].isdigit():
            ok_calls[parts[1]] = int(parts[2])
        elif tag == "ERR" and len(parts) >= 3 and parts[2].isdigit():
            cat = CAT_SAFE_RE.sub("", parts[1])[:48] or "?/?"
            errors[cat] = errors.get(cat, 0) + int(parts[2])

    return {
        "now_ts": int(time.time()),
        "quota_per_unit": qpu,
        "unit_price_eur": unit_price,
        "tokens": tokens,
        "ok_calls_by_token": ok_calls,
        "error_histogram_30d": errors,
    }


def summarize_key_health(
    data: dict[str, Any],
    *,
    window_days: int = 30,
    low_runway_pct: float = 20.0,
) -> dict[str, Any]:
    now_ts = int(data.get("now_ts") or time.time())
    qpu = float(data.get("quota_per_unit") or DEFAULT_QUOTA_PER_UNIT)
    unit_price = float(data.get("unit_price_eur") or DEFAULT_UNIT_PRICE_EUR)
    quota_per_eur = (qpu / unit_price) if (qpu > 0 and unit_price > 0) else (DEFAULT_QUOTA_PER_UNIT / DEFAULT_UNIT_PRICE_EUR)

    tokens = data.get("tokens") or []
    ok_calls = {str(k): int(v) for k, v in (data.get("ok_calls_by_token") or {}).items()}
    raw_errors = data.get("error_histogram_30d") or {}
    errors = {
        (CAT_SAFE_RE.sub("", str(k))[:48] or "?/?"): int(v)
        for k, v in raw_errors.items()
    }

    total_sold = len(tokens)
    activated = 0
    zero_call_keys: list[dict[str, Any]] = []
    low_runway_keys: list[dict[str, Any]] = []

    for t in tokens:
        tid = int(t["id"])
        status = int(t.get("status", 1))
        used = max(0, int(t.get("used_quota") or 0))
        remain = max(0, int(t.get("remain_quota") or 0))
        created = int(t.get("created_time") or 0)
        unlimited = bool(t.get("unlimited_quota"))
        calls = ok_calls.get(str(tid), 0)
        is_activated = (used > 0) or (calls >= 1)

        if is_activated:
            activated += 1
            total_q = used + remain
            if status == 1 and not unlimited and total_q > 0:
                rem_pct = (remain / total_q) * 100.0
                if rem_pct < low_runway_pct:
                    low_runway_keys.append({
                        "token": f"tok#{tid}",
                        "remaining_pct": round(rem_pct, 1),
                        "remain_eur": round(remain / quota_per_eur, 2),
                        "used_eur": round(used / quota_per_eur, 2),
                    })
        else:
            age_days = round(max(0, now_ts - created) / 86400.0, 1) if created > 0 else None
            zero_call_keys.append({
                "token": f"tok#{tid}",
                "age_days": age_days,
                "quota_eur": round(remain / quota_per_eur, 2),
            })

    activation_rate = round((activated / total_sold) * 100.0, 1) if total_sold > 0 else 0.0
    zero_call_keys.sort(key=lambda r: (r["age_days"] is None, -(r["age_days"] or 0)))
    low_runway_keys.sort(key=lambda r: r["remaining_pct"])

    return {
        "captured_at": dt.datetime.fromtimestamp(now_ts, tz=dt.timezone.utc).isoformat(timespec="seconds"),
        "window_days": window_days,
        "total_sold_keys": total_sold,
        "activated_keys": activated,
        "activation_rate_pct": activation_rate,
        "zero_call_keys": zero_call_keys,
        "low_runway_keys": low_runway_keys,
        "error_histogram_30d": dict(sorted(errors.items(), key=lambda kv: (-kv[1], kv[0]))),
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="Read-only masked EU key-health digest (tok#<id> only)")
    ap.add_argument("--fixture-json", default="", help="read offline JSON fixture instead of MySQL")
    ap.add_argument("--ssh-readonly", default="", help="run read-only docker exec over SSH host (e.g. api-relay)")
    ap.add_argument("--mysql-container", default=MYSQL_CONTAINER, help="MySQL container name")
    ap.add_argument("--user-id", type=int, default=None, help="keyshop user_id (auto-resolved if omitted)")
    ap.add_argument("--days", type=int, default=30, help="error histogram window in days (default: 30)")
    ap.add_argument("--prefixes", default="btc-,s4t-", help="comma-separated sold token name prefixes")
    ap.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    args = ap.parse_args()

    if args.fixture_json:
        data = json.loads(Path(args.fixture_json).read_text(encoding="utf-8"))
    else:
        uid = args.user_id
        if uid is None and not args.ssh_readonly:
            env = read_env(STACK_DIR / ".env")
            raw_uid = env.get("NEWAPI_USER_ID", "")
            if raw_uid.isdigit():
                uid = int(raw_uid)
        data = load_live_data(
            mysql_container=args.mysql_container,
            ssh_host=args.ssh_readonly,
            user_id=uid,
            window_days=args.days,
            prefixes=[p for p in args.prefixes.split(",") if p.strip()],
        )

    report = summarize_key_health(data, window_days=args.days)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))
    else:
        print(f"== EU key health {report['captured_at']} (window={report['window_days']}d) ==")
        print(
            f"  sold={report['total_sold_keys']} activated={report['activated_keys']} "
            f"activation_rate={report['activation_rate_pct']}%"
        )
        print(f"  zero_call_keys ({len(report['zero_call_keys'])}):")
        for z in report["zero_call_keys"]:
            print(f"    {z['token']} age={z['age_days']}d quota={z['quota_eur']:.2f} EUR")
        print(f"  low_runway_keys (<20%, {len(report['low_runway_keys'])}):")
        for lr in report["low_runway_keys"]:
            print(
                f"    {lr['token']} remaining={lr['remaining_pct']}% "
                f"remain={lr['remain_eur']:.2f} EUR used={lr['used_eur']:.2f} EUR"
            )
        print(f"  error_histogram_{report['window_days']}d: {report['error_histogram_30d']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
