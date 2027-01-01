#!/usr/bin/env python3
"""Periodic model health probe for the key-shop relay stack.

Probes every chat model in PROBE_GROUP with a dedicated low-privilege key and hides a model
from HIDE_GROUP after FAILS_TO_HIDE consecutive failures; a later success re-enables the exact
channels that were hidden. Writes state to model-health.json and logs one line per model.

    python3 model-health.py --dry-run     # report only, change nothing
    python3 model-health.py               # probe, update abilities, refresh /network if changed

Safety rails:
- Decouples PROBE_GROUP (internal-status-probe) from HIDE_GROUP (default) so client-restricted
  primary routes don't cause false 403 hides and RESTORE continues to probe hidden models.
- Never hides models that still have active unprobed serving channels (logs STANDBY_DEGRADED).
- Refuses bulk hides above MAX_HIDES_PER_RUN / MAX_HIDE_FRACTION (CIRCUIT_BREAKER).
- Serializes Claude streaming probes with SSE embedded-error checks to avoid 524 timeouts.
"""
import http.client
import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

STACK_DIR = os.environ.get("EU_STACK_DIR", os.path.dirname(os.path.abspath(__file__)))
BASE = os.environ.get("NEWAPI_URL", "http://127.0.0.1:8530").rstrip("/")
ENV = os.path.join(STACK_DIR, ".env")
STATE = os.path.join(STACK_DIR, "model-health.json")
UPSTREAMS = os.path.join(STACK_DIR, "export-upstreams.sh")
PROBE_KEY_FILE = os.environ.get("PROBE_KEY_FILE", os.path.join(STACK_DIR, "secrets", "model-health-key"))
MYSQL_CONTAINER = os.environ.get("MYSQL_CONTAINER", "cashu-demo-mysql")
PROBE_GROUP = os.environ.get("PROBE_GROUP", "internal-status-probe")
HIDE_GROUP = os.environ.get("HIDE_GROUP", "default")
SKIP_MODELS = {m.strip() for m in os.environ.get("MODEL_HEALTH_SKIP_MODELS", "").split(",") if m.strip()}
FAILS_TO_HIDE = int(os.environ.get("FAILS_TO_HIDE", "3"))
MAX_HIDES_PER_RUN = int(os.environ.get("MAX_HIDES_PER_RUN", "4"))
MAX_HIDE_FRACTION = float(os.environ.get("MAX_HIDE_FRACTION", "0.20"))
TIMEOUT = int(os.environ.get("PROBE_TIMEOUT_SEC", "75"))
SERIAL_PREFIXES = ("claude-",)  # serialize slow standby channels to avoid upstream timeout cascades
SERIAL_GAP_SEC = float(os.environ.get("SERIAL_GAP_SEC", "3.0"))
CLI = {
    "user-agent": "claude-cli/2.0.31 (external, cli)",
    "x-app": "cli",
    "anthropic-beta": "claude-code-20250219",
}

DRY = "--dry-run" in sys.argv


def load_env():
    env = {}
    if not os.path.isfile(ENV):
        return env
    for line in open(ENV, encoding="utf-8", errors="replace"):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def api(method, path, headers, body=None):
    req = urllib.request.Request(
        BASE + path,
        method=method,
        headers=headers,
        data=None if body is None else json.dumps(body, allow_nan=False).encode(),
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode())


def sql(query):
    p = subprocess.run(
        [
            "docker", "exec", "-i", MYSQL_CONTAINER, "sh", "-c",
            'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot newapi -N -B --raw',
        ],
        input=query.encode(),
        capture_output=True,
    )
    if p.returncode:
        raise RuntimeError(p.stderr.decode(errors="replace"))
    return p.stdout.decode(errors="replace")


def unprobed_serving_channels(model):
    safe = model.replace("'", "")
    q = (
        "SELECT a.channel_id FROM abilities a "
        "JOIN channels c ON c.id = a.channel_id "
        "WHERE a.`group`='%s' AND a.model='%s' AND a.enabled=1 AND c.status=1 "
        "AND a.channel_id NOT IN ("
        "  SELECT a2.channel_id FROM abilities a2 "
        "  JOIN channels c2 ON c2.id = a2.channel_id "
        "  WHERE a2.`group`='%s' AND a2.model='%s' AND a2.enabled=1 AND c2.status=1"
        ") ORDER BY a.channel_id;" % (HIDE_GROUP, safe, PROBE_GROUP, safe)
    )
    return [int(x) for x in sql(q).split()]


def log(msg):
    print("%s %s" % (datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), msg), flush=True)


def load_state():
    try:
        return json.load(open(STATE, encoding="utf-8"))
    except Exception:
        return {"models": {}}


def save_state(state):
    tmp = STATE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=1, sort_keys=True, allow_nan=False)
    os.replace(tmp, STATE)


# Keep one HTTP connection per worker alive through the run so upstream relays don't log cancelled reads.
PROBE_WORKER = threading.local()
PROBE_CONNECTIONS = []


def probe(model, key):
    t0 = time.time()
    if model.startswith("claude"):
        req = urllib.request.Request(
            BASE + "/v1/messages",
            method="POST",
            headers={
                "content-type": "application/json",
                "x-api-key": key,
                "anthropic-version": "2023-06-01",
                **CLI,
            },
            data=json.dumps({
                "model": model,
                "max_tokens": 8,
                "stream": True,
                "messages": [{"role": "user", "content": "ping"}],
            }, allow_nan=False).encode(),
        )
    else:
        req = urllib.request.Request(
            BASE + "/v1/chat/completions",
            method="POST",
            headers={"content-type": "application/json", "authorization": "Bearer " + key},
            data=json.dumps({
                "model": model,
                "max_tokens": 8,
                "messages": [{"role": "user", "content": "ping"}],
            }, allow_nan=False).encode(),
        )
    try:
        if not hasattr(PROBE_WORKER, "connection"):
            PROBE_WORKER.connection = http.client.HTTPConnection(req.host, timeout=TIMEOUT)
            PROBE_CONNECTIONS.append(PROBE_WORKER.connection)
        connection = PROBE_WORKER.connection
        connection.request("POST", req.selector, body=req.data, headers=dict(req.header_items()))
        response = connection.getresponse()
        body = response.read()
        if 200 <= response.status < 300:
            if model.startswith("claude") and (b'"type":"error"' in body or b'"type": "error"' in body):
                return "fail", "HTTP %s SSE error %s" % (response.status, body.decode(errors="replace")[:120])
            return "ok", "HTTP %s %.1fs" % (response.status, time.time() - t0)
        raw = body.decode(errors="replace")[:200]
        try:
            raw = json.loads(raw).get("error", {}).get("message", raw)
        except Exception:
            pass
        return ("skip" if response.status == 429 else "fail"), "HTTP %s %s" % (response.status, str(raw)[:140])
    except Exception as e:
        if hasattr(PROBE_WORKER, "connection"):
            PROBE_WORKER.connection.close()
            delattr(PROBE_WORKER, "connection")
        return "fail", "%s: %s" % (type(e).__name__, str(e)[:120])


def main():
    env_vars = load_env()
    headers = {
        "content-type": "application/json",
        "authorization": env_vars.get("NEWAPI_TOKEN", ""),
        "new-api-user": env_vars.get("NEWAPI_USER_ID", ""),
    }
    state = load_state()
    models = state.setdefault("models", {})

    if not os.path.exists(PROBE_KEY_FILE):
        log("ERROR missing probe key file %s" % PROBE_KEY_FILE)
        return 2
    key = open(PROBE_KEY_FILE, encoding="utf-8").read().strip()
    if not key.startswith("sk-"):
        key = "sk-" + key

    try:
        pricing = api("GET", "/api/pricing", headers)["data"]
        catalog = [
            m["model_name"]
            for m in pricing
            if PROBE_GROUP in (m.get("enable_groups") or [])
            and m.get("quota_type") != 1
            and m["model_name"] not in SKIP_MODELS
        ]
        catalog.sort()
        log(
            "probing %d models in group %s (target=%s)%s"
            % (len(catalog), PROBE_GROUP, HIDE_GROUP, " (dry run)" if DRY else "")
        )
        if not catalog:
            log("ERROR empty catalog for group %s — sync-channels.sh not yet run?" % PROBE_GROUP)
            return 2

        results = {}
        serial_models = [m for m in catalog if m.startswith(SERIAL_PREFIXES)]
        parallel_models = [m for m in catalog if not m.startswith(SERIAL_PREFIXES)]
        for i, model in enumerate(serial_models):
            if i > 0:
                time.sleep(SERIAL_GAP_SEC)
            st, msg = probe(model, key)
            results[model] = (st, msg)
            log("%-42s %-4s %s" % (model, {"ok": "ok", "fail": "FAIL", "skip": "skip"}[st], msg))

        def run(m):
            time.sleep(0.5)
            return probe(m, key)

        with ThreadPoolExecutor(max_workers=2) as ex:
            for model, (st, msg) in zip(parallel_models, ex.map(run, parallel_models)):
                results[model] = (st, msg)
                log("%-42s %-4s %s" % (model, {"ok": "ok", "fail": "FAIL", "skip": "skip"}[st], msg))

        failed = [m for m in catalog if results[m][0] == "fail"]
        if len(failed) > len(catalog) / 2:
            log(
                "ERROR %d/%d failed - looks like an upstream-wide outage, not touching abilities"
                % (len(failed), len(catalog))
            )
            return 3

        changed = False
        pending_hides = []
        for model in catalog:
            st = results[model][0]
            rec = models.setdefault(model, {"fails": 0, "disabled": False, "channels": []})
            if st == "skip":
                rec["last_error"] = results[model][1]
                continue
            if st == "ok":
                rec["fails"] = 0
                rec["standby_degraded"] = False
                rec["last_ok"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
                if rec.get("disabled"):
                    chans = rec.get("channels") or []
                    log("RESTORE %s (channels %s)" % (model, chans))
                    if not DRY:
                        if chans:
                            sql(
                                "UPDATE abilities SET enabled=1 WHERE `group`='%s' AND model='%s' AND channel_id IN (%s);"
                                % (HIDE_GROUP, model.replace("'", ""), ",".join(str(int(c)) for c in chans))
                            )
                        rec["disabled"] = False
                        rec["channels"] = []
                        changed = True
                rec["last_error"] = ""
            else:
                rec["fails"] = int(rec.get("fails", 0)) + 1
                rec["last_error"] = results[model][1]
                rec["last_fail"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
                if rec["fails"] >= FAILS_TO_HIDE and not rec.get("disabled"):
                    unprobed = unprobed_serving_channels(model)
                    if unprobed:
                        rec["standby_degraded"] = True
                        log(
                            "ERROR STANDBY_DEGRADED %s after %d failures (primary unprobed channels %s kept online): %s"
                            % (model, rec["fails"], unprobed, results[model][1])
                        )
                    else:
                        pending_hides.append(model)

        max_allowed = min(MAX_HIDES_PER_RUN, max(1, int(len(catalog) * MAX_HIDE_FRACTION)))
        if len(pending_hides) > max_allowed:
            log(
                "ERROR CIRCUIT_BREAKER refusing to hide %d/%d models (%s) - likely shared upstream outage"
                % (len(pending_hides), len(catalog), ",".join(pending_hides[:8]))
            )
        else:
            for model in pending_hides:
                rec = models[model]
                safe = model.replace("'", "")
                rows = sql(
                    "SELECT channel_id FROM abilities WHERE `group`='%s' AND model='%s' AND enabled=1;"
                    % (HIDE_GROUP, safe)
                ).split()
                chans = [int(x) for x in rows]
                log("HIDE %s after %d failures (channels %s): %s" % (model, rec["fails"], chans, results[model][1]))
                if not DRY:
                    sql("UPDATE abilities SET enabled=0 WHERE `group`='%s' AND model='%s';" % (HIDE_GROUP, safe))
                    rec["disabled"] = True
                    rec["channels"] = chans
                    changed = True

        if not DRY:
            save_state(state)
        if changed and not DRY:
            subprocess.run(
                [UPSTREAMS],
                cwd=STACK_DIR,
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            log("abilities changed; refreshed /network snapshot")
        auto_disabled = [int(x) for x in sql("SELECT id FROM channels WHERE status=3 ORDER BY id;").split()]
        if auto_disabled:
            log("WARN AUTO_DISABLED_CHANNELS %s" % (auto_disabled,))
        return 0
    finally:
        for connection in PROBE_CONNECTIONS:
            connection.close()
        PROBE_CONNECTIONS.clear()


if __name__ == "__main__":
    sys.exit(main())
