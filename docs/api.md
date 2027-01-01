# HTTP API

Everything the gateway serves. JSON in and out unless noted; errors are `{"error": "<message>"}` with a
4xx/5xx status. Times are Unix milliseconds unless noted. API calls with a sold key don't go here: they go
to new-api's `/v1/*` (OpenAI / Anthropic compatible).

**Order ids are capabilities.** A key order id (`CK` + 32 hex = 128 random bits) is the only thing needed to
read the order and its key. Treat `/pay/<id>` and `/api/order/<id>` URLs as secrets.

## Key shop

### `GET /api/shop`

```json
{ "enabled": true, "amounts": ["1", "10", "100", "500"], "fiat": "eur", "sats": { "1": 1000, "10": 10000, "100": 100000, "500": 500000 }, "bonus": { "10": 5, "100": 10, "500": 10 }, "soldOut": false }
```

`GET /api/shop?currency=eur|usd` returns offers in the requested currency (extra ISO codes require opting in via `ENABLED_CURRENCIES`).
The UI starts with EUR. Omitting currency uses the configured account FIAT for existing callers.
`accountFiat` and `accountRate` describe the account conversion, and `sats` is an indicative quote.
The order locks the exchange rate when created. 1 has no bonus, 10 has 5%, and 100/500 have 10%.

Only affordable tiers are returned. If the quota pool cannot be checked, 100/500 are unavailable.
If currency conversion is unavailable the endpoint returns 503.
`autoBonus` describes the existing NWC settings, which retain their authorized denominations and legacy bonus configuration.

### `POST /api/buy`

Create a key order. The price in sats is locked now; no mint call is made yet.

```sh
curl -s -XPOST https://shop.example.com/api/buy -H 'content-type: application/json' -d '{"money": 1, "currency": "eur"}'
```
```json
{ "id": "CK3F9A…" }
```

`money` must be one of `amounts` (string or number). Then send the customer to `/pay/<id>`, or drive the
order through the endpoints below. 503 `sold out right now: …` if the key pool can't cover `money` (try a smaller
amount, or later).

**Top up a key.** Add `key` (a key sold by this shop, with or without `sk-`) to put the money on that key instead
of making a new one:

```sh
curl -s -XPOST https://shop.example.com/api/buy -H 'content-type: application/json' -d '{"money": 10, "currency": "eur", "key": "sk-…"}'
```

It returns a top-up order (`kind: "keytopup"`, also a `CK…` id) that is paid exactly like a key order. When it is
`PAID`, the money is added to the key's balance, once. The key goes in the body so it never ends up in a URL or
an access log, and the top-up order never shows it (only its last 4 characters), so a top-up link can be sent to
someone else to pay. 404 `unknown key` if the key wasn't sold here.

### `POST /api/autotopup`

Auto top-up of a key sold here, paid by the customer's own wallet over [Nostr Wallet Connect](https://nwc.dev)
(NIP-47). The key in the body is the authorization, as for top-ups.

```sh
curl -s -XPOST https://shop.example.com/api/autotopup -H 'content-type: application/json' \
  -d '{"key": "sk-…", "nwc": "nostr+walletconnect://…", "money": 2, "below": 0.5, "perDay": 10}'
```

| field | meaning |
|---|---|
| `nwc` | connection string from the wallet (needs the `pay_invoice` permission; give it a budget there). Only public `wss://` relays are used. Omit it to change the settings of a saved connection (this also resumes a paused one) |
| `money` | each top-up, one of the shop's `amounts` |
| `below` | top up when the key holds less than this (in `fiat`), 0 < below ≤ 100 |
| `perDay` | at most this much in any 24 hours, from `money` up to 500 |

Saving asks the wallet's relay for its info event: 400 if the wallet says it can't `pay_invoice`; if no info is
found it is saved anyway with a note. `{"key": "sk-…", "off": true}` turns it off and deletes the connection;
`{"key": "sk-…"}` returns the status. All three answer `{"auto": …}` (the `auto` field below, or `null`). The
connection string is never returned.

How it runs: every `AUTO_TOPUP_EVERY_S` (default 60) the gateway reads each such key's balance. Below `below` it
makes a normal key top-up order (pool check included), creates its invoice and sends the wallet one `pay_invoice`.
The invoice of an order goes to the wallet at most once. A new order waits until the previous one is finished,
expired, or clearly refused by the wallet. Orders the wallet may have paid count toward `perDay`. Three failures
in a row pause it until the settings are saved again.

### `GET /api/models`

Models a sold key can call, with prices for the pool user's group (cached 5 minutes):

```json
[
  { "model": "deepseek-flash", "vendor": "DeepSeek", "input": 0.14, "output": 0.28, "cacheRead": 0.028,
    "fastTier": false, "endpoints": ["openai"] },
  { "model": "some-image-model", "vendor": "…", "perCall": 0.04, "fastTier": false, "endpoints": ["openai"] }
]
```

`input` / `output` / `cacheRead` are `fiat` per 1M tokens; `perCall` is `fiat` per call (models billed per request);
`fastTier` means a faster service tier is available at a higher price; `endpoints` lists the API styles
(`openai`, `anthropic`). (Values above are illustrative.) Names matching `MODEL_ALIAS_SUFFIX` whose base model is listed too are left out
(they still work with a key); `/api/network` does the same.

### `GET /api/compare`

The homepage's price check: for a few models, our live price next to the model maker's list price and ppq.ai's, in USD
per 1M input / output tokens.

```json
{ "checked": "2026-10-08", "usdPerFiat": 1.12, "minOff": 59,
  "rows": [ { "model": "claude-opus-5-5", "name": "Claude Opus 5.5", "list": [4, 20], "ppq": [4.22, 21.1], "ours": [1.63, 8.14], "off": 59 } ],
  "sources": { "list": ["https://www.anthropic.com/pricing", "https://openai.com/api/pricing"], "ppq": "https://ppq.ai/pricing" } }
```

`list` and `ppq` are copied by hand from those pages on `checked` (in `src/compare.ts`). `ours` comes live from
`/api/models`, converted to USD with BTC's USD/`fiat` price ratio (mempool.space, cached 1 h; `USD_PER_FIAT` overrides).
`off` = % below list price; `minOff` = the smallest, which the headline uses. Models the pool can't call are left out.

### `POST /api/hit`

`{"ref": "hn", "first": true}` → 204. The homepage sends this once per load, for the funnel on the admin page: views
and first visits per UTC day and `ref` (from `?ref=` in the link, kept in the browser's localStorage so a later purchase
is counted for the same channel; `POST /api/buy` also takes `ref`). No IP, no cookie, nothing per person. Requests with
a bot-like user agent are ignored.

### `GET /api/presence` & `POST /api/presence`

Zero-DB, zero-PII, in-memory live presence for the `/buy` showcase (`45s` TTL, bounded to `1,500` active entries,
`cache-control: no-store`).

- `GET /api/presence` → `{ "ok": true, "onlineCount": 2, "visitors": [...], "ttlMs": 45000 }`.
- `POST /api/presence` (strict same-origin, max 512-byte JSON body): `{ "id": "s4t_...", "station": 0..3 | "claude"|"openai"|"gemini"|"deepseek", "leaving"?: true }`.
  Returns `{ ok: true, onlineCount, visitors, ttlMs }` where the caller is `key: "self"` (`self: true`) and up to 9
  active peers appear with one-way hashed opaque keys (`p_*`, never raw visitor IDs) and their current vendor station.
  `leaving: true` removes the session immediately on `pagehide`. Cross-origin requests get `403`.

### Trial keys for bitcoin holders (optional)

Off unless the operator sets `PROOF_SNAPSHOT_HEIGHT` (see [self-hosting](self-hosting.md#trial-keys-for-bitcoin-holders-optional)).
The `/claim` page uses these three:

- `GET /api/proof` → `{enabled: false}`, or `{enabled, snapshot, minSats, grantUsd, total, left, leftToday}`.
- `POST /api/proof/challenge {address}` → `{address, message, expiresAt}`. `address` comes back normalized (bech32 in
  lowercase). The message is one ASCII line, valid 30 minutes:
  `Sats4Tokens trial key for <address> nonce <16 hex> expires 2026-11-08T12:30Z`. The nonce is an HMAC: the
  gateway keeps no state per challenge. Supported: `1…`, `3…` (P2SH-P2WPKH), `bc1q…` (P2WPKH), `bc1p…` (P2TR);
  multisig / script addresses get 400.
- `POST /api/proof/claim {address, message, signature, ref?}` → `{id}` of a key order that is already `PAID`
  (`paid.via = "proof"`, `sats: 0`, `ref = "proof-<ref>"`); open `/pay/<id>` for the key. `signature` is base64, either
  BIP-137 ("Bitcoin Signed Message": Bitcoin Core, Electrum, Sparrow, hardware wallets; the recovered key may match the
  address as P2PKH, P2SH-P2WPKH or P2WPKH whatever the header says) or BIP-322 simple (P2WPKH, P2TR key path). Then the
  address's UTXOs are read from an Esplora API: only coins confirmed at or before `snapshot` and still unspent count,
  so moving coins to a new address after the snapshot doesn't make it eligible. Errors: 400 bad / expired message or
  signature, 403 not enough held at the snapshot, 409 address already claimed, 410 all keys gone, 429 today's keys
  gone, 502 explorer unreachable, 503 snapshot not reached yet or pool too low.

The ledger stores an HMAC of each claimed address (keyed with a random secret in the ledger), never the address or
the signature. The key's value is `PROOF_GRANT_USD` converted to the shop's `FIAT`.

### `GET /api/network`

Data for the `/network` page; 404 `network view not enabled` unless `UPSTREAMS_FILE` is set. Returns
`{ generatedAt, providers, routes, live, recent }`: `providers` are letters (`A`, `B`, …, one per upstream domain)
with their channel nodes (`A1`, `A2`, …), `routes` is the routing table per model (tiers by priority, share by
weight), `recent` the latest real calls of the key shop pool (hashed request id, time, model, node). No provider
names, hosts, keys or channel ids. The snapshot file is exported on the server from new-api's channels
(`scripts/export-upstreams.ts`) and re-read when it changes.

## Orders

### `GET /api/order/:id`

The order as the checkout page sees it. Polling it also tells the gateway someone is waiting, so this
order's invoice is checked first.

```json
{
  "id": "CK3F9A…",
  "kind": "key",
  "name": "AI API key · €1",
  "money": "1",
  "fiat": "eur",
  "sats": 1161,
  "btcPrice": 86134.5,
  "state": "PAID",
  "mint": "https://mint.example.com",
  "tab": "ln",
  "expiresAt": 1790930000000,
  "paid": { "at": 1790928612000, "via": "lightning", "sats": 1161, "fee": 0 },
  "apiKey": { "key": "sk-…", "baseUrl": "https://shop.example.com/v1", "tokenId": 42 },
  "returnUrl": ""
}
```

| field | meaning |
|---|---|
| `state` | `PENDING` (waiting for payment) · `SETTLING` (payment seen, ecash being minted) · `PAID` · `EXPIRED` |
| `invoice` | bolt11 invoice, present only while `PENDING`/`SETTLING` and after one was created |
| `mint` | the only mint whose Cashu tokens are accepted |
| `mintReady` | `true` when the Cashu mint passed startup/health checks; `false` in degraded mode (checkout defaults to stablecoins if configured) |
| `tab` | the checkout's default tab (`ln` / `cashu` / `stable`) |
| `lastError` | why the last payment attempt failed (e.g. a rejected token), if any |
| `paid` | `via` = `lightning` / `cashu` / a stablecoin rail (`tron-usdt`, `base-usdc`, `solana-usdc`, …); `sats` received after mint fees; `fee` = mint fee absorbed. Stablecoins: `sats` 0, `amount` = USD received, `token`, `tx` |
| `apiKey` | key orders, once `PAID` and the key is created. `baseUrl` is the endpoint to use |
| `keyError` | key orders: why creating the key failed so far; key top-ups: why adding the money failed so far (both retried with backoff) |
| `topups` | key orders: paid top-ups of this key, `[{at, money, fiat, applied, needsRefund, auto}]` (`auto`: made by auto top-up) |
| `auto` | key orders: auto top-up settings and state, or `null` when off: `{money, below, perDay, wallet, relay, paused, failures, lastError, spent24h, last: {at, money, state, outcome, applied}}`. `wallet` and `relay` are hints only (the wallet's pubkey prefix, the relay host); `outcome` = `paid` / `declined` / `unknown` (no readable answer: the order stays open until it expires, as it may have been paid) |
| `topup` | key top-ups: `{key: "sk-…a1b2", applied?: {at, remaining}, needsRefund}`. `applied.remaining` = the key's balance right after (in `fiat`). `needsRefund` is true if the key was deleted before the money could be added: the operator refunds by hand |
| `bonus` | key shop orders: extra quota in percent of `money` (the key gets `money × (1 + bonus/100)`), absent if none |
| `kind` | `key` for key orders, `keytopup` for key top-ups; absent for account top-up orders (`CE…` ids) |
| `returnUrl` | account top-up orders: where to send the customer back after payment (signed). Empty for a held order (below) |
| `rails` | stablecoin networks on offer, `[{id, token, net}]` (e.g. `{"id":"tron-usdt","token":"USDT","net":"Tron (TRC-20)"}`); empty when the shop takes none |
| `stable` | once a network was picked: `{quotes: [{rail, amount, address, token, net, need}], seen?: {rail, tx, amount, confirmations, need}, received?, lacks?, payments: [{rail, amount, tx, url}], ratio?, overpaid?, hold}`. `amount` (USD, = USDT/USDC) is exact; `need` = confirmations (1 = final on Solana); `seen` = a transfer still confirming; `lacks` = what a part-paid open order still needs; `ratio` = share of the credit a key order paid short gets; `hold` = an account top-up paid short, waiting for a human |

Fields that don't apply are omitted (here: `invoice`, `lastError`, `keyError`). An `EXPIRED` order whose invoice is paid within 24 hours still becomes `PAID`.

### `POST /api/order/:id/invoice`

Create the Lightning invoice (a NUT-04 mint quote) if the order doesn't have one yet, and return the order
(as above, with `invoice`). Idempotent: an order that already has an invoice, or is no longer pending, is returned as is. The checkout
calls this only when the ⚡ tab is opened, so orders paid with Cashu never create a quote. 400 `order expired`
if the order expired before an invoice was created; 503 if the mint is unreachable or in degraded mode.

### `GET /api/order/:id/qr.svg`

QR code (SVG) of `lightning:<INVOICE>`. 404 until an invoice exists.

### `POST /api/order/:id/stable`

Pick a stablecoin network: `{"rail": "tron-usdt"}`. Returns the order with `stable.quotes` holding our address on
that network and the exact amount: `money` × USD per `fiat` (locked by the order's first pick), rounded up to the
cent, plus 0.01 per other order already waiting on that network with the same amount. Idempotent per network; the
buyer can pick several. 400 `unknown network`, `order expired`, `order is paid`.

### `GET /api/order/:id/stable.svg?rail=…`

QR code (SVG) of the plain address for that network (the amount is shown next to it). 404 before it was picked.

### `POST /api/order/:id/token`

Pay with a Cashu token.

```json
{ "token": "cashuB…" }
```

The token is checked (valid, `sat` unit, from our mint, at least `sats`, unspent), then swapped for proofs
of our own. On success returns the order, now `PAID`. On failure 400 with a message, for example:

- `this token is from https://other.mint — ecash only works at the mint that issued it; …`
- `token is 1000 sat, order needs 1161 sat`
- `token already spent`
- `order expired — go back and create a new one`

A `cashu:` prefix is accepted. Overpayment is kept (a token can't be split here).

**Retries are safe.** Sending the same token again for the order it paid (or is paying) returns `200` and the
order, and nothing happens twice. A different token for a paid order gets 400 `order is paid`; 503 if the mint is not ready.

### `GET /api/order/:id/usage`

Key orders only, once the key exists: balance and the latest 20 calls, straight from new-api. No prompts,
IPs or channels.

```json
{
  "used": 0.0123,
  "remaining": 0.9877,
  "fiat": "eur",
  "totalCalls": 3,
  "calls": [
    { "time": 1790928700, "model": "deepseek-flash", "promptTokens": 812, "completionTokens": 240,
      "cost": 0.0041, "seconds": 2 }
  ]
}
```

`used` / `remaining` / `cost` are in `fiat`. `time` is in Unix seconds (new-api's log time). 404 `no key yet` before the key exists; 502 if new-api is unreachable.

## Pages

| path | page |
|---|---|
| `GET /` | key shop: guided buy flow (models → amount with estimates → app setup → pay) |
| `GET /pay/:id` | checkout: ⚡ invoice + QR, 🥜 paste / scan a token, then the key, snippets, usage and "Top up this key" (a key top-up shows only the amount added and the new balance) |
| `GET /claim` | trial key for bitcoin holders: address → message to sign → signature → key (only if `PROOF_SNAPSHOT_HEIGHT` is set) |
| `GET /network` | upstream network: anonymized providers (A, B, …) and channels, routing per model, latest real calls (only if `UPSTREAMS_FILE` is set) |
| `GET /admin.html#key=<ADMIN_KEY>` | operator page: balance, orders, withdraw |

## Health

### `GET /healthz`

Unauthenticated readiness & degraded-mode check for reverse proxies, container healthchecks, and ops monitors:

```json
{
  "status": "ok",
  "degraded": false,
  "mintReady": true,
  "mintError": null,
  "stableRails": 4,
  "openOrders": { "pending": 0, "settling": 0, "paidWithoutDelivery": 0, "needsRefund": 0 }
}
```

Always answers `200` while the HTTP gateway is serving. When the Cashu mint is down at startup or unreachable, `degraded` is `true`, `mintReady` is `false`, and `mintError` holds the last error while existing key pages, `/network`, and stablecoin rails remain available.

## Operator

Both require the `x-admin-key: <ADMIN_KEY>` request header (`?key=` query-param auth is rejected to keep keys out of URLs and access logs); a missing, query-passed, or wrong key gets `403 forbidden`.

### `GET /admin`

```json
{ "balance": 3476, "nextCounter": 120, "mint": "https://mint.example.com", "mintReady": true, "mintError": null, "tokenOverHttp": false, "fiat": "eur",
  "pool": { "quota": 133.2, "owed": 21.5, "available": 111.7, "pending": 2, "reserve": 10, "alert": 30 },
  "orders": [ … ] }
```

`orders` are the full ledger orders minus bearer material (no token, keys masked to their first 7 characters).
`pool` (key shop only, in `fiat`): `quota` = the pool user's quota in new-api, `owed` = what sold keys can still
spend, `available` = the difference, `pending` = open orders that may still become keys or top-ups; the shop sells
an amount only while `amount + reserve ≤ available − pending`, and logs a warning when `available < alert`.
Absent if new-api didn't answer within 5 seconds. Top-ups with `topup.needsRefund` are listed on the admin page for a manual refund.
`methods` = the last 14 days per payment method, `[{via, picked, paid, money}]` (`picked` = an invoice or a network
quote was made; Cashu leaves no trace before it pays). `stable` (when stablecoins are on): `{lateHours, rails: [{id,
net, token, address, confirmations, explorer, rpcHost, lastScan, lastError, failures}], unmatched: [{rail, tx, units,
decimals, at, from}]}` (no RPC URLs: they may hold a provider key). Orders carry their `stable` record; the page
lists held, overpaid and unmatched ones under **Needs a human**. `proof` (when trial keys are on) = what
`GET /api/proof` shows; trial key orders have `paid.via = "proof"` and a `proof-…` ref.

### `POST /admin/withdraw`

Move the whole balance into one Cashu token, written to `DATA_DIR/withdrawals/withdraw-*.txt` before the proofs
leave the ledger.

```json
{ "file": "/data/withdrawals/withdraw-….txt", "sats": 3476, "token": "cashuB…" }
```

`token` is included only with `WITHDRAW_TOKEN_OVER_HTTP=1`. 400 `balance is 0` when there's nothing to withdraw.

The CLI wraps both: `ADMIN_KEY=… GATEWAY=http://127.0.0.1:8090 npm run cli balance` (or `withdraw`).

## Top-ups

### `GET|POST /submit.php`

Entry point for new-api's online-payment top-ups. new-api redirects the customer here with a signed form
(`pid`, `type`, `out_trade_no`, `notify_url`, `return_url`, `name`, `money`, `sign`, `sign_type`). The gateway
verifies the signature, creates the order (idempotent per `out_trade_no`: the same request returns the same order,
the same request with a different amount is rejected) and answers `302 /pay/<id>`. Errors are plain-text `400`
(`invalid sign`, `unknown pid`, `bad money`, …).

After payment the gateway calls `notify_url` with signed parameters (`trade_status=TRADE_SUCCESS`) until it
answers `success`, backing off from 5 s to 10 min between attempts.

An order with `bitcoinEnabled` accepts `POST /api/order/:id/bitcoin` to allocate
its receiving address and return the updated public order. Retrying an open
order returns the same address. `GET /api/order/:id/bitcoin.svg` encodes the
address and exact BTC amount. Poll the existing order endpoint for
`bitcoin.received` (sats), `confirmations`, `need`, `review` and the normal
paid/key/top-up result. A browser-reported transaction never authorizes credit.


A cross-currency order stores `purchase.currency`, `purchase.amount` and
`purchase.accountRate`. Its existing `money` and `fiat` fields remain account
units, so quota issuance, pool reservations, stablecoin conversion and refunds
use the same locked principal. Historical orders retain their stored amounts
and bonuses. Existing callers may still submit 2 or 5 without a currency field.
