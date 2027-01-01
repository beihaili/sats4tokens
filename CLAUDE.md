# Sats4Tokens (repo: sats4tokens/sats4tokens)

Bitcoin checkout for AI APIs: customers pay with Lightning or Cashu ecash and get a capped new-api key
(key shop), or top up an existing new-api account. No account details, no KYC, exactly-once settlement.
Optional USDT/USDC on chain (watch-only, `src/chain.ts` + `src/stable.ts`; live on the EU relay since 2026-11-04: Tron, Base, BSC, Solana).
bitcoin++ Berlin 2026 (payments edition) hackathon project. MIT license (`LICENSE`, since 2026-10-07).

Naming: the GitHub repo was renamed from `cashu-epay` on 2026-10-02 (old URL redirects) and public copy (README, submission)
no longer mentions EPay. Internally the top-up path still speaks the EPay protocol (`/submit.php`,
`src/epay.ts`, `EPAY_KEY`/`EPAY_PID`); `/opt/cashu-epay-demo` and container names keep the old name on purpose
(deployment unchanged).

Server/ops details (live deployment, server paths, tunnel, EUR settings) are in the gitignored `CLAUDE.local.md`
(only on the maintainer's laptop); keep them out of this public file.

## Layout

- `src/epay.ts` — EPay MD5 signing/verification (same rule as go-epay, both directions)
- `src/ledger.ts` — orders + durable JSON ledger + pure decision logic (`checkSubmit`, `beginSettle`,
  `finishSettle`, `decideSettle` recovery table, notify backoff). No network.
- `src/gateway.ts` — the engine: one deterministic (seed-backed) cashu-ts wallet. Lightning = mint
  quote → mint when PAID; Cashu = swap the pasted token. Write-ahead of the counter range before every
  mint call; `recover()` uses NUT-09 restore after crashes. `CRASH_AT=after-writeahead|after-mint`
  kills the process for the crash demo. On startup `mintProblems()` checks the mint's NUT-06 info and
  refuses to start without bolt11 sat minting (NUT-04), state checks (NUT-07) and restore (NUT-09).
  Pasted tokens may carry a `cashu:` URI prefix. **Token retries are idempotent**: the swap stores
  `order.tokenHash` (`tokenFingerprint` = sha256 of the trimmed token), and `isTokenRetry` answers a re-POST of the same
  token for a SETTLING/PAID order with 200 + the order (a different token → 400 `order is paid`; `abortSettle` clears it). Paid invoices are detected by **NUT-17 push**
  (`wallet.on.mintQuoteUpdates`, one WebSocket; a PAID push makes the order due, then the normal HTTP check →
  write-ahead → mint runs). HTTP polling is only the safety net and is budgeted: ≤1 quote check per 8s across all
  orders, each order every 60s while subscribed (8s/30s if not, open checkout pages first; expired 120s), and all
  polling pauses with backoff 5s→60s on network errors or 429. Public mints ban IPs that poll hard: Minibits
  firewalled the VPS after 4 quotes × 2s for hours; Coinos answers 429 above ~20 quote calls/min.
- `src/server.ts` — node:http: `/submit.php` (from new-api; own lock, never waits on the mint), `GET /api/order/:id`
  also marks the order as watched (checkout open), `/pay/:id` checkout, `/api/order/:id[...]`,
  `GET /admin` (`x-admin-key: ADMIN_KEY` header; `?key=` query auth rejected; ADMIN_KEY falls back to EPAY_KEY, keep them different in deployments), `POST /admin/withdraw` (`x-admin-key` header; balance → token file in `DATA_DIR/withdrawals/`,
  written before the proofs leave the ledger; the token is also returned only if `WITHDRAW_TOKEN_OVER_HTTP=1`),
  notify loop (GET notify_url until it answers `success`). The watcher skips a beat while a tick is still running.
- **Key shop** (`src/keyshop.ts` + server): `GET /` buy page (web/index.html), `GET /api/shop` `{enabled, amounts, fiat, sats, soldOut}`
  (`sats` = today's `satsFor` per amount for the buttons "Buy a €1 key / ≈ 1,337 sat"; waits ≤1.5s for the price, else omitted),
  `POST /api/buy {money: 1|2|5|10}` → key order (`kind:'key'`, id `CK`+32 hex = 128-bit capability, no merchant).
  On PAID the notify loop runs `makeKeyOnce` instead of a merchant notify: `KeyShop.createKey` finds-or-creates new-api
  token `btc-<orderId>` (`remain_quota = money / price × quota_per_unit`, never expires) for the pool user, then
  `POST /api/token/:id/key` → `o.apiKey {key, baseUrl, tokenId}` (bearer; shown on `/pay/:id`, masked in admin).
  Errors retry with notify backoff (`keyError` shown on the page). `GET /api/order/:id/usage` → `KeyShop.usage`: token
  balance (`GET /api/token/:id`) + last 20 consume logs (`/api/log/self?type=2&token_name=`), only time/model/tokens/cost
  (no IP/channel/content); the checkout page shows it under the key, refreshed every 10s. Env `NEWAPI_URL NEWAPI_USER_ID NEWAPI_TOKEN
  [KEY_BASE_URL]`. Currency-agnostic: amounts are in `FIAT`, and new-api's `/api/status` `price` (its top-up
  `Price`, a unit's price in FIAT) converts money ↔ units for keys, usage (`{used, remaining, calls[].cost, fiat}`)
  and model prices, so a key costs what the same console top-up would. Pages format with `money(x, fiat)` from
  `web/models.js` (symbol map usd/eur/gbp, else "2 CHF"); orders are named `AI API key · €2` (`moneyLabel`). new-api auth = user's personal access token (`GET /api/user/token`) as
  `Authorization` + `New-Api-User`.
  `GET /api/models` → `KeyShop.models()` (5-min cache): new-api `/api/pricing` filtered to the pool user's group;
  prices are the base-tier coefficients of `billing_expr` (`p`/`c`/`cr` = units per 1M input/output/cached tokens, × price → FIAT; verified
  against a real charge), `quota_type 1` = per call. `web/models.js` renders it (grouped by vendor) in step 1 of `/`
  (`renderModels(el, {pick: {picked, onChange}})`: checkboxes share the homepage's picked set; `sync()` re-reads it) and at
  the bottom of the key page. `{calc: {amounts}}` (the older per-amount calculator) still works but no page uses it.
  `callsFor(m, credit)` = chat calls (2K in + 500 out) or images a credit buys. Phones (<480px) hide the cached column.
  **Model aliases**: `MODEL_ALIAS_SUFFIX` (regex, server `.env` only, so upstream-named suffixes stay out of the repo)
  → `aliasesOf()`: a name matching it whose base name is also listed is hidden from `/api/models` and `/network`
  (routes dropped, node model lists and live calls mapped to the base name). Still callable with a key. Variants
  priced differently (`-max`, `-max-all`) are real models, not aliases. The EU shop also uses it (since 2026-11-05)
  to hide the legacy `deepseek-v4-flash` as an alias of DeepSeek's official id `deepseek-flash`; both names route.
  **Key top-ups** (since 2026-10-07): `POST /api/buy {money, key}` (key in the body, ±`sk-`; `findKeyOrder` = only keys
  sold here, else 404 `unknown key`) → order `kind:'keytopup'` (`makeTopupOrder`: `CK…` id, name `Top-up · €2 for key sk-…a1b2`,
  `topup {of, tokenId, keyHint}`; `publicOrder` never returns `of` or the key, so the link can go to a third party). On PAID the
  notify loop runs `makeTopupOnce` → `KeyShop.topUp(o, save)`: checkpoint = new-api's `remain_quota + used_quota` (only grows
  when quota is added; calls/reservations/refunds move quota between the two). Write-ahead `topup.base = remain+used`,
  `topup.add = money/price×qpu` (saved before any change), then add `decideTopup(total, base, add)` = what is still missing,
  re-read and verify (`total ≥ base+add`, status ≠ 4), else throw → notify backoff. rc.22 facts (checked in a throwaway
  container): `PUT /api/token/` writes **every** editable field from the body (a partial body clears name/group/model_limits/
  expiry), so send the whole GET object back, with its own status (a PUT with status 1 on a status-4 token is refused); a
  used-up key (status 4) comes back only via `PUT /api/token/?status_only=true {id,status:1}` once remain > 0. One key's
  top-ups run in order (`topupBlocked`: another unfinished top-up of the same token already took its `base`). Token gone
  (`record not found`) → `topup.needsRefund`, listed red on admin.html for a manual refund. Key page: "Top up this key"
  buttons (`showTopup`), `topups` history; `examples/agent-buy-key.ts --topup sk-… <amount>`.
  **Auto top-up over Nostr Wallet Connect** (since 2026-10-08): `src/nwc.ts` = minimal NIP-47 client (`parseNwc`,
  `walletInfo` = kind 13194 methods/encryption, `payInvoice` = ONE kind 23194 `pay_invoice` → waits for the wallet-signed
  23195; NIP-44 v2 if the info event lists `nip44_v2`, else NIP-04; `expiration` tag; secp256k1/schnorr from @noble/curves
  (cashu-ts already depends on it, now declared), chacha20/HKDF/AES from node:crypto; checked against the NIP-44 spec vectors
  and nostr-tools both ways). Relay I/O through a `Connect` (default: Node 22's global WebSocket; tests plug in a fake
  relay + wallet). `src/autotopup.ts`: key order `auto {nwc (BEARER), wallet, relay, money, below, perDay, failures,
  nextTryAt, lastError, pausedAt}`; auto top-up orders carry `topup.auto {sentAt, outcome: paid|declined|unknown, error}`.
  `AutoTopups.tick()` every `AUTO_TOPUP_EVERY_S` (60): per key, an open auto order (SETTLING / PAID-not-applied /
  PENDING unexpired & not declined) blocks a new one; a PENDING one without `sentAt` is sent now (crash before send),
  one with `sentAt` and no outcome → `unknown` (crash mid-request: never resent). Else `remaining(tokenId)` < `below`,
  backoff and `autoSpent24h` (paid or maybe-paid auto orders) + money ≤ `perDay` → `newShopOrder` (same pool check as
  /api/buy; a sold-out reason is shown, not counted as a failure) → `gw.ensureQuote` → save `sentAt` → `payInvoice` →
  `paid` (`gw.checkSoon`: quote checked next pass) / `declined` (wallet error codes, relay refused) / `unknown` (TIMEOUT,
  unreadable answer). Failures back off 10 min × n, 3 in a row → paused until the customer saves again; a deleted
  token pauses it. Declined auto orders don't hold pool space (`pendingMoney`). `POST /api/autotopup {key, nwc?, money,
  below, perDay}` / `{key, off:true}` / `{key}` (status); saving checks `checkNwc` (only public `wss://` hostnames: no IP,
  localhost, single-label docker names) and the info event (400 without `pay_invoice`; no info → saved with a note).
  `publicAuto` = what the key page sees (no connection string; wallet pubkey prefix + relay host); admin JSON drops `auto.nwc`.
  Key page "Auto top-up" form (`setupAuto`/`renderAuto` in checkout.js). Verified 2026-10-08 locally: testnut + a throwaway
  fake new-api + a fake NWC wallet on the public relay nos.lol (pay, daily cap stop, refusal `QUOTA_EXCEEDED`, secret
  absent from admin/order/log), plus the form in the browser.
  **Bonus tiers** (since 2026-10-08): `KEY_BONUS="5:5,10:10"` (`parseBonusTiers`, amount:percent, 0 < % ≤ 50, only
  KEY_AMOUNTS) → `order.bonus` locked at creation (makeKeyOrder/makeTopupOrder opts, name "… + 5% bonus"); `creditOf(o)` =
  money × (1 + bonus/100) is what createKey/topUp put on the token, what `pendingMoney` and `fits` count. Same for ⚡ and 🥜
  (a Lightning-only bonus would punish Cashu payers) and for auto top-ups. `/api/shop` has `bonus`; buttons, key-page top-ups,
  the auto top-up select and the calculator (`bonusText` in models.js) show it. Orders made before have no `bonus` → none.
  **Price check + funnel** (since 2026-10-08, for the price-first homepage): `src/compare.ts` = hand-checked list/ppq.ai
  prices (`ROWS`, `CHECKED`; update both when prices change) joined with `KeyShop.models()` × `usdPerFiat` (mempool
  USD/FIAT, 1h cache) → `GET /api/compare` (`off` per row, `minOff` drives the "N%+ below list price" headline). Copy rule:
  "list price", never "official API". `src/funnel.ts`: homepage beacon `POST /api/hit {ref, first}` (no IP/cookie; bot UAs
  ignored; ≤50 refs/day) → `DATA_DIR/funnel.json` (flushed every minute + on SIGTERM/SIGINT, 120 days kept); `order.ref`
  (`cleanRef`, from `?ref=` kept in localStorage, sent with `/api/buy`; auto top-ups = `auto`); admin JSON `funnel` = last 14
  days of views/first visits/orders/paid/money per day and ref, table on admin.html.
  **Pool protection**: `KeyShop.pool()` (cached 30s, cleared after createKey/topUp) = pool user quota (`/api/user/self`) −
  Σ `remain_quota` of its limited tokens with status 1/4 (`/api/token/?p=&page_size=100`, paged) → `{quota, owed, available}`
  in FIAT. `poolLeft()` = available − `pendingMoney` (open/settling/paid-not-made key + top-up orders). An amount is sold
  only while `money + POOL_RESERVE (10) ≤ left`: `/api/shop` filters `amounts` (empty → `soldOut`, buy page says "Sold
  out right now"), `/api/buy` → 503. Fail open (new-api unreadable or >1.5s on `/api/shop` → unfiltered). `POOL_ALERT` (30) →
  hourly `⚠️ key pool low` log line (checked at start and every 10 min). Admin JSON has `pool {…, pending, reserve, alert}`.
  Homepage look (2026-10-09, `body.home`, styles scoped under `.home` so checkout/admin/network keep theirs): brand = `web/mark.svg`
  (key mark from `../gallery/logo/`) + wordmark with the orange 4; hero h1 "Claude Code on sats, N% below list price" + a
  price tag (`#tag`, Opus 5.5 output per 1M from `/api/compare`: list and ppq struck through, the strike line draws once on
  load, off under prefers-reduced-motion; ours big). The price tag is the page's one loud element: no shadowed card stack,
  sections split by space and hairlines, buy buttons dark with amount / sats / bonus, orange on hover. System font, tabular figures.
  Homepage (`web/index.html`): og/twitter meta (`og:image` = `/og-card.png`, 1200×630 from `../gallery/og-card.html`;
  absolute URLs on our domain, self-hosters change them), nav (🛰 /network, 📖 user guide, GitHub) and a "Who runs this"
  card (privacy, exactly-once, agents). **Guided buy flow** (2026-11-08, `web/home.js`): the hero ends with a
  4-step overview (`.flow`) and "Get a key ↓"; then #s1 pick models (8 curated cards `PICKS` + the full table in a
  `<details>`, both bound to one `state.picked` Set; models ticked in the table get a card too) → #s2 amount cards (select,
  don't buy; each shows sats, bonus and "≈ N chats" for the picked models, a per-model table under them; defaults to the
  smallest amount on sale; currency switch keeps the amount) → #s3 where you use it (`web/setup.js` `USES`: claude-code /
  codex / app / code; preview snippet with `sk-your-key`; auto-suggested from the picked models until the buyer clicks one;
  warns on Claude-Code-only routes) → #s4 summary + Pay (`buy()` from shop.js). A pinned `#bar` shows the order and a Pay
  button once the hero scrolls away, hidden while `#pay-btn` is on screen. Paying saves `{use, model}` to localStorage
  `s4t-plan`; the key page's **Set it up** tabs (`showSetup` in checkout.js, same `setupFor()`) open on that client with
  that model. Codex snippet appends a `[model_providers.sats4tokens]` table (`wire_api = "responses"`) to
  `~/.codex/config.toml` only if absent, then `codex -c model_provider=sats4tokens -m gpt-5.5`. `web/claude-code-bitcoin.html` (served at
  `/claude-code-bitcoin`) is the ad landing page; its 11s `web/demo.mp4` + `demo-poster.jpg` are recorded with
  `../gallery/record.mjs` against `mock-server.mjs` (fake order/key, no real credentials). Key page shows `#low` ("Running low" / "used up" → "Top it up ↓") when ≤10% of the key is left.
  Static files are sent `cache-control: no-cache`, but Cloudflare (stable URL) rewrites the browser TTL to 4h: after changing
  `web/*.js|css`, bump the `?v=` in the HTML/`import` URLs or browsers keep the old file. The **Claude Code** setup (`setupFor('claude-code')`): `export ANTHROPIC_BASE_URL=<root, no /v1>
  ANTHROPIC_AUTH_TOKEN=<key> ANTHROPIC_MODEL=<picked Claude, else claude-opus-4-8> ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-opus-4-6
  CLAUDE_CODE_MAX_OUTPUT_TOKENS=4096 … claude`. The output cap is required: new-api pre-reserves quota for
  max_tokens, and Claude Code's default asked for 1.26 units → 403 on a 1-unit key (then $1 = 1 unit; now €1 = 7.5
  units). One Claude Code turn ≈ 0.1 unit ≈ €0.013 (cache write).
- **Trial keys for bitcoin holders** (code 2026-11-08, not deployed; `src/btcproof.ts`, `web/claim.html|js` at `/claim`):
  off unless `PROOF_SNAPSHOT_HEIGHT` (+ `PROOF_MIN_SATS` 1e6, `PROOF_GRANT_USD` 1, `PROOF_MAX_CLAIMS` 50, `PROOF_PER_DAY` 20,
  `PROOF_ESPLORA` mempool.space). `POST /api/proof/challenge {address}` → one-line message with an HMAC nonce + expiry
  (stateless, 30 min); `POST /api/proof/claim` → `checkChallenge` → limits → `verifyMessage` (BIP-137 any header, the
  recovered key matched as P2PKH / P2SH-P2WPKH / P2WPKH; BIP-322 simple P2WPKH + P2TR key path, sighashes hand-built
  with @noble + @scure/base, checked against the BIP-322 vectors and bitcoinjs-message) → Esplora `/address/:a/utxo`
  (one lookup at a time) → `heldSince(snapshot)` ≥ min → `makeKey` under `submitSerial` (pool `fits`, limits re-checked,
  order PAID `via:'proof'` sats 0, `ref = proof-<ref>`, claim pushed, one save) → the notify loop makes the key as usual.
  `LedgerData.proof {secret, claims: [{tag, at}]}`: tag = HMAC(secret, address), never the address. Checkout shows
  "Free trial". Tests `test/btcproof.test.ts` (12). Local check: `proof-local` in `../.claude/launch.json` =
  `scripts/fake-proof.mjs` (fake new-api + explorer) + gateway on :8097; sign challenges with `scripts/proof-signer.ts
  sign 1 <message>` (deterministic throwaway keys, wallet 1 eligible, 2 got its coins after the snapshot). Verified
  2026-11-08 in the browser: wrong key → 400, right key → /pay/ shows the key, repeat → 409, late coins → 403, P2WSH → 400.
- **Upstream network** (`src/upstreams.ts`, `web/network.html|js`): `GET /network` page + `GET /api/network`.
  Sats4Tokens as one node, upstream providers (letters A, B, … = one per registrable domain, ordered by first channel
  id) and their channels (A1, A2, …) fanned out above it. `anonymize()` builds the snapshot from new-api channels +
  abilities of the pool user's group: routes per model = new-api's rule (enabled abilities of enabled channels,
  tiers by priority high→low, share = weight/sum or equal if all 0; retry = next tier). No names, hosts or keys in it
  (domains not even hashed: a dictionary would reverse them). Built **on the server** by `deploy/demo/export-upstreams.sh`
  (demo DB → stdin → `scripts/export-upstreams.ts` in the gateway container → `public/upstreams.json`, mounted
  read-only as `UPSTREAMS_FILE`, re-read on mtime change; `sync-channels.sh` runs it at the end). The file keeps
  numeric channel ids to map call logs; `/api/network` strips them. Live calls: `KeyShop.recentCalls(30)` (pool user
  `/api/log/self?type=2`: `channel` id + request_id), cached 5s for all visitors, served as {sha256(request_id)[:10],
  time, model, node}. The page polls every 5s and animates each new real call (you → hub → provider → node → back);
  between them a lighter, labelled "route preview" samples the routing table (12% simulated failover to the next tier).
  The "why" copy computes its numbers from the routes (busiest provider, models with a cross-provider fallback).
  The 4th stats tile shows real requests in the last 24 h, or (when 0 / not live) the cross-provider fallback count.
  Local preview: `../gallery/mock-server.mjs` serves `/api/network` from `/tmp/upstreams.json` with fake calls.
- **Live presence & homepage showcase** (2026-12-24, `src/presence.ts`, `web/arcade.js`): `GET/POST /api/presence` is a zero-DB, zero-PII, bounded (`1,500` entries) in-memory presence store with a `45s` TTL and strict same-origin `POST` checks (`isAllowedPresenceOrigin`); peers are exposed only under one-way hashed keys (`p_*`) and station indices (`-1` floor, `0..3` Anthropic/OpenAI/Google/DeepSeek). `web/arcade.js` renders the pixel-art Sats-to-Tokens vending showcase, golden `YOU` + real peer avatars, 20-second catch-and-dodge arcade simulator with an 8-bit savings receipt, and bidirectional vendor plaque / `/api/compare` sats-per-1M-token sync on `web/index.html`.
- `README.md` — public overview (no secrets, no tunnel URLs).
- `src/cli.ts` — operator CLI (`balance`, `withdraw`); goes through HTTP so it never races the server's ledger.
- `src/price.ts` — fiat→BTC spot price (CoinGecko → Coinbase → mempool.space fallback, 60s cache, reuses a
  ≤10 min old price if all fail; or fixed `BTC_PRICE`). Locked into the order; sats rounded up. Also `usdPerFiat`
  (frankfurter/ECB → Coinbase → mempool.space ratio, 10 min cache, ≤1 day stale reuse; `USD_PER_FIAT` fixes it), used by
  stablecoin quotes and `/api/compare` (compare.ts re-exports it).
- **USDT / USDC** (code 2026-11-03, live on the EU relay 2026-11-04; design: the operator's ops plan, section C). Watch-only: env has only
  receiving addresses (`STABLE_ADDR_TRON|EVM|SOL`, never keys; real ones only in the server `.env`), no address = rail off
  (not on the page). `src/chain.ts`: `railsFromEnv` → rails `tron-usdt`, `base-usdc` (+ `STABLE_EVM_CHAINS` JSON, per-chain
  `STABLE_<ID>_RPC|_CONFIRMATIONS`), `solana-usdc|usdt` (ATA of the wallet derived locally: PDA via sha256 + ed25519
  off-curve check, cross-checked against mainnet data 11-03); refuses to start on a bad Tron checksum / EIP-55 / a Solana
  token account. `Scanner` (fetch injectable): Tron = TronGrid `/v1/accounts/:a/transactions/trc20?only_to&contract_address`
  + `/wallet/gettransactioninfobyid` (block, `receipt.result` SUCCESS) + `/wallet/getblock {detail:false}` (head);
  EVM = `eth_getLogs` Transfer topic2 = us, durable cursor `LedgerData.stable.cursors` kept below the first unconfirmed
  block, ≤5 × `maxRange` (2000) per pass, `blockTimestamp` or `eth_getBlockByNumber`; Solana = `getSignaturesForAddress`
  (commitment confirmed, final = `confirmationStatus` finalized) + `getTransaction` jsonParsed with
  **`maxSupportedTransactionVersion: 1`** (v1 transactions exist on mainnet; 0 gets error -32015), amount = post − pre of
  our token account. `src/stable.ts`: `quoteStable` (money × rate rounded up to the cent, +0.01 while another *waiting*
  order on the rail has it; waiting = PENDING or EXPIRED < `STABLE_LATE_HOURS` 24), `matchTransfer` (exact → paid-twice or
  only-waiting-order ≥50% of what it lacks, never both → else `LedgerData.stable.unmatched`), `applyPayment` /
  `settleExpired` (part-paid stays PENDING while open; at expiry — also when gw.tick already set EXPIRED — PAID for what
  came: key orders `stable.ratio` scales `creditOf`, merchant orders `stable.hold` → `dueForNotify` false and no signed
  `returnUrl`, since replaying it would credit in full), `overpaid` noted. Dust < 0.01 ignored, transfers before
  quote − 2 min ignored. `StableWatcher` every 5 s, a rail only while it has waiting quotes (15 s; 2 min late-only),
  errors back off 15 s → 5 min per rail. Paid = `paid {via: rail, sats: 0, amount, token, tx}`, then the normal notify step.
  Routes `POST /api/order/:id/stable {rail}`, `GET …/stable.svg?rail=`; order JSON `rails`, `stable` (`publicStable`);
  admin JSON `stable {rails (no RPC URL: keys may be in it), unmatched}`, `methods` (`Funnel.methods`: picked/paid per via).
  Tests `test/stable.test.ts` + `test/fixtures/stable/` (recorded response shapes, synthetic addresses).
- `web/admin.html` — operator page, `/admin.html#key=ADMIN_KEY` (key stays in the hash, out of access logs):
  balance, orders, one-click withdraw with a Copy button for the token (when the gateway returns it); 💵 Stablecoins
  card (rails, last scan/error, **Needs a human**: held, overpaid, paid-twice, unmatched with explorer links) and the
  per-method table under the funnel.
- `web/` — mobile checkout page (Lightning invoice created lazily when the ⚡ tab is opened; opening tab
  from `CHECKOUT_TAB` or `#ln`/`#cashu`/`#stable`; pasting a whole token pays at once; token errors stay visible across polls).
  The 💵 USDT / USDC tab shows only with rails: network buttons → address QR, exact amount, copy, "only this coin on
  this network" warning, seen n/m confirmations, "received X, Y still missing".
  The 🥜 tab has **📷 Scan QR**: camera (needs https) → `BarcodeDetector` where supported, else vendored
  `web/vendor/jsQR.js` (jsQR 1.4.0, Apache-2.0, lazy-loaded); a decoded `cashuA/B…` (also inside `cashu:` or a link)
  pays at once. **Animated NUT-16 QRs** (`ur:bytes/n-m/…` fountain frames; cashu.me shows them for any token with
  >2 proofs, i.e. every €1 key) go to `web/vendor/bcur.js` (bc-ur 1.1.12 bundle, lazy-loaded, progress "Animated QR: x%").
  bc-ur's GPL-2.0 dep `@apocentre/alias-sampling` is replaced by our own sampler (`web/vendor/bcur-src/`, build +
  licenses in `web/vendor/README.md`): never ship GPL code here. Scan loop: camera ideal 1920×1080 + continuous focus,
  a decode every 40ms (frames change every 150ms); jsQR alternates full frame / centre 80% square (≤960px); a
  non-rear camera preview is mirrored; the status line shows decoder + resolution (`native|jsQR, W×H`) for debugging
  phones. Verified with a fake camera (canvas stream of real UR frames): both decoders ~2.3s from mid-animation.
  The camera stops on tab switch, PAID/EXPIRED and pagehide. All page copy is English only.
  Testing tip: on testnut, opening the ⚡ tab auto-pays the invoice, so a local keyshop run creates a real key on
  the demo new-api — delete it afterwards (`DELETE /api/token/:id`).
- `test/` — `node:test` units (94; `stable.test.ts` = rails/addresses, amounts/clash, the 3 scanners on fixtures, watcher: paid, confirmations, short, held, over, late, clash, wrong network, RPC errors; `skill.test.ts` = the agent skill against a fake shop/wallet; `funnel.test.ts` = cleanRef, funnel report/persistence/ref cap, compare rows; `autotopup.test.ts` = NWC parse/relay filter, NIP-44 spec vectors, payInvoice against a fake relay +
  wallet (nip44/nip04, wallet error codes, TIMEOUT, forged answers ignored), decideAuto/caps, engine crash points; `topup.test.ts` = top-up helpers + `KeyShop.topUp`/`pool` against a fake new-api with rc.22's PUT semantics: crash after write-ahead / after the PUT, calls in between, status 4, refund race, deleted key, paging; `upstreams.test.ts` = anonymize/no host leak/tiers; `keyshop.test.ts` = `aliasesOf`): go-epay signature vectors, submit idempotency, write-ahead settle,
  `decideSettle`, notify (`ledger`/`epay` tests), mint capability check (`gateway.test.ts`).
- `scripts/` — `crash-demo.ts` (kill -9 mid-payment → restart → credited once), `edge-checks.ts` (unhappy paths +
  withdraw), `harness.ts` (shared by those two), `fake-merchant.ts` (stands in for new-api),
  `customer-wallet.ts mint <sats>`, `smoke.ts` (raw NUT-09 idea). All local against testnut, ports 8095/3995.
- `examples/agent-buy-key.ts` — no-dependency agent script: buy → pay (Cashu token arg, else prints the bolt11) → poll
  until `apiKey`; `SHOP=` picks the shop; `--topup sk-… <amount>` tops up a key and prints `{added, remaining}`. Verified on
  testnut with a fake new-api (both paths); `--topup` end to end against a throwaway new-api rc.22 container. Typechecked (tsconfig include).
- `skill/sats4tokens/` — **agent skill preview** (Claude Code + OpenClaw, same `SKILL.md`; not deployed, no server change):
  `s4t.ts balance|prices|topup <amount>|classify <status> <body>`, engine in `lib.ts`. Tops up the key the agent runs on
  (same key, no restart). Balance via new-api's own `/v1/dashboard/billing/subscription|usage` with the key (needs
  `DisplayTokenStatEnabled`, default on; off = it shows the pool user's balance) × `/api/status` price. new-api answers
  a used-up key with 401 "Invalid token" (same as a wrong key), so 401 → try the top-up and let `/api/buy`'s 404
  `unknown key` decide; 403 `pre_consume_token_quota_failed` = not enough for this call; `insufficient_user_quota` = the
  pool is empty (don't pay). Caps in the script (`S4T_MAX_PER_TOPUP` 2, `S4T_MAX_PER_DAY` 5 incl. maybe-paid,
  `S4T_MIN_INTERVAL_MIN` 10); over a cap it makes the order and hands the `/pay/` link to a human. Local ledger
  `~/.sats4tokens/state.json` (600): order id saved before paying, an invoice goes to the wallet at most once (errors /
  timeouts only watched), a Cashu token is saved before sending and only re-sent to its order. Wallets: `manual`,
  `cashu-skill` (cashubtc/cashu-skill CLI), `nutshell`, via execFile (no shell). Design notes outside the repo.
- `Dockerfile`, `deploy/demo/` — demo stack on the relay server (see `deploy/demo/README.md`).
- `docs/` — documentation (`README.md` index, `user-guide.md` buyer guide, `self-hosting.md` deploy guide, `api.md` every
  endpoint, `how-it-works.md` lifecycle/ledger/recovery; English, public: no EPay, no server IP/tunnel/secrets; keep in
  sync when endpoints, env vars or polling limits change) + `slides.pdf` + `images/*.png` (hackathon gallery; `logo.png` / `logo-dark-mode.png` = README header,
  transparent, picked by GitHub's theme). Logo sources in `../gallery/logo/` (SVG; the wordmark is live text in the
  system font, so ship the PNGs). `web/favicon.svg` + `web/apple-touch-icon.png` come from there too. Built outside the repo in `../gallery/`
  (HTML sources + headless-Chrome `shoot.mjs`, `mock-server.mjs` serves `web/` with fake orders), so no real
  order id / key / invoice ever appears in them. Regenerate there and copy in; never screenshot a real `/pay/` page.

## Run

```sh
EPAY_KEY=demo-key PORT=8091 npm run gateway         # env: EPAY_PID MINT_URL DATA_DIR ORDER_TTL_MIN FIAT BTC_PRICE SEED ADMIN_KEY CHECKOUT_TAB=ln|cashu WITHDRAW_TOKEN_OVER_HTTP=1
EPAY_KEY=demo-key GATEWAY=http://127.0.0.1:8091 node scripts/fake-merchant.ts
EPAY_KEY=demo-key GATEWAY=http://127.0.0.1:8091 npm run cli balance   # or: withdraw (ADMIN_KEY=… if set)
npm test && npm run typecheck                         # units (offline)
npm run edge-checks                                   # 15 e2e checks against testnut (~40s)
npm run crash-demo -- cashu after-mint                # or lightning / after-writeahead; all 4 verified
```

(zsh doesn't word-split `$var`; pass the two crash-demo args literally.)

new-api side: Payment Settings → PayAddress = gateway URL, EpayId = `EPAY_PID`, EpayKey = `EPAY_KEY`,
PayMethods `[{"name":"Bitcoin","color":"#f7931a","type":"bitcoin"}]`, payment compliance confirmed.

## Rules

- `data/` (seed, ledger proofs, withdrawals) is bearer money: never commit, never print.
- Public repo: no server IP, tunnel URLs, keys, passwords or upstream provider names (suffixes go in `MODEL_ALIAS_SUFFIX`
  in the server `.env`), no "EPay" in public copy. Order ids (`CK…`), `/pay/` URLs and sold keys are bearer secrets.
- Screenshots/images only from `../gallery/` mocks, never from a real `/pay/` page.

Bitcoin mainnet checkout uses an optional dedicated Core wallet (src/bitcoin.ts).
The RPC watcher settles exact, on-time receipts under the gateway lock; then
the existing notify/key/top-up path runs. See docs/self-hosting.md for configuration.


Manual shop tiers now come from src/shop-pricing.ts (1/10/100/500, 0/5/10/10%).
GET /api/shop?currency=eur|usd serves selected denominations (extra currencies require ENABLED_CURRENCIES). newShopOrder
serializes pool checks and reservations; large tiers fail closed if pool is unknown.
Cross-currency orders keep account money/fiat and persist purchase metadata.
Existing NWC settings retain account units and KEY_BONUS.

Multi-merchant account top-ups: `src/merchants.ts`, `EPAY_MERCHANTS` (secret JSON), pinned callback
URLs, independent signing keys, per-order fiat; shared ledger prevents cross-site transfer reuse.
Types lightning/usdc restrict account checkout to Lightning + Base/Solana native USDC.
`STABLE_BASE_FINALIZED=1` fails closed unless the RPC supplies finalized block height.

Ops hardening & degraded Mint mode (2026-12-07):
- **Mint degraded startup (`src/gateway.ts`, `src/server.ts`)**: `Gateway.open(..., { allowDegraded })` (on by default in `server.ts` when alternative rails/shop exist unless `MINT_ALLOW_DEGRADED=0`) allows starting if the third-party mint is temporarily unreachable, keeping web UI, `/api/models`, `/admin`, and stablecoin/BTC rails online while retrying `loadMint()` + NUT-04/07/09 verification every 15s→5m (still never accepts a mint missing NUT-04/07/09).
- **Read-only health endpoint (`GET /healthz`)**: returns `{ status: 'ok', degraded, mintReady, mintError, stableRails, openOrders }` with zero secrets.
- **Checkout Lightning fallback (`web/checkout.html`, `web/checkout.js?v=20261207`)**: surfaces `/api/order/:id/invoice` failures cleanly with Retry + one-click switch to USDT/USDC instead of spinning forever; auto-defaults to `stable` tab when `mintReady === false`.
- **EU ops guard & observer (`deploy/demo/eu-change-guard.sh`, `deploy/demo/eu-ops-check.py`)**: pre-flight zero-inflight + Mint NUT-06 gate, rollback image tag, routing DB snapshot, deployment SHA-256 diff, and read-only checks for `/healthz`, Mint NUTs, keyshop PAT expiry, `compare.ts` freshness, backup wiring, and catalog drift.
