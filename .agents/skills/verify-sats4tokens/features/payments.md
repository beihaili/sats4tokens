# Feature Checklist: Payments & Settlement Security

- [ ] **Tron TRC-20 scanner (`src/chain.ts`)**: uses `order_by=block_timestamp,desc` + `TRON_MAX_PAGES = 20` + URL-encoded `meta.fingerprint`; never caches `txBlock` with `ok: false` before `info.receipt?.result` exists.
- [ ] **Cashu swap fee guard (`src/gateway.ts`)**: rejects empty `keepOutputs` and `sats(proofs) - fee < order.sats` before `beginSettle()` / `completeSwap()`.
- [ ] **USD-on-EUR exact rounding (`src/stable.ts`)**: `quoteStable()` avoids `+0.01` double-rounding on USD purchases backed by an EUR pool while preserving unique clash offsets.
- [ ] **Pool fail-closed & pagination (`src/gateway-server.ts`, `src/keyshop.ts`)**: `fits()` returns `false` (`503`) when `shop.pool()` fails; `pool()` scans up to 1,000 pages (100k tokens) and throws if truncated rather than undercounting `owed`.
- [ ] **Top-up `GET→PUT` race clawback (`src/keyshop.ts`)**: claws back overwritten spend only when `over > 0` and `used_quota` increased during the PUT window.
- [ ] **Return URL & headers (`src/ledger.ts`, `src/gateway-server.ts`, `web/checkout.js`)**: `return_url` requires `^https?://`; all responses emit `nosniff`, `no-referrer`, `DENY`, and `CSP`; `500`/`502`/`503` responses strip internal URLs/stack details.
- [ ] **NWC relay SSRF guard (`src/autotopup.ts`, `src/nwc.ts`)**: blocks loopback, RFC1918, CGNAT, link-local, IPv4-mapped IPv6, `.nip.io`/`.localdomain`/`.local`/`.internal`, and DNS-rebinding resolutions.
- [ ] **Currency gate (`src/shop-pricing.ts`)**: defaults to `['usd', 'eur']`; `cny` returns `400` unless explicitly listed in `ENABLED_CURRENCIES`.
