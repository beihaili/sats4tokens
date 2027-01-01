---
name: verify-sats4tokens
description: Run local end-to-end verification, security/clean-domain checks, and dual-viewport headless Chrome visual QA for Sats4Tokens before release or deploy.
---

# verify-sats4tokens

End-to-end verification harness for the Sats4Tokens gateway (`sats4tokens.com`), covering unit/regression suites, TypeScript checks, clean-domain media/docs checks, and isolated headless Chrome visual QA across desktop (`1440×900`) and mobile (`390×844`) in light and dark themes.

Never run against production databases, live customer keys, or external `git push` targets.

## 1. Launch (Isolated Local Instance)

Use `createGatewayServer()` with synthetic env values, a temporary `DATA_DIR`, and `intervals` set to `0` for deterministic offline checks — or run the server CLI on an ephemeral loopback port:

```bash
export PATH="${NVM_BIN:+$NVM_BIN:}/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
TMP_DIR="$(mktemp -d -t s4t-verify-XXXXXX)"
PORT=18090 EPAY_KEY="synthetic-local-key-0123456789abcdef" FIAT=eur \
  BTC_PRICE=100000 USD_PER_EUR=1.1 DATA_DIR="$TMP_DIR" \
  MINT_URL="http://127.0.0.1:1" MINT_ALLOW_DEGRADED=1 \
  STABLE_ADDR_EVM="0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" \
  node --disable-warning=ExperimentalWarning src/server.ts >"$TMP_DIR/gw.log" 2>&1 &
GW_PID=$!
echo "GW_PID=$GW_PID TMP_DIR=$TMP_DIR"
```

## 2. Doctor (Pre-Flight & Static Checks)

Verify types, all automated tests (including `test/prelaunch-redteam.test.ts`), and local health endpoint:

```bash
export PATH="${NVM_BIN:+$NVM_BIN:}/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
npm run typecheck
npm test
curl -fsS http://127.0.0.1:18090/healthz
```

Expected:
- `tsc --noEmit` exits `0`.
- `npm test` exits `0` with `fail 0` (`test/prelaunch-redteam.test.ts` checks Tron scanner hardening, Cashu fee checks, `return_url` validation, security headers, error sanitization, `TRUST_PROXY`, `ENABLED_CURRENCIES`, `KeyShop.pool()` pagination, NWC SSRF defenses, unified `?v=` tags, and zero legacy brand strings).
- `/healthz` returns HTTP `200` with `"status":"ok"`.

## 3. Drive (Headless Browser QA & Security Header Probes)

1. Verify security headers and clean redirects on live local HTTP responses:

```bash
curl -sS -D - -o /dev/null http://127.0.0.1:18090/buy | grep -iE '^(HTTP/|x-content-type-options|referrer-policy|x-frame-options|content-security-policy)'
curl -sS -D - -o /dev/null http://127.0.0.1:18090/guide/zh | grep -iE '^(HTTP/|location:|referrer-policy:)'
curl -sS -o /dev/null -w "cny_status=%{http_code}\n" "http://127.0.0.1:18090/api/shop?currency=cny"
```

Expected: `nosniff`, `no-referrer`, `DENY`, `default-src 'self'`, `/guide/zh` → `302 /guide`, `cny_status=400` (unless `ENABLED_CURRENCIES` opts into `cny`).

2. Drive all primary routes (`/`, `/buy`, `/guide`, `/claude-code-bitcoin`, `/network`, `/pay/<orderId>`) using an isolated headless Chrome instance (`--headless=new --remote-debugging-port=<port> --user-data-dir=<tmpdir>`):
   - Viewports: `1440×900` (desktop) and `390×844` (mobile)
   - Themes: `prefers-color-scheme: light` and `dark`
   - Assert: `consoleErrors.length === 0`, `httpErrors.length === 0`, `imgsBroken.length === 0`, and `document.documentElement.scrollWidth - window.innerWidth === 0`.

## 4. Evidence (Artifacts to Retain)

Save and inspect before signing off:
- Full `qa-report.json` summarizing all 24 `(route × viewport × theme)` checks.
- PNG screenshots for desktop + mobile × light + dark saved under a persistent artifact directory (outside `$TMP_DIR` so cleanup preserves them).
- Visually inspect key screenshots (`home-chat`, `buy`, `checkout`, `guide`, `landing-cc`, `network`) plus `web/og-card.png`, `web/demo-poster.jpg`, and `docs/images/*.png` for clipping, alignment, and zero legacy branding.

## 5. Cleanup (Keep Evidence, Stop Processes)

Always stop background processes and remove temporary `DATA_DIR` / Chrome profile directories while keeping screenshots and `qa-report.json`:

```bash
kill "$GW_PID" 2>/dev/null || true
wait "$GW_PID" 2>/dev/null || true
rm -rf "$TMP_DIR"
```

## Feature Checklists

- [features/payments.md](features/payments.md) — Tron/EVM/Solana stablecoin rails, Cashu fee guard, pool fail-closed, top-up race clawback, NWC SSRF protection.
- [features/web-conversion.md](features/web-conversion.md) — First-screen USDC/USDT copy, default checkout tab, `?v=` cache-bust consistency, dual-viewport dark/light QA.
- [features/clean-domain.md](features/clean-domain.md) — Zero legacy domains, zero `RelayUPS` residue, zero dead Chinese strings, clean binary media assets.
