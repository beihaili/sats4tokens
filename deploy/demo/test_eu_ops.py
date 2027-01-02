#!/usr/bin/env python3
from __future__ import annotations

import ast
import datetime as dt
import importlib.util
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

DEMO_DIR = Path(__file__).resolve().parent


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def find_private_ops_dir() -> Path | None:
    env_dir = os.environ.get("EU_PRIVATE_OPS_DIR", "").strip()
    if env_dir:
        p = Path(env_dir)
        if p.is_dir():
            return p
    candidate = DEMO_DIR.parents[2].parent / "ops"
    if (candidate / "notify.sh").is_file() and (candidate / "alert-gate.sh").is_file():
        return candidate
    return None


SQL_WRITE_RE = re.compile(
    r"\b(?:INSERT\s+INTO|INSERT\s+IGNORE|UPDATE\s+[`A-Za-z_]|DELETE\s+FROM|"
    r"REPLACE\s+INTO|ALTER\s+TABLE|DROP\s+TABLE|TRUNCATE\s+|CREATE\s+TABLE|"
    r"GRANT\s+|REVOKE\s+|START\s+TRANSACTION)\b",
    re.IGNORECASE,
)


class TestReadOnlyAndHygiene(unittest.TestCase):
    def _assert_zero_sql_writes(self, script_path: Path) -> None:
        src = script_path.read_text(encoding="utf-8")
        tree = ast.parse(src, filename=str(script_path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                self.assertIsNone(
                    SQL_WRITE_RE.search(node.value),
                    f"{script_path.name} contains SQL write statement: {node.value[:120]!r}",
                )

    def test_ast_zero_sql_writes_in_readonly_observers(self) -> None:
        self._assert_zero_sql_writes(DEMO_DIR / "eu-fast-watch.py")
        self._assert_zero_sql_writes(DEMO_DIR / "eu-key-health.py")
        self._assert_zero_sql_writes(DEMO_DIR / "eu-ops-check.py")

    def test_key_health_never_selects_secret_or_pii_columns(self) -> None:
        src = (DEMO_DIR / "eu-key-health.py").read_text(encoding="utf-8")
        for forbidden in ("SELECT `key`", ", key,", "username,", "email,", ", ip,"):
            self.assertNotIn(forbidden, src)

    def test_shell_syntax_all_demo_scripts(self) -> None:
        for name, shell in (
            ("health.sh", "bash"),
            ("backup-eu.sh", "bash"),
            ("model-health.sh", "sh"),
            ("sync-channels.sh", "sh"),
        ):
            p = subprocess.run([shell, "-n", str(DEMO_DIR / name)], capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, f"{name} failed {shell} -n: {p.stderr}")

    def test_public_repo_demo_scripts_pure_english_no_leaks(self) -> None:
        cjk_re = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]")
        home_re = re.compile(r"/(?:Us" + r"ers|ho" + r"me)/[A-Za-z0-9._-]+")
        private_ip_re = re.compile(
            r"(?<![:.])\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|"
            r"172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b"
        )
        owned = (
            "eu-ops-check.py",
            "health.sh",
            "model-health.sh",
            "sync-channels.sh",
            "backup-eu.sh",
            "eu-fast-watch.py",
            "eu-key-health.py",
            "test_eu_ops.py",
        )
        for name in owned:
            body = (DEMO_DIR / name).read_text(encoding="utf-8")
            self.assertIsNone(cjk_re.search(body), f"{name} contains CJK characters")
            self.assertIsNone(home_re.search(body), f"{name} contains local home path")
            self.assertIsNone(private_ip_re.search(body), f"{name} contains private IP")


class TestO1AlertingAndModelHealth(unittest.TestCase):
    def test_model_health_sh_routes_warn_auto_disabled_via_gate_and_dedups(self) -> None:
        ops_dir = find_private_ops_dir()
        with tempfile.TemporaryDirectory(prefix="eu-mh-test-") as td:
            root = Path(td)
            (root / "monitor" / "state").mkdir(parents=True)
            fake_py = root / "model-health.py"
            fake_py.write_text(
                "print('2027-01-01T06:00:00Z WARN AUTO_DISABLED_CHANNELS [198]')\n",
                encoding="utf-8",
            )
            send_log = root / "sent.log"
            fake_notify = root / "monitor" / "notify.sh"
            fake_notify.write_text(
                f"#!/usr/bin/env bash\nbody=$(cat)\nprintf '%s|%s|%s\\n' \"$1\" \"$2\" \"$body\" >> '{send_log}'\n",
                encoding="utf-8",
            )
            fake_notify.chmod(0o755)

            gate_dest = root / "monitor" / "alert-gate.sh"
            if ops_dir:
                gate_dest.write_text((ops_dir / "alert-gate.sh").read_text(encoding="utf-8"), encoding="utf-8")
            else:
                gate_dest.write_text(
                    "#!/usr/bin/env bash\n"
                    "state=\"$ALERT_GATE_STATE\"\n"
                    "if [ -f \"$state\" ]; then echo 'GATE: blocked by cooldown'; exit 0; fi\n"
                    "touch \"$state\"\n"
                    "cat | \"$NOTIFY_SCRIPT\" \"$1\" \"$3\" -\n",
                    encoding="utf-8",
                )
            gate_dest.chmod(0o755)

            env = dict(os.environ)
            env.update({
                "EU_STACK_DIR": str(root),
                "MODEL_HEALTH_PY": str(fake_py),
                "ALERT_GATE": str(gate_dest),
                "NOTIFY_SCRIPT": str(fake_notify),
                "ALERT_GATE_STATE": str(root / "monitor" / "state" / "alert-gate.state"),
                "ALERT_GATE_NOW_EPOCH": "1798786000",
            })
            r1 = subprocess.run(["sh", str(DEMO_DIR / "model-health.sh")], env=env, capture_output=True, text=True)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            lines1 = send_log.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines1), 1)
            self.assertIn("WARN AUTO_DISABLED_CHANNELS [198]", lines1[0])

            env["ALERT_GATE_NOW_EPOCH"] = str(1798786000 + 1800)
            r2 = subprocess.run(["sh", str(DEMO_DIR / "model-health.sh")], env=env, capture_output=True, text=True)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            lines2 = send_log.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines2), 1)

            gate_dest.unlink()
            r3 = subprocess.run(["sh", str(DEMO_DIR / "model-health.sh")], env=env, capture_output=True, text=True)
            self.assertEqual(r3.returncode, 0, r3.stderr)
            lines3 = send_log.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(lines3), 2)

    def test_private_ops_notify_scrubber_and_budget_isolation(self) -> None:
        ops_dir = find_private_ops_dir()
        if ops_dir is None:
            self.skipTest("private ops/ directory not present")

        notify_sh = ops_dir / "notify.sh"
        gate_sh = ops_dir / "alert-gate.sh"

        with tempfile.TemporaryDirectory(prefix="eu-o1-test-") as td:
            root = Path(td)
            feed_file = root / "bark-feed.jsonl"
            state_file = root / "alert-gate.state"

            fake_key = "sk-" + ("a" * 48)
            fake_bearer = "Bearer eyJhbGciOi.fake.sig"
            fake_xapi = "x-api-key: secret_val_999"
            fake_cashu = "cashuAeyJ0b2tlbiI6InRlc3QifQ=="
            fake_nwc = "nostr+walletconnect://deadbeef?relay=wss://relay.example&secret=topsecret"
            fake_ln = "lnbc500n1p3testinvoice0000"
            fake_pay = "/pay/CK99887766"
            fake_order = "CK44556677"
            fake_mysql = "MYSQL_PWD=rootpass123"
            fake_seed = "seed=0123456789abcdef"
            fake_ip = "203.0.113.42"
            fake_email = "alice@example.org"

            payload = "\n".join([
                f"key={fake_key}",
                fake_bearer,
                fake_xapi,
                fake_cashu,
                fake_nwc,
                fake_ln,
                f"url=https://sats4tokens.com{fake_pay}",
                f"order={fake_order}",
                fake_mysql,
                fake_seed,
                f"remote={fake_ip} local=127.0.0.1",
                f"contact={fake_email}",
            ])

            env = dict(os.environ)
            env.update({
                "DRY_RUN": "1",
                "BARK_FEED_FILE": str(feed_file),
                "NOTIFY_SOURCE": "unit-test-o1",
                "NOTIFY_FOOTER": "0",
            })
            r = subprocess.run(
                ["bash", str(notify_sh), "warn", f"Alert {fake_order} {fake_key}", "-"],
                input=payload,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertTrue(feed_file.is_file())
            mode = stat.S_IMODE(feed_file.stat().st_mode)
            self.assertEqual(mode, 0o600)

            feed_lines = feed_file.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len(feed_lines), 1)
            rec = json.loads(feed_lines[0])
            self.assertEqual(rec["source"], "unit-test-o1")

            combined = r.stdout + "\n" + json.dumps(rec, ensure_ascii=False)
            for secret in (
                fake_key,
                "eyJhbGciOi.fake.sig",
                "secret_val_999",
                fake_cashu,
                "topsecret",
                fake_ln,
                "CK99887766",
                fake_order,
                "rootpass123",
                "0123456789abcdef",
                fake_ip,
                fake_email,
            ):
                self.assertNotIn(secret, combined, f"secret leaked: {secret}")
            self.assertIn("127.0.0.1", combined)

            dry_shim = root / "notify-dry-shim.sh"
            dry_shim.write_text(
                f"#!/usr/bin/env bash\nexec env DRY_RUN=1 BARK_FEED_FILE='{feed_file}' NOTIFY_FOOTER=0 bash '{notify_sh}' \"$@\"\n",
                encoding="utf-8",
            )
            dry_shim.chmod(0o755)

            base_env = dict(os.environ)
            base_env.update({
                "ALERT_GATE_STATE": str(state_file),
                "NOTIFY_SCRIPT": str(dry_shim),
                "ALERT_DAILY_BUDGET": "3",
                "ALERT_GATE_NOW_EPOCH": "1798786000",
            })
            for ch in (26, 146, 150):
                p = subprocess.run(
                    ["bash", str(gate_sh), "warn", f"cb-open-ch{ch}", f"CB ch{ch}", f"ch{ch} open"],
                    env=base_env,
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(p.returncode, 0, p.stderr)
                self.assertIn("GATE: sent", p.stdout)

            p_blk = subprocess.run(
                ["bash", str(gate_sh), "warn", "cb-open-ch999", "CB ch999", "ch999 open"],
                env=base_env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(p_blk.returncode, 0)
            self.assertIn("GATE: blocked by daily budget", p_blk.stdout)

            p_crit = subprocess.run(
                ["bash", str(gate_sh), "critical", "eu-fw-paid-no-delivery", "Sev0 paid", "paidWithoutDelivery=1"],
                env=base_env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(p_crit.returncode, 0)
            self.assertIn("GATE: sent", p_crit.stdout)

            bypass_env = dict(base_env, ALERT_BYPASS_BUDGET="1")
            p_byp = subprocess.run(
                ["bash", str(gate_sh), "warn", "eu-model-health", "EU model health", "WARN AUTO_DISABLED_CHANNELS [198]"],
                env=bypass_env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(p_byp.returncode, 0)
            self.assertIn("bypass_budget=1", p_byp.stdout)

            fail_shim = root / "notify-fail-shim.sh"
            fail_shim.write_text("#!/usr/bin/env bash\nexit 1\n", encoding="utf-8")
            fail_shim.chmod(0o755)
            fail_env = dict(base_env, NOTIFY_SCRIPT=str(fail_shim), ALERT_BYPASS_BUDGET="1")
            pf1 = subprocess.run(
                ["bash", str(gate_sh), "critical", "eu-fail-test", "Fail test", "body"],
                env=fail_env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(pf1.returncode, 1)
            pf2 = subprocess.run(
                ["bash", str(gate_sh), "critical", "eu-fail-test", "Fail test", "body"],
                env=fail_env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(pf2.returncode, 0)
            self.assertIn("GATE: blocked by cooldown", pf2.stdout)


class TestO2OpsCheckAndFastWatch(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.ops_mod = load_module("eu_ops_check", DEMO_DIR / "eu-ops-check.py")
        cls.fw_mod = load_module("eu_fast_watch", DEMO_DIR / "eu-fast-watch.py")

    def test_ops_check_pool_thresholds_and_stable_unmatched(self) -> None:
        for avail, unmatched, exp_w, exp_f in (
            (536.84, 0, 0, 0),
            (140.0, 0, 1, 0),
            (85.0, 0, 0, 1),
            (200.0, 1, 0, 1),
        ):
            warns: list[str] = []
            fails: list[str] = []
            payload = {"fiat": "eur", "pool": {"available": avail, "owed": 20.0, "pending": 0}, "stable": {"unmatched": unmatched}}
            with mock.patch.object(self.ops_mod, "fetch_json", return_value=(200, payload, None)):
                res = self.ops_mod.check_pool({"ADMIN_KEY": "dummy"}, warns, fails)
            self.assertTrue(res["checked"])
            self.assertEqual(len(warns), exp_w, f"avail={avail} warns={warns}")
            self.assertEqual(len(fails), exp_f, f"avail={avail} fails={fails}")

    def test_ops_check_compare_freshness_25d_warn_30d_fail(self) -> None:
        with tempfile.TemporaryDirectory(prefix="eu-cmp-test-") as td:
            cmp_path = Path(td) / "compare.ts"
            cmp_path.write_text("export const CHECKED = '2026-12-06';\n", encoding="utf-8")
            with mock.patch.dict(os.environ, {"COMPARE_TS_PATH": str(cmp_path)}):
                w, f = [], []
                self.ops_mod.check_compare_freshness(w, f, today=dt.date(2026, 12, 30))
                self.assertEqual((w, f), ([], []))

                w, f = [], []
                self.ops_mod.check_compare_freshness(w, f, today=dt.date(2026, 12, 31))
                self.assertEqual(len(w), 1)
                self.assertEqual(len(f), 0)

                w, f = [], []
                self.ops_mod.check_compare_freshness(w, f, today=dt.date(2027, 1, 1))
                self.assertEqual(len(w), 1)
                self.assertEqual(len(f), 0)

                w, f = [], []
                self.ops_mod.check_compare_freshness(w, f, today=dt.date(2027, 1, 6))
                self.assertEqual(len(w), 0)
                self.assertEqual(len(f), 1)

    def test_ops_check_public_endpoints_and_explicit_user_agent(self) -> None:
        seen_headers: list[dict[str, str]] = []

        class FakeResp:
            status = 200
            def __init__(self, body: bytes) -> None:
                self._body = body
            def read(self) -> bytes:
                return self._body
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False

        def fake_urlopen(req, timeout=12):
            seen_headers.append({k.lower(): v for k, v in req.header_items()})
            if req.full_url.endswith("/healthz"):
                return FakeResp(b'{"status":"ok"}')
            return FakeResp(b'{"success":true}')

        warns, fails = [], []
        with mock.patch.object(self.ops_mod.urllib.request, "urlopen", side_effect=fake_urlopen):
            res = self.ops_mod.check_public_endpoints(
                {"SHOP_URL": "https://sats4tokens.com", "CONSOLE_URL": "https://api.sats4tokens.com"},
                warns,
                fails,
            )
        self.assertTrue(res["checked"])
        self.assertTrue(res["shop_healthz"]["ok"])
        self.assertTrue(res["console_status"]["ok"])
        self.assertEqual((warns, fails), ([], []))
        self.assertEqual(len(seen_headers), 2)
        for h in seen_headers:
            self.assertIn("user-agent", h)
            self.assertNotIn("Python-urllib", h["user-agent"])

    def test_ops_check_cb_open_and_catalog_hidden_excluded(self) -> None:
        with tempfile.TemporaryDirectory(prefix="eu-cb-test-") as td:
            stack = Path(td)
            (stack / "monitor" / "state").mkdir(parents=True)
            cb_state = {
                "channels": {
                    "26": {
                        "channel_id": 26,
                        "state": "OPEN",
                        "tripped_by": "circuit-breaker",
                        "saved_enabled_abilities": [["internal-status-probe", "gpt-5.6-sol"], ["internal-status-probe", "gpt-5.6-terra"]],
                    },
                    "146": {
                        "channel_id": 146,
                        "state": "OPEN",
                        "tripped_by": "circuit-breaker",
                        "saved_enabled_abilities": [["default", "codex-auto-review"]],
                    },
                    "150": {
                        "channel_id": 150,
                        "state": "OPEN",
                        "tripped_by": "circuit-breaker",
                        "saved_enabled_abilities": [["internal-status-probe", "gpt-5.6-sol"]],
                    },
                }
            }
            (stack / "monitor" / "state" / "channel-circuit-breaker-eu-state.json").write_text(
                json.dumps(cb_state), encoding="utf-8"
            )
            now_iso = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
            mh_state = {
                "models": {
                    "claude-sonnet-5-6": {"fails": 3, "disabled": False, "last_fail": now_iso},
                    "gpt-5.6-luna": {"fails": 35, "disabled": True, "last_fail": now_iso},
                    "gpt-5.6-sol": {"fails": 35, "disabled": True, "last_fail": now_iso},
                    "gpt-5.6-terra": {"fails": 35, "disabled": True, "last_fail": now_iso},
                    "minimax-m2.5": {"fails": 36, "disabled": True, "last_fail": now_iso},
                    "minimax-m3": {"fails": 36, "disabled": True, "last_fail": now_iso},
                }
            }
            (stack / "model-health.json").write_text(json.dumps(mh_state), encoding="utf-8")

            sql_out = "\n".join([
                "S3\t198\tclaude-opus-5-6,claude-sonnet-5-6",
                "AB\t13",
                "AB\t38",
                "DEF\tclaude-opus-5-6\t122",
                "DEF\tclaude-sonnet-5-6\t122",
                "DEF\tmodel-a\t13",
                "DEF\tmodel-b\t38",
                "PRB\tgpt-5.6-sol\t190",
                "PRB\tmodel-a\t13",
                "PRB\tmodel-b\t38",
            ])

            warns: list[str] = []
            fails: list[str] = []
            with mock.patch.object(self.ops_mod, "STACK_DIR", stack), \
                 mock.patch.object(self.ops_mod, "run_cmd", return_value=(0, sql_out, "")):
                routing = self.ops_mod.check_routing_and_probe_health(warns, fails, {})

            self.assertEqual(routing["status3_channels"], [198])
            self.assertEqual(routing["probe_gap"], ["claude-opus-5-6", "claude-sonnet-5-6"])
            self.assertEqual(routing["single_route_autoban"], ["ch13", "ch38"])
            self.assertEqual(routing["cb_open_channels"], [26, 146, 150])
            self.assertEqual(routing["model_health"]["cb_open"], ["gpt-5.6-sol", "gpt-5.6-terra"])
            hidden = set(routing["model_health"]["disabled"])
            self.assertEqual(len(hidden), 5)

            cn_data = {"data": [
                {"model_name": m, "model_ratio": 1}
                for m in ("gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "minimax-m2.5", "minimax-m3", "gemini-3.8-flash")
            ]}
            eu_data = {"data": [
                {"model_name": "gemini-3.8-flash", "model_ratio": 2},
            ]}
            cat_warns: list[str] = []
            with mock.patch.object(self.ops_mod, "fetch_json", side_effect=[(200, cn_data, None), (200, eu_data, None)]):
                cat = self.ops_mod.check_catalog_drift(cat_warns, env={}, hidden_models=hidden)
            self.assertEqual(cat["drift_count"], 1)
            self.assertEqual(cat["changed"], ["gemini-3.8-flash"])
            self.assertEqual(cat["only_cn"], [])
            self.assertEqual(len(cat["hidden_excluded"]), 5)

    def test_fast_watch_replay_sev0_g2_and_zero_duplicates(self) -> None:
        base_containers = {
            c: {"status": "running", "health": "healthy"}
            for c in self.fw_mod.CONTAINERS
        }
        baseline_snapshot = {
            "now_ts": 1798785600,
            "healthz": {
                "http": 200,
                "ok": True,
                "status": "ok",
                "mintReady": True,
                "openOrders": {"pending": 0, "settling": 0, "paidWithoutDelivery": 0, "needsRefund": 0},
            },
            "admin": {
                "fiat": "eur",
                "pool": {"available": 536.84, "owed": 27.03, "pending": 0},
                "stable": {"unmatched": 0},
                "funnel": [{"day": "2026-12-25", "ref": "direct", "paid": 1}],
                "orders": [
                    {
                        "id": "CKHIST0001",
                        "kind": "key",
                        "state": "PAID",
                        "fiat": "eur",
                        "money": "9.35",
                        "ref": "direct",
                        "paid": {"via": "tron-usdt", "at": 1798191611693},
                        "notify": {"done": True},
                    }
                ],
            },
            "containers": base_containers,
            "status3_channels": [198],
            "backup_log_last_line": "2027-01-01T04:17:00Z ok db=9.1M files=188K 20270101-0417",
            "backup_age_hours": 2.5,
        }

        with tempfile.TemporaryDirectory(prefix="eu-fw-test-") as td:
            root = Path(td)
            state_file = root / "state.json"
            fix0 = root / "fix0.json"
            fix0.write_text(json.dumps(baseline_snapshot), encoding="utf-8")

            t0 = time.monotonic()
            r0 = subprocess.run(
                [sys.executable, str(DEMO_DIR / "eu-fast-watch.py"), "--fixture-json", str(fix0), "--state", str(state_file), "--dry-run", "--json"],
                capture_output=True,
                text=True,
            )
            self.assertLess(time.monotonic() - t0, 3.0)
            self.assertEqual(r0.returncode, 0, r0.stderr)
            out0 = json.loads(r0.stdout)
            self.assertTrue(out0["first_run"])
            keys0 = [a["dedup_key"] for a in out0["emitted"]]
            self.assertEqual(keys0, ["eu-fw-status3"])

            snap1 = json.loads(json.dumps(baseline_snapshot))
            snap1["now_ts"] = 1798785900
            snap1["healthz"]["openOrders"]["paidWithoutDelivery"] = 1
            snap1["admin"]["pool"]["available"] = 85.0
            snap1["admin"]["funnel"].append({"day": "2027-01-01", "ref": "hn", "paid": 1})
            raw_oid = "CKEXT998877"
            raw_key = "sk-" + ("b" * 48)
            snap1["admin"]["orders"].extend([
                {
                    "id": raw_oid,
                    "apiKey": raw_key,
                    "kind": "key",
                    "state": "PAID",
                    "fiat": "eur",
                    "money": "5",
                    "ref": "hn",
                    "paid": {"via": "lightning", "at": 1798785850000},
                    "notify": {"done": True},
                },
                {
                    "id": "CKPROOF001",
                    "kind": "key",
                    "state": "PAID",
                    "fiat": "eur",
                    "money": "0.9",
                    "ref": "proof-direct",
                    "paid": {"via": "proof", "at": 1798785860000},
                    "notify": {"done": True},
                },
                {
                    "id": "CKTEST0001",
                    "kind": "key",
                    "state": "PAID",
                    "fiat": "eur",
                    "money": "1",
                    "ref": "self-test",
                    "paid": {"via": "lightning", "at": 1798785870000},
                    "notify": {"done": True},
                },
            ])
            fix1 = root / "fix1.json"
            fix1.write_text(json.dumps(snap1), encoding="utf-8")

            r1 = subprocess.run(
                [sys.executable, str(DEMO_DIR / "eu-fast-watch.py"), "--fixture-json", str(fix1), "--state", str(state_file), "--dry-run", "--json"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r1.returncode, 0, r1.stderr)
            out1 = json.loads(r1.stdout)
            self.assertLess(out1["elapsed_ms"], 3000.0)
            by_key = {a["dedup_key"]: a for a in out1["emitted"]}
            self.assertIn("eu-fw-paid-no-delivery", by_key)
            self.assertIn("eu-fw-pool-low", by_key)
            self.assertNotIn("eu-fw-status3", by_key)
            g2_alerts = [a for a in out1["emitted"] if a["dedup_key"].startswith("eu-g2-paid-")]
            self.assertEqual(len(g2_alerts), 1)
            g2 = g2_alerts[0]
            self.assertEqual(g2["bark_sound"], "paymentsuccess")
            self.assertTrue(g2["bypass_budget"])
            self.assertIn("ref=hn", g2["body"])
            self.assertIn("5.00 EUR", g2["body"])
            self.assertIn("via=lightning", g2["body"])
            self.assertIn("paid_14d=2", g2["body"])
            dumped = r1.stdout + state_file.read_text(encoding="utf-8")
            self.assertNotIn(raw_oid, dumped)
            self.assertNotIn(raw_key, dumped)
            self.assertNotIn("/pay/", dumped)

            r2 = subprocess.run(
                [sys.executable, str(DEMO_DIR / "eu-fast-watch.py"), "--fixture-json", str(fix1), "--state", str(state_file), "--dry-run", "--json"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r2.returncode, 0, r2.stderr)
            out2 = json.loads(r2.stdout)
            self.assertEqual(out2["emitted_count"], 0)

    def test_fast_watch_mint_down_5m_threshold(self) -> None:
        cfg = self.fw_mod.WatchConfig()
        state = {"last_seen_paid_ts": 0, "seen_order_hashes": [], "active_alerts": {}, "mint_down_since": None}
        snap = {
            "healthz": {"http": 200, "ok": True, "status": "ok", "mintReady": False, "mintError": "timeout", "openOrders": {}},
            "admin": {"pool": {"available": 500}, "stable": {"unmatched": 0}, "orders": []},
            "containers": {c: {"status": "running", "health": "healthy"} for c in self.fw_mod.CONTAINERS},
            "status3_channels": [],
            "backup_log_last_line": "2027-01-01T04:17:00Z ok db=9M files=100K 20270101-0417",
            "backup_age_hours": 1.0,
        }
        a1, state = self.fw_mod.evaluate_snapshot(snap, state, first_run=False, now_ts=1000, config=cfg)
        self.assertEqual(a1, [])
        self.assertEqual(state["mint_down_since"], 1000)

        a2, state = self.fw_mod.evaluate_snapshot(snap, state, first_run=False, now_ts=1300, config=cfg)
        self.assertEqual(a2, [])

        a3, state = self.fw_mod.evaluate_snapshot(snap, state, first_run=False, now_ts=1301, config=cfg)
        self.assertEqual([a["dedup_key"] for a in a3], ["eu-fw-mint-down"])
        self.assertIn("Do NOT restart gateway", a3[0]["body"])

        snap["healthz"]["mintReady"] = True
        a4, state = self.fw_mod.evaluate_snapshot(snap, state, first_run=False, now_ts=1400, config=cfg)
        self.assertEqual(a4, [])
        self.assertIsNone(state["mint_down_since"])
        self.assertNotIn("eu-fw-mint-down", state["active_alerts"])

    def test_health_sh_invokes_eu_ops_check_without_split_brain(self) -> None:
        with tempfile.TemporaryDirectory(prefix="eu-health-test-") as td:
            root = Path(td)
            stack = root / "stack"
            backups = root / "backups"
            bin_dir = root / "bin"
            stack.mkdir()
            backups.mkdir()
            bin_dir.mkdir()

            (stack / ".env").write_text(
                "ADMIN_KEY=dummy\nMINT_URL=https://mint.example\nSHOP_URL=https://shop.example\nCONSOLE_URL=https://api.example\n",
                encoding="utf-8",
            )
            (backups / "backup.log").write_text("2027-01-01T04:17:00Z ok db=9M files=188K 20270101-0417\n", encoding="utf-8")
            (backups / "eu-newapi-20270101-0417.sql.gz").write_bytes(b"ok")

            fake_ops_report = {
                "verdict": "WARN",
                "compare": {"checked": True, "date": "2026-12-06", "age_days": 26},
                "pat": {"checked": True, "never_expires": True},
                "mint": {"ok": True, "nut4": True, "nut7": True, "nut9": True, "nut17": True},
                "routing": {
                    "probe_gap": ["claude-opus-5-6", "claude-sonnet-5-6"],
                    "single_route_autoban": ["ch13", "ch38"],
                    "cb_open_channels": [26, 146, 150],
                    "model_health": {"cb_open": ["gpt-5.6-sol"], "stale_gt_8h": []},
                },
                "guard": {"active": True, "age_minutes": 150.0},
                "catalog": {"checked": True, "cn_models": 55, "eu_models": 52, "drift_count": 1, "hidden_excluded": ["gpt-5.6-sol"]},
                "warnings": [
                    "compare.ts CHECKED 2026-12-06 is 26d old (>= 25d)",
                    "probe coverage gap 2 (claude-opus-5-6,claude-sonnet-5-6)",
                    "single-route auto_ban=1 (ch13,ch38)",
                    "stale active change guard (150.0m old)",
                    "catalog drift 1 (gemini-3.8-flash)",
                ],
                "failures": [],
            }
            fake_ops = stack / "eu-ops-check.py"
            fake_ops.write_text(
                f"import json, sys\nprint(json.dumps({fake_ops_report!r}))\nsys.exit(1)\n",
                encoding="utf-8",
            )

            (bin_dir / "docker").write_text(
                "#!/usr/bin/env bash\n"
                "case \"$1\" in\n"
                "  inspect) echo 'running healthy 0 2026-12-01T00:00:00.000Z' ;;\n"
                "  logs) exit 0 ;;\n"
                "  exec) cat >/dev/null; echo '0' ;;\n"
                "esac\n",
                encoding="utf-8",
            )
            (bin_dir / "curl").write_text(
                "#!/usr/bin/env bash\n"
                "args=\"$*\"\n"
                "case \"$args\" in\n"
                "  *-K\\ -*) cat >/dev/null; echo '{\"fiat\":\"eur\",\"pool\":{\"available\":536.84,\"pending\":0,\"alert\":30},\"stable\":{\"unmatched\":0},\"orders\":[]}' ;;\n"
                "  */v1/info*) printf '{\"nuts\":{\"4\":{},\"7\":{},\"9\":{}}}\\n200 0.10s\\n' ;;\n"
                "  *) echo '200 0.10s' ;;\n"
                "esac\n",
                encoding="utf-8",
            )
            (bin_dir / "df").write_text("#!/usr/bin/env sh\necho 'Use%'\necho '52%'\n", encoding="utf-8")
            (bin_dir / "stat").write_text("#!/usr/bin/env sh\necho '1798780000'\n", encoding="utf-8")
            (bin_dir / "date").write_text(
                "#!/usr/bin/env sh\n"
                "case \"$*\" in\n"
                "  *+%s*) echo '1798786000' ;;\n"
                "  *) echo '2027-01-01T06:50:00Z' ;;\n"
                "esac\n",
                encoding="utf-8",
            )
            for tool in ("docker", "curl", "df", "stat", "date"):
                (bin_dir / tool).chmod(0o755)

            env = dict(os.environ)
            env.update({
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "EU_STACK_DIR": str(stack),
                "EU_BACKUP_DIR": str(backups),
                "EU_OPS_CHECK": str(fake_ops),
            })
            r = subprocess.run(["bash", str(DEMO_DIR / "health.sh")], env=env, capture_output=True, text=True)
            self.assertEqual(r.returncode, 1, r.stdout + "\n" + r.stderr)
            self.assertIn("compare=2026-12-06(26d)", r.stdout)
            self.assertIn("pat_never=True", r.stdout)
            self.assertIn("nuts=4:True/7:True/9:True/17:True", r.stdout)
            self.assertIn("probe_gap=2", r.stdout)
            self.assertIn("single_autoban=2", r.stdout)
            self.assertIn("cb_open_ch=[26, 146, 150]", r.stdout)
            self.assertIn("hidden_excluded=1", r.stdout)
            last_line = r.stdout.strip().splitlines()[-1]
            self.assertTrue(last_line.startswith("WARN "), last_line)
            for expected in (
                "compare.ts CHECKED 2026-12-06 is 26d old",
                "probe coverage gap 2",
                "single-route auto_ban=1 (ch13,ch38)",
                "stale active change guard",
                "catalog drift 1 (gemini-3.8-flash)",
            ):
                self.assertIn(expected, last_line)


class TestO3BackupAndSyncGuard(unittest.TestCase):
    def test_backup_eu_sh_validates_ledger_json_and_alerts_on_corruption(self) -> None:
        with tempfile.TemporaryDirectory(prefix="eu-bak-test-") as td:
            root = Path(td)
            stack = root / "stack"
            out = root / "backups"
            bin_dir = root / "bin"
            (stack / "data" / "wallet").mkdir(parents=True)
            (stack / "monitor").mkdir(parents=True)
            bin_dir.mkdir(parents=True)

            (stack / ".env").write_text("GATEWAY_DATA=wallet\n", encoding="utf-8")
            (stack / "data" / "wallet" / "ledger.json").write_text('{"orders": []}\n', encoding="utf-8")
            (stack / "data" / "wallet" / "funnel.json").write_text('{"days": {}}\n', encoding="utf-8")

            mock_docker = bin_dir / "docker"
            mock_docker.write_text(
                "#!/usr/bin/env sh\necho '-- MySQL dump'\necho '-- Dump completed on 2027-01-01 04:17:00'\n",
                encoding="utf-8",
            )
            mock_docker.chmod(0o755)

            alert_log = root / "alerts.log"
            mock_gate = stack / "monitor" / "alert-gate.sh"
            mock_gate.write_text(
                f"#!/usr/bin/env bash\nbody=$(cat)\nprintf '%s|%s|%s|%s|%s\\n' \"$1\" \"$2\" \"$3\" \"${{ALERT_BYPASS_BUDGET:-0}}\" \"$body\" >> '{alert_log}'\n",
                encoding="utf-8",
            )
            mock_gate.chmod(0o755)

            env = dict(os.environ)
            env.update({
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "EU_STACK_DIR": str(stack),
                "EU_BACKUP_DIR": str(out),
                "ALERT_GATE": str(mock_gate),
            })

            r_ok = subprocess.run(["bash", str(DEMO_DIR / "backup-eu.sh")], env=env, capture_output=True, text=True)
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
            self.assertFalse(alert_log.exists())
            log_text = (out / "backup.log").read_text(encoding="utf-8")
            self.assertIn(" ok ", log_text)

            (stack / "data" / "wallet" / "ledger.json").write_text("{corrupt json", encoding="utf-8")
            r_bad = subprocess.run(["bash", str(DEMO_DIR / "backup-eu.sh")], env=env, capture_output=True, text=True)
            self.assertEqual(r_bad.returncode, 1)
            self.assertTrue(alert_log.is_file())
            alert_txt = alert_log.read_text(encoding="utf-8")
            self.assertIn("critical|eu-backup-failed|EU backup failed|1|", alert_txt)
            self.assertIn("ledger.json failed JSON validation", alert_txt)
            self.assertEqual(list(out.glob(".tmp-*")), [])

    def test_sync_channels_contains_idempotent_sole_route_guard_before_start(self) -> None:
        src = (DEMO_DIR / "sync-channels.sh").read_text(encoding="utf-8")
        guard_idx = src.find("HAVING COUNT(DISTINCT a.channel_id) = 1")
        start_idx = src.find("docker start cashu-demo-newapi")
        self.assertGreater(guard_idx, 0)
        self.assertGreater(start_idx, guard_idx)
        self.assertIn("'default', 'internal-status-probe'", src)
        self.assertIn("SET auto_ban = 0", src)


class TestN6bKeyHealthDigest(unittest.TestCase):
    def test_key_health_masked_output_and_metrics(self) -> None:
        now = 1798786000
        fixture = {
            "now_ts": now,
            "quota_per_unit": 500000,
            "unit_price_eur": 0.133333333333,
            "tokens": [
                {"id": 177, "status": 1, "created_time": now - 7 * 86400, "used_quota": 948570, "remain_quota": 35867699, "unlimited_quota": False},
                {"id": 149, "status": 1, "created_time": now - 30 * 86400, "used_quota": 3336554, "remain_quota": 413446, "unlimited_quota": False},
                {"id": 53, "status": 1, "created_time": now - 52 * 86400, "used_quota": 0, "remain_quota": 3375000, "unlimited_quota": False},
            ],
            "ok_calls_by_token": {"177": 191, "149": 94},
            "error_histogram_30d": {"403/openai_error": 12, "429/rate_limit_error": 3},
        }
        with tempfile.TemporaryDirectory(prefix="eu-kh-test-") as td:
            fix_path = Path(td) / "fixture.json"
            fix_path.write_text(json.dumps(fixture), encoding="utf-8")
            r = subprocess.run(
                [sys.executable, str(DEMO_DIR / "eu-key-health.py"), "--fixture-json", str(fix_path), "--json"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            out = json.loads(r.stdout)
            self.assertEqual(out["total_sold_keys"], 3)
            self.assertEqual(out["activated_keys"], 2)
            self.assertAlmostEqual(out["activation_rate_pct"], 66.7, places=1)
            self.assertEqual(len(out["zero_call_keys"]), 1)
            self.assertEqual(out["zero_call_keys"][0]["token"], "tok#53")
            self.assertEqual(out["zero_call_keys"][0]["quota_eur"], 0.9)
            self.assertEqual(len(out["low_runway_keys"]), 1)
            self.assertEqual(out["low_runway_keys"][0]["token"], "tok#149")
            self.assertLess(out["low_runway_keys"][0]["remaining_pct"], 20.0)
            self.assertEqual(out["error_histogram_30d"]["403/openai_error"], 12)
            self.assertNotIn("sk-", r.stdout)
            self.assertNotIn("CK", r.stdout)


if __name__ == "__main__":
    unittest.main()
