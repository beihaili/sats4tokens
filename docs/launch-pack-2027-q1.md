# Sats4Tokens Launch & Directory PR Execution Kit (Q1 2027)

Prepared: 2026-12-26. Target domain: `https://sats4tokens.com` (API base: `https://api.sats4tokens.com/v1`, or the single deployed apex confirmed before launch).
Tone rule: first-person engineering log. Limits before claims. Zero em dashes, zero superlatives, zero model-count headlines, zero hidden affiliations.

> **Air-gap notice.** This kit is strictly English-only and scoped to `sats4tokens.com` and its separately disclosed companion CLI `prompt-cache-audit`. Every public PR, README, gist, email, icon, domain, and social account must contain zero references to unrelated brands, domains, currencies, local filesystem paths, personal contacts, or credentials.

---

## 0. Hard Pre-Launch Gates (Apply Before Posting Anything)

Show HN audience expectations are skeptical toward hosted API gateways, and late-December holiday timing drops into a thin `/newest`. Write for readers inspecting the repo after the thread cools.

**Sequence (anti-spam & launch-sequencing gates):**
1. Ship `prompt-cache-audit` first (if launching both). Keep `sats4tokens.com` out of that thread except for the single operator-disclosure sentence.
2. Wait **at least 3 days** after `prompt-cache-audit` AND until an outsider runs `prompt-cache-audit` against `sats4tokens.com` and publishes the raw artifact (including any `INCONCLUSIVE` rows) before posting `sats4tokens.com` to Show HN. Same-week dual launches read as a promotional funnel.
3. Point Show HN readers to the free, no-account `/pricing` and `/calculator` pages (plus the offline `FIXTURE` `/playground`), **never** a bare HTTP `402` or paywall landing.
4. **No directory or awesome-list PR blasts in launch week.** Wait until after launch week settles, then submit at most one maintainer-facing registry PR at a time. For `r/TheLightningNetwork`, post a crash-recovery engineering note with the live mint named and put the URL in a comment only, or skip that subreddit.

**Launch-kill list (delete these strings before publishing):**
- `-100% billed delta`
- `trust badge`, `tamper-proof`, `guaranteed`, `audited`, `blazing`, `trustless`, `revolutionary`
- `prefix injection` (until a true two-principal cross-tenant oracle exists in code)
- `zero-KYC` framed as a virtue (replace with: "No identity document is required to buy a single call; here is what is logged.")
- `51 models` in H1, title, or social card (belongs in a footnote under the pricing formula)
- `non-custodial` (Cashu balances and Lightning deposits bridged via a mint are custodial)
- Referral links, donation addresses, or "please star" pleas on any README page linked from a directory PR

**Launch-day placeholders & fact verification gate (resolve before posting):**
- Every `<...>` token (`<gist-url>`, `<repo-url>`, `<cli-repo-url>`, `<policy-url>`, `<trace-url>`, `<outsider-audit-url>`, `<org>`, `<num>`, `<github-username>`) MUST be replaced with a live verified URL or real repo/PR value before publishing.
- External benchmark/survey numbers in Section 1 carry dates and citations from public 2026 write-ups and are NOT verified by this repo's local CI; re-verify primary source URLs at publish time or drop unlinked figures.
- All repo-owned HTTP routes and scripts cited below (`GET /pricing`, `GET /rates`, `GET /pricing.json`, `GET /pricing.csv`, `GET /llms.txt`, `GET /api/catalog`, `POST /api/buy`, `POST /api/order/:id/invoice`, `POST /api/order/:id/token`, `GET /api/order/:id`, `npm run crash-demo -- lightning after-mint`, `npm run crash-demo -- cashu after-mint`) exist in this codebase and are locally test-verified.

**Repository readiness gates:**
- [x] Single public fiat price JSON & CSV (`/pricing.json`, `/pricing.csv`) and zero-JS SSR HTML table (`/pricing`) covering input, output, cache-read, and provider-specific cache-write tiers where published in `web/catalog.json` (re-checked on launch day: Claude 5m 1.25x / 1h 2x and Fable 5.2 0.025x / Opus & Sonnet 5.5-5.6 0.05x / Haiku 5.5 0.1x reads; GPT-6.3 Astra 30m 1.25x / 12h 2.5x / read 0.05x; Gemini 4 writes free through 2027-01-11 then 1.25x / reads 0.05x), matching `/api/catalog` 1:1.
- [x] `https://sats4tokens.com/llms.txt` served as `200 text/plain` with CORS open and no redirect.
- [ ] Tag a real release (`v1.0.0` or `v0.1.0` for CLI) with checksums and a short changelog.
- [ ] Offline playground clearly separates `FIXTURE` (with file hash, cannot send) from `LIVE` (hits real API and shows invoice).
- [x] `npm run typecheck && npm test` passes, including `test/clean-domain-gate.test.ts` (0 leaks).
- [ ] `npm run crash-demo -- lightning after-mint` and `npm run crash-demo -- cashu after-mint` output saved to a public gist for Day 4.
- [ ] All `<placeholder>` fields below replaced with verified live URLs, commit SHAs, or legal/operator strings before posting. Never publish a 404 or placeholder.

---

## 1. What Skeptical Readers Already Believe (Dec 2026 Context; Re-Verify Links Before Citing)

Draft counters below address common skeptical arguments raised in 2026 ecosystem discussions (verify exact source URLs/numbers before citing externally):

| Skeptical theme | Reference context / date |
| --- | --- |
| Default shared-key gateway routing leaked cross-account prefix caches; BYOK restored isolation. | CacheProbe (Fahey, arXiv:2605.30613, SAGAI '26) |
| Shared upstream keys can leave prompt prefixes cache-adjacent across customers unless identity-split. | KeyPooling (Sun et al., arXiv:2608.17485, Aug 2026) |
| Public canary studies in Jul-Dec 2026 flagged resellers logging prompts, silent model swaps, and ZDR discrepancies. | Dragos (19 Nov 2026 & 17 Dec 2026 updates; verify primary post URL before citing) |
| Intermediary router audits flagged unpinned/malicious third-party proxies (428 commodity routers: 9 injecting code, 17 touching AWS canaries, 1 draining ETH). | arXiv:2604.08407 (Apr 2026, commodity sample) |
| Same model id on different third-party hosts can vary significantly in benchmark quality and quantization. | Moustafa benchmarks (Sep 2026; verify link before citing) |
| Response `model` can differ from request `model` on HTTP 200; tool-call reliability varies across hosts. | MarkTechPost (Jul 2026); `providers.dottxt.ai` (Dec 2026) |
| Silent provider switching resets prompt cache and increases uncached input billing. | Public HN discussions (verify thread IDs before citing) |
| "Verified ZDR" claims can still exclude automated scanning or reseller logging. | Public HN discussions (verify thread IDs before citing) |
| Cashu is a single mint operator who can lose or withhold backing bitcoin; blind signatures hide payers, not custody. | IACR 2026/2174; Cashu NUT-13 docs |
| Public Cashu pay-auditor telemetry shows non-zero melt failures and fees on small Lightning swaps. | `cashu.info` (checked 26 Dec 2026) |
| x402 paywall implementations require client-side spend caps and strict quote verification before signing. | Public 2026 x402 security disclosures |
| Ephemeral VM `/tmp` storage of wallet seeds causes permanent fund loss. | `r/TheLightningNetwork` postmortem (10 Dec 2026) |
| Supply-chain compromises in widely used proxy packages put hosted API keys in blast radius. | 2026 gateway security advisories (verify CVE IDs before citing) |

The post style that held up on HN on Dec 25, 2026 (Inference Cooperative): who holds the keys, what is logged, open books, and what you refuse to promise.

---

## 2. Top 6 HN Skeptic Attacks & Honest Engineering Counters

### 2.1 `sats4tokens.com` (Gateway & Key Shop)

| # | Skeptic attack | Honest engineering boundary & counter-proof | Repo / prod status |
| --- | --- | --- | --- |
| 1 | **"You are a stolen-key proxy. Prove the upstream invoice."** | Publish one dated row per model (`upstream_legal_name, tokens_in, tokens_out, usd_paid_upstream, usd_charged_customers, spread_bps`). Drop unnamed routes from the default catalog. Withdraw ZDR claims. Document explicitly: "Shared upstream keys mean your prefix can be cache-adjacent to other customers (KeyPooling); do not send secrets." Publish ongoing canary results against your own upstreams. | **Prod prerequisite** before Show HN. Current `/network` anonymizes providers as letters; either publish named rows on the catalog or disclose honestly that upstream identity is pooled/anonymized and ineligible for sensitive workloads. |
| 2 | **"Cashu lets you take the sats. Blind signatures are privacy, not custody."** | State directly above the Cashu control: "Lightning deposits bridged through the mint and Cashu balances are custodial. The mint operator can lose funds or refuse redemption. Blind signatures hide payer identity; they do not guarantee an exit." Recommend holding at most one day of spend. Publish mint URL, active keyset IDs, and continuous redeem-test results (amount, latency, pass/fail). Add the bearer-seed warning: "The seed is the money; writing it to `/tmp` on an ephemeral host loses it permanently." | **Copy + telemetry prerequisite.** Current repo implements NUT-03/04/07/09/13/17 write-ahead crash recovery (`decideSettle` in `src/ledger.ts`), which is custodial settlement with crash recovery. Say so plainly. |
| 3 | **"The site price is not the 402 price. I have scars from 5.5% fees and drifting paywalls."** | One price JSON serves the calculator, checkout quote, invoice, and catalog (`/api/catalog`, `/catalog.json`, `/api/models`). Show upstream list price, gateway price, spread in bps, cache-read price, and cache-write price per model. If cache savings are not passed through, print: "full input price; cache discount is not passed through." Lock exchange rate at order creation (`POST /api/buy`). Document exact order state machine (`PENDING -> SETTLING -> PAID -> credited`, plus `EXPIRED` 24h late-invoice watch and `abort` on double-spent token). For x402: pin client post-18 Aug 2026, enforce client-side spend cap, refuse to sign on quote mismatch, name facilitator/asset/chain/pause authority. | **Partially built.** Quote locking, BigInt exact sats rounding, and `PENDING -> SETTLING -> PAID` idempotency exist in `src/ledger.ts` and `web/calc-core.js`. Spread-bps column and live x402 endpoint mismatch guard must match live prod before claiming live x402 settlement (playground x402 view is explicitly labeled a walkthrough). |
| 4 | **"No-signup prepaid keys mean no refund, no abuse desk, and sanctions risk."** | Drop no-KYC slogans. Write: "No identity document is required to buy one key. Here is what is stored: order id hash, payment via/sats/fee, timestamp, and balance/token metadata on the backend relay." State retention window and freeze/refund conditions. Note that stablecoin rails (USDC/USDT) remain subject to issuer freeze. Enforce spend caps outside the model (prepaid hard quota per key + NWC wallet-side `perDay` cap). Direct users needing cards, invoices, or DPAs elsewhere in one sentence. | **Ready in code/docs.** Keys are hard-capped tokens; NWC auto top-up (`POST /api/autotopup`) enforces `below` and `perDay` caps with send-once rules. Add explicit retention/refund policy text on checkout. |
| 5 | **"51 models is how you get silent leaks and 23-point quality gaps under one name."** | Default route pins one named upstream per model with fallbacks off. Any multi-host `auto` routing must be opt-in and labeled `unpinned: cache domain and weights may change between calls`. Catalog table columns: provider name, region, declared quant (marked "claim"), last canary date, last id-fingerprint date, cache pass-through yes/no. Remove model counts from titles, H1, and social cards. | **Prod catalog policy.** Verify exact upstream pinning behavior on the live relay before claiming single-upstream pinning. |
| 6 | **"New domain, ticker name, fake offline demo, and logo grid read like a LARP."** | Publish an operator block (trading/legal name, jurisdiction, Lightning node or on-chain proof with history; otherwise state "prepaid per call/key; if the operator disappears, remaining balance is gone"). Label playground modes incompatibly: `FIXTURE` (offline deterministic simulation, hash visible, cannot transmit) vs `LIVE`. Replace client logo grids with one full reproducible `curl` trace plus compact SDK snippets. Ship a half-screen threat model linking the Apr 2026 router study: "We terminate TLS; we can read prompts; a compromised deploy can copy in-flight prompts and upstream keys." Keep original git commit history. | **Playground already offline deterministic** (`x-sats4tokens-sandbox: offline-deterministic`); label it `FIXTURE` prominently in UI and add operator + threat-model block before launch. |

### 2.2 Companion Auditor CLI (`prompt-cache-audit`, Separate Launch)

Keep these rules if posting the companion auditor CLI beforehand:
1. **Never say `-100% billed delta`.** Use `uncached_fraction = (prompt_tokens - cached_tokens) / prompt_tokens` and `swallow_gap = uncached_fraction(gateway) - uncached_fraction(pinned_direct_control)`, `n >= 30`, median and IQR. Single run emits `INCONCLUSIVE`. Require **both** usage metadata and TTFT vs random-prefix control; if they disagree, emit `INCONCLUSIVE` (CacheProbe pattern).
2. **Separate routing from cache bugs.** Persist request id, response `model`, provider slug, declared quant, region, and body SHA-256. Different slugs across probes emit `UNPINNED_ROUTE`.
3. **Bound the cross-tenant claim.** Call it `cache-billing gap`. Print explicitly: "This build does not recover foreign prompt bits. KeyPooling (arXiv:2608.17485) recovered 16 bits across eight consecutive positions on one production route. We do not."
4. **Three distinct model-integrity checks.** `id-mismatch` (`response.model != request.model` on HTTP 200), `quant-claim` (recorded, never scored), `behavior` (frozen canary vs same-day direct control; weights unproven). Print passing counts too (e.g., "18/20 tested routes matched id and canary" for the exact test run, without turning catalog size into a headline). Streaming cut requires committed raw SSE artifact showing close before `[DONE]`.
5. **Latency is informational by default.** Pair cached prefix with interleaved uncached control on same pin, subtract measured TCP RTT, require replication from two networks before feeding `min-grade`.
6. **No immortal green badge, no hidden affiliation.** Badge embeds UTC date, `n`, pin status, artifact SHA-256, and grays out after 7 days. Pin GitHub Action to commit SHA, enable npm provenance, list tarball contents, ship four red in-repo mocks (`stripped cached_tokens`, `swapped model`, `cut SSE`, `pin ignored`). State in the first screen: "The author also operates sats4tokens.com. It is absent from the default leaderboard. Any self-grade is labeled `self` and is not a pass."

---

## 3. Launch Drafts (First-Person Engineering Log; Resolve Placeholders Before Posting)

### 3.1 Show HN: `sats4tokens.com` (Wait >=3 Days After `prompt-cache-audit` + Outsider Artifact; Link `/pricing` or `/calculator`, Never Bare 402)

**Submit URL:** `https://sats4tokens.com/pricing` (free, no-account zero-JS rate table with `/calculator` linked; never point Show HN at a bare HTTP `402` endpoint).

**Title:**
```text
Show HN: Pay-per-key OpenAI-compatible API, Lightning/Cashu prepaid, write-ahead idempotency
```

**First comment (verify every `<url>` and print live mint URL + active keyset IDs before posting):**
```text
This is a hosted OpenAI/Anthropic/Gemini-compatible gateway and prepaid key shop. I terminate TLS, so I can read prompts. A compromised server can copy in-flight prompts and upstream keys. That is the same threat shape documented in arXiv:2604.08407 (428 routers tested in a commodity sample: 9 injecting code, 17 touching AWS canaries, 1 draining ETH). I am not asking anyone to ignore that.

How this compares to existing Lightning, ecash, and x402 gateways:
- Routstr already does per-request Cashu with the token as key and unused balance withdrawable; Lampo (lampo.run) already sells Lightning L402/pi402 bundles with a stated 20% margin and cache-rate passthrough.
- NanoGPT already sells Lightning-funded OpenAI-compatible keys at catalog scale; Metaplex x402 (api.metaplex.com/x402) is keyless USDC on Solana (settle-first, no refund).
- OpenCheap (opencheap.si) routes one key to the cheapest healthy provider with failover and claims prompts are never stored.
- Sats4Tokens is a pinned-upstream, mint-custodial, hard-capped prepaid key with streaming and real cache-read billing and cross-provider failover turned off.

What it actually does: one Node process in front of the upstream pool, one Cashu wallet (cashu-ts), and one fsync'ed atomic-rename JSON ledger. No Lightning node runs on my server; Lightning is a BOLT11 invoice requested from a configured Cashu mint (live mint URL and active keyset IDs: <live-mint-url>, <active-keyset-ids>). Flow is three HTTP calls: POST /api/buy locks a fiat-to-BTC quote and returns a 128-bit order id; POST /api/order/:id/invoice requests a BOLT11 invoice from the configured mint; POST /api/order/:id/token submits a pasted Cashu token for a swap; GET /api/order/:id returns a hard-capped API key once settled.

Idempotency under crashes: every blinded output is derived deterministically from (seed, counter) via NUT-13. Before calling the mint, the gateway writes the counter range and moves the order to SETTLING, fsyncs, and renames the ledger. On restart, NUT-09 restore checks those exact outputs using decideSettle() (finish / retry / wait / conflict / abort). You can reproduce kill -9 at both write-ahead and post-mint stages for Lightning and Cashu locally with:
  npm run crash-demo -- lightning after-mint
  npm run crash-demo -- cashu after-mint
Transcript (including replay rejection): <gist-url>

Pricing and routing limits: /pricing, /pricing.json, /pricing.csv, and /api/catalog read the same canonical web/catalog.json price table (re-checked on launch day; inspect free with no account at https://sats4tokens.com/pricing and https://sats4tokens.com/calculator). Input, output, cache-read, and cache-write follow each provider's own window rather than a single flat multiplier: Claude 5-minute write 1.25x and 1-hour write 2x with reads at 0.025x-0.05x on Fable 5.2 / Opus 5.5-5.6 / Sonnet 5.5-5.6 (0.1x on Haiku 5.5); GPT-6.3 Astra 30-minute write 1.25x, 12-hour write 2.5x, and 0.05x cache-read; Gemini 4 writes free through 2027-01-11 then 1.25x from 2027-01-12 with 0.05x reads. I do not claim zero data retention. If a route shares an upstream key, your prefix can share a provider cache domain with other customers (KeyPooling, arXiv:2608.17485), so do not send secrets.

Custody and payment limits:
- Lightning deposits bridged through the mint and Cashu balances are custodial. The mint operator (or I) can lose funds or refuse redemption. Blind signatures hide payer identity from the mint; they do not guarantee an exit. Keep at most a day of spend.
- A bearer token or seed written to /tmp on an ephemeral host is lost. The mint cannot recover it.
- Optional stablecoin checkout (USDC/USDT watch-only) remains subject to issuer freezes.
- Auto top-up uses Nostr Wallet Connect (NIP-47). The wallet holds the signing secret and enforces per-day spend limits; the gateway enforces perDay and sends each invoice at most once.
- No identity document is required to buy one key. Order ids, payment method/sats/fee, timestamps, and relay usage metadata are stored for the retention window documented at <policy-url>. If you need a card, a DPA, or audited ZDR, use a direct provider instead.

The web playground runs offline by default in deterministic FIXTURE mode (it does not send network requests). One live curl trace (quote, pay, /v1/chat/completions, replay) is at <trace-url>.

Disclosure: I also maintain prompt-cache-audit. An audit artifact from an independent run I do not control is at <outsider-audit-url>, including INCONCLUSIVE rows. I am not putting a green badge on my own gateway.

Known holes: Lightning liquidity fails some invoices; Cashu fails if the mint fails; upstream providers can still quantize or log traffic. Source (MIT): <repo-url>
```

### 3.2 Show HN: Companion `prompt-cache-audit` CLI (Post First, Separate Day)

**Title:**
```text
Show HN: prompt-cache-audit - CLI grading LLM gateway cache bills, model-id swaps, and cut streams
```

**First comment:**
```text
I built a small MIT CLI (prompt-cache-audit) that sends a fixed prompt to an endpoint you choose and checks four observable signals.

1. Cache billing gap: uncached_fraction = (prompt_tokens - cached_tokens) / prompt_tokens, compared against a pinned direct-provider control on the byte-identical body (n=30, median and IQR). If reported cached_tokens disagrees with TTFT versus a random-prefix negative control, the grade is INCONCLUSIVE. CacheProbe (arXiv:2605.30613) is why usage JSON alone is not trusted.
2. Pin check: if two probes return different provider slugs, the outcome is UNPINNED_ROUTE (routing behavior, not silently called a cache bug).
3. Model id: fails if response.model != request.model on HTTP 200. Does not prove weights or quantization. Declared quant is recorded, never scored. Dragos's Dec 2026 follow-up found 98% of gradeable routes matched the advertised model, so a wall of red badges would mean my detector is broken.
4. Cut streams: saves raw SSE and flags sockets closing before [DONE] while usage reports a full completion.

What it cannot do: it does not recover another tenant's prompt bits (KeyPooling, arXiv:2608.17485, recovered 16 bits across eight consecutive positions using two principals on a shared key; that mode is not in this build). Latency is printed and excluded from grading by default until replicated across two networks.

CI and supply chain: GitHub Action pinned to a commit SHA, npm provenance enabled, tarball file list in README. In-repo mocks cover honest usage, stripped cached_tokens, swapped model, and cut SSE; npm test fails loudly on the last three. The SVG embeds UTC date, n, pin status, and artifact SHA-256, and turns gray after 7 days.

Disclosure: I also operate sats4tokens.com. It is excluded from the default leaderboard. Any self-run is labeled `self` and is not a pass.

Known limits: single vantage point, no cross-tenant oracle, no weight verification, no proof of log retention. Source (MIT): <cli-repo-url>
```

### 3.3 Stacker News Post (Post in `bitcoin` or `dev`, After Day 4 Mainnet Transcript)

**Title:**
```text
Write-ahead crash recovery for Lightning and Cashu API key sales (kill -9 transcript)
```

**Body:**
```text
We built an MIT Node gateway (sats4tokens.com) that sells hard-capped AI API keys for Lightning (via a Cashu mint bridge) or Cashu ecash tokens, with no account table and no local Lightning node.

The part worth reviewing is not the storefront. It is the crash window where the mint signs your blinded outputs and your process dies before writing them to disk.

How we handle it in src/ledger.ts and src/gateway.ts:
1. Outputs are deterministic from (seed, counter) using NUT-13.
2. Before calling mint or swap, we reserve the counter range inside the order, transition to SETTLING, advance nextCounter, fsync, and atomically rename DATA_DIR/ledger.json.
3. On restart, we run NUT-09 restore on that exact counter range and resolve via decideSettle():
   - restore returns outputs -> finish (mint signed, we only lost the reply)
   - Lightning quote PAID, nothing restored -> retry same counter
   - Lightning quote ISSUED/UNPAID, nothing restored -> conflict (halt for human review)
   - Cashu proofs UNSPENT -> retry swap with same counter
   - Cashu proofs PENDING -> wait
   - Cashu proofs SPENT, nothing restored -> abort back to PENDING

You can test all four crash points locally without trusting us:
  npm run crash-demo -- lightning after-writeahead
  npm run crash-demo -- lightning after-mint
  npm run crash-demo -- cashu after-writeahead
  npm run crash-demo -- cashu after-mint

Custodial reality check:
- Cashu and mint-bridged Lightning are custodial. Blind signatures hide the payer; they do not guarantee redemption if the mint disappears or refuses. Hold a day of spend, not savings.
- The seed/key is the money. Losing it loses the balance.
- Auto top-up supports NWC (NIP-47): keep the connection budget in your wallet (Hub/Alby Go), not in an agent prompt.

Mainnet transcript (quote, pay, /v1/chat/completions, replay rejection): <gist-url>
Repo (MIT): <repo-url>
Live shop: https://sats4tokens.com
Questions welcome especially on edge cases in NUT-09 restore or mint keyset rotation.
```

### 3.4 Reddit `r/LocalLLaMA` Draft

**Title:**
```text
Built an MIT gateway for prepaid, hard-capped OpenAI/Anthropic/Gemini keys (plus lessons on cache-hit transparency)
```

**Body:**
```text
Posting the engineering architecture and the things I think hosted gateways usually hide.

Problem I wanted to solve: prepaid hard-capped API keys usable from Claude Code, Codex CLI, OpenClaw, Cline, or plain curl, without binding a credit card to an automated agent loop where a runaway retry loop drains a balance.

Repo (MIT, self-hostable): <repo-url>
Live demo / calculator / offline fixture playground: https://sats4tokens.com

Technical notes from building it:
- Single pricing source: `/pricing`, `/pricing.json`, `/pricing.csv`, `/api/catalog`, and `/calculator` share the canonical `web/catalog.json` token-rate schema (input, output, cache-read, and provider-specific cache-write tiers where published: Claude 5m 1.25x / 1h 2x and 0.025x-0.05x reads on Fable 5.2 / Opus & Sonnet 5.5-5.6; GPT-6.3 Astra 30m 1.25x / 12h 2.5x / 0.05x read; Gemini 4 writes free through 2027-01-11 then 1.25x / 0.05x reads; `/calculator` opportunistically overlays live `/api/models` rates if enabled, preserving canonical cache-read rates when omitted).
- Protocol parity: OpenAI (/v1/chat/completions + SSE), Anthropic (/v1/messages with cache_control ephemeral breakpoints), and Gemini native (/v1beta/models/{model}:generateContent).
- Offline playground: sends zero network requests in FIXTURE mode; generates escaped curl/Python/TypeScript/Go snippets verified against bodyObj equality so copied snippets cannot silently drop fields.
- Hard caveats (read before using any proxy, including mine):
  1. Any remote gateway terminates TLS and can read prompts. Self-host or go direct for private code.
  2. Shared upstream keys mean prefix caches can sit adjacent to other tenants (KeyPooling, arXiv:2608.17485). Do not send secrets.
  3. Payment rails here are Lightning/Cashu (custodial via mint) or optional watch-only stablecoins. No cards, no ZDR claim, no enterprise DPA.

Interested in feedback on the self-hosted ledger design or any client quirks (especially Cursor prefix routing where claude-* / gemini-* skip custom base URLs, and OpenCode/Cline cache accounting).
```

### 3.5 Reddit `r/Bitcoin` / `r/TheLightningNetwork` Draft

*(Subreddit rule: for `r/TheLightningNetwork`, post a crash-recovery engineering note with the live mint URL and active keyset IDs named explicitly and place any site URL in a comment only, or skip the subreddit.)*

**Title:**
```text
Handling the 100-sat failed-route and kill -9 crash cases in a prepaid Lightning/Cashu API gateway
```

**Body:**
```text
Following the recent postmortem on agents losing seeds in /tmp and questions around failed-route handling, here is how our MIT gateway structures prepaid Lightning/Cashu key orders and where custody actually sits (live mint URL and active keyset IDs: <live-mint-url>, <active-keyset-ids>; repo and site link in comments).

State machine (src/ledger.ts):
PENDING -> SETTLING -> PAID -> key credited
(Unpaid orders expire after 30 min; existing BOLT11 invoices stay watched for 24 h so late HTLCs are still credited. Failed HTLCs never move past PENDING and are never booked as revenue.)

Why we do not run our own Lightning node on the web host:
- The gateway talks to a Cashu mint (NUT-04 BOLT11 quotes, NUT-17 WebSocket push, NUT-03 swaps).
- Tradeoff stated bluntly: this is **custodial**. The mint can go down or refuse melts, and blind signatures only blind the payer; they do not stop a rug. Keep at most one day of API spend.
- Why we still put a write-ahead log in front: NUT-13 deterministic outputs + fsync'ed ledger save before every mint call means a kill -9 between mint signing and local save recovers cleanly via NUT-09 restore instead of stranding sats or double-crediting.

For automated agents:
- Use Nostr Wallet Connect (NIP-47) with a daily budget enforced inside your wallet (not in the LLM context).
- Never let an agent write a seed or NWC string into /tmp or chat history.

Local reproduction (no real sats needed):
  npm run crash-demo -- lightning after-mint
  npm run crash-demo -- cashu after-mint

Happy to compare notes on NUT-09 edge cases, keyset rotation, or late-invoice settlement windows.
```

### 3.6 Nostr Note (Kind 1, Dedicated Product `npub`)

Keep it plain text, machine-readable, zero hashtags spam, zero cross-posted X screenshots.

```text
sats4tokens mainnet log (exact-once credit check):

- POST /api/buy (1 USD locked -> BOLT11 or Cashu token)
- kill -9 after write-ahead save, before ack
- restart -> NUT-09 restore -> same payment hash / proofs -> one key, one credit
- replay attempt -> rejected / same key, balance unchanged

Custody note: Cashu balances and mint-bridged Lightning are custodial. Hold one day of spend. The seed/key is the money.

Transcript: <gist-url>
Repo (MIT): <repo-url>
Site: https://sats4tokens.com

Open question for CDK / nutstash / Minibits builders: any gotchas you hit when keysets rotate mid-SETTLING before NUT-09 restore runs?
```

*(If NUT-18 payment requests are enabled live, append a single sample payment request only after testing melt+change end to end.)*

---

## 4. 15-Entry Directory, Registry & PR Execution Kit

### 4.1 Universal Pre-PR Setup (Do Once Before Any External PR)
- Serve `https://sats4tokens.com/llms.txt` (`200 text/plain`, CORS open, no redirect) and include `<link rel="alternate" type="text/markdown" href="/llms.txt">` on HTML pages.
- Publish one dated USD & satoshi per-1M price table and machine-readable datasets (`/pricing`, `/pricing.json`, `/pricing.csv`) covering input, output, cache-read, and provider-specific cache-write tiers where published (Claude 5m 1.25x / 1h 2x; GPT-6.3 Astra 30m 1.25x / 12h 2.5x; Gemini 4 free through 2027-01-11 then 1.25x).
- One clean public GitHub repo, one npm name (if shipping CLI/MCP), one support email (`ops@sats4tokens.com`), one 512x512 icon on a white plate, plus a `currentColor` SVG logo.
- Verify DNS access on `sats4tokens.com` apex for future MCP `TXT` record (`v=MCPv1; k=ed25519; p=...`; sign using OpenSSL 3, not macOS LibreSSL).
- Run the air-gap diff grep (Section 6) before opening every PR.

### 4.2 Master 15-Entry Execution Matrix

| # | Target | Status | Type | Done when |
| --- | --- | --- | --- | --- |
| 1 | `anomalyco/models.dev` | **OPEN (Priority 1)** | Gateway PR | `bun validate` and `bun run v1:check` pass; PR lists any v1 fields moved. |
| 2 | `BerriAI/litellm` | **OPEN (Priority 2)** | Two PRs (or plugin) | CLA signed; `model="sats4tokens/<id>"` tested; `make lint` and `make test-unit` pass. |
| 3 | `openclaw/openclaw` / `openclaw/catalog` | **OPEN (Priority 3)** | Plugin manifest PR | Entry appears in `catalog.openclaw.ai`; USD/1M matches fiat card; `modelsDev` id matches #1. |
| 4 | `cline/cline` | **DEFER until #1 merges** | Allowlist PR | Provider selectable without generic OpenAI Compatible form. |
| 5 | Cursor / Grok Build | **DOCS-ONLY** | No directory | `/guide` explains custom OpenAI base URL ending in `/v1` and `claude-`/`gemini-` prefix trap. |
| 6 | `llms.txt` (Spec v2.1) | **SELF-HOST** | Apex file | `curl -sI https://sats4tokens.com/llms.txt` returns `200`, markdown, single `# H1`. |
| 7 | Official MCP Registry | **CONDITIONAL** | Registry publish | Only if a real MCP server ships (stdio or `streamable-http`). `mcp-publisher validate` + apex TXT clean. |
| 8 | Glama (`glama.ai/mcp/servers`) | **CONDITIONAL** | Self-serve claim | Same MCP server as #7. `glama.json` committed for org repos; score badge returns 200. |
| 9 | `punkpeye/awesome-mcp-servers` | **CONDITIONAL** | README PR | Local installable MCP only; Glama backlink live in README & PR body; branch `add-new-server`. |
| 10 | `punkpeye/awesome-remote-mcp-servers` | **CONDITIONAL** | README PR | Hosted MCP only; author starred repo; Glama badge resolves; auth marker `🔑`/`🔐`; <=120 chars. |
| 11 | `igorbarinov/awesome-bitcoin` | **OPEN (post-polish)** | README PR | Repo tested, documented, MIT detected, neutral 1-line description ending in a period. |
| 12 | `cashubtc/awesome-cashu` | **OPEN (Post-launch week)** | README PR | Single-line factual entry under AI agents with mainnet transcript ready (never during launch week). |
| 13 | Claude Connector Directory | **DEFER (slow review)** | Portal submit | Only if MCP uses OAuth 2.0, `readOnlyHint`/`destructiveHint` annotations, and public privacy policy. |
| 14 | PulseMCP (`pulsemcp.com/submit`) | **PAUSED** | One-shot email | Direct submissions paused since 3 Sep 2026. Email `hello@pulsemcp.com` once, 7 days after #7 is live. |
| 15 | Smithery (`smithery.ai`) | **SKIP** | Discontinued | Proxy, API, accounts, CLI, and SDKs stopped 31 Oct 2026. Do not spend a cycle. |

*(Also skip/defer: `modelcontextprotocol/servers` does not accept outsider PRs; `awesome-selfhosted` excludes pure CLIs, SaaS, and repos <4 months old; `Shubhamsaboo/awesome-llm-apps` requires a full Apache-2.0 runnable app folder with offline tests, not a link; `AlexMili/Awesome-MCP` requires repo >=30 days old and >=10 stars and rejects "API wrapper only" MCPs; `useWeb3/awesome-web3` had no `CONTRIBUTING.md` on 26 Dec 2026.)*

---

### 4.3 Copy-Paste Templates

#### Template 1: `anomalyco/models.dev` (branch `dev`)

`providers/sats4tokens/provider.toml`:
```toml
name = "Sats4Tokens"
npm = "@ai-sdk/openai-compatible"
env = ["SATS4TOKENS_API_KEY"]
doc = "https://sats4tokens.com/guide"
api = "https://api.sats4tokens.com/v1"
```

`providers/sats4tokens/logo.svg`: monochrome SVG using `currentColor` only (no fixed width/height or hardcoded color fills).

`providers/sats4tokens/models/<model-id>.toml` (filename IS the id; never add an `id` key; cite docs URL & access date; verify live fiat prices before committing; copy reasoning controls from the upstream lab entry):
```toml
# Source: https://sats4tokens.com/api/catalog (verified YYYY-MM-DD)
schema = 2
base_model = "deepseek/deepseek-v4-flash"

[capabilities]
reasoning = { supported = true, effort = ["low", "high", "max"] }
cache = { implicit = { min_tokens = 1024 } }

[cost.text.input]
price = 0.14          # USD per 1M tokens (replace with verified live price)
cache = { read = 0.028 }

[cost.text.output]
price = 0.28
```

PR title & body:
```markdown
Title: feat(providers): add sats4tokens OpenAI-compatible gateway

## Why
Sats4Tokens serves OpenAI-compatible inference paid per prepaid key (Lightning/Cashu). Users on OpenCode, Cline, and OpenClaw need accurate USD-per-1M pricing and cache metadata instead of zero-priced fallback entries.

## What changed
- Added `providers/sats4tokens/provider.toml` and `currentColor` `logo.svg`.
- Added `schema = 2` override files only for verified live models (no duplicated lab metadata; cache semantics set per host; USD per 1M fiat card).

## Scope
Only `providers/sats4tokens/**`.

## Verification
- `bun validate`
- `bun run v1:check`
- Verified live prices against `https://sats4tokens.com/api/catalog` on YYYY-MM-DD.
```

#### Template 2: `BerriAI/litellm` (Two Separate PRs, or v1.116.0+ Plugin)

PR A (`litellm/llms/openai_like/providers.json`):
```json
{
  "sats4tokens": {
    "base_url": "https://api.sats4tokens.com/v1",
    "api_key_env": "SATS4TOKENS_API_KEY"
  }
}
```

PR B (`model_prices_and_context_window.json` - **USD per token**, NOT per 1M; replace example numbers with live fiat card):
```json
"sats4tokens/deepseek-flash": {
  "litellm_provider": "sats4tokens",
  "mode": "chat",
  "max_input_tokens": 128000,
  "max_output_tokens": 8192,
  "max_tokens": 8192,
  "input_cost_per_token": 1.4e-7,
  "output_cost_per_token": 2.8e-7,
  "cache_read_input_token_cost": 2.8e-8,
  "supports_prompt_caching": true,
  "supports_function_calling": true
}
```

*(For Anthropic-style models with prompt caching, also set `cache_creation_input_token_cost` and `cache_creation_input_token_cost_above_1hr` if applicable. Future price changes require `scheduled_pricing[]` with full UTC timestamp `effective_at`. Alternative since LiteLLM v1.116.0: publish a versioned PyPI package with entry point `litellm.providers.v1` and submit a PR to `BerriAI/litellm-docs` updating `providerPlugins.json` + `static/img/provider-plugins/sats4tokens.png`.)*

PR title & body:
```markdown
Title: feat(proxy): add sats4tokens OpenAI-like provider

## Why
Allow LiteLLM callers to route `sats4tokens/<model-id>` using `SATS4TOKENS_API_KEY`.

## What changed
- Added `sats4tokens` entry to `litellm/llms/openai_like/providers.json`.
- Added unit test covering `model="sats4tokens/deepseek-flash"` URL resolution.

## Verification
- CLA signed.
- `make lint`
- `make test-unit`
```

#### Template 3: `openclaw/openclaw` Plugin Manifest & No-PR User Snippet

User config (works today with zero PR):
```json
{
  "models": {
    "providers": {
      "sats4tokens": {
        "baseUrl": "https://api.sats4tokens.com/v1",
        "api": "openai-completions",
        "apiKey": "${SATS4TOKENS_API_KEY}",
        "models": [
          {
            "id": "deepseek-flash",
            "name": "DeepSeek Flash",
            "input": ["text"],
            "cost": { "input": 0.14, "output": 0.28, "cacheRead": 0.028, "cacheWrite": 0 },
            "contextWindow": 128000,
            "maxTokens": 8192
          }
        ]
      }
    }
  }
}
```
Apply safely: `openclaw config set models.providers.sats4tokens '<json>' --strict-json --merge`.
For the hosted catalog (`catalog.openclaw.ai/models/v1/catalog.json`), submit an extension manifest `extensions/sats4tokens/openclaw.plugin.json` defining `modelCatalog` with `baseUrl`, `api: "openai-completions"`, per-model `cost.cacheRead` (USD per 1M), and `modelsDev: "sats4tokens"` linking back to Template 1.

#### Template 4: `cline/cline` (Open Only After Template 1 Merges)

Check if `sats4tokens` appears in Cline's generated `providers.generated.ts` after `models.dev` publishes `api.json`. If missing from `MODELS_DEV_CURRENT_BUILTIN_PROVIDER_KEYS`, open a single-key PR adding `"sats4tokens"` with no custom transport. Until merged, users configure API Provider = `OpenAI Compatible`, Base URL = `https://api.sats4tokens.com/v1`, key, and model id.

PR body:
```markdown
Title: feat(providers): include sats4tokens from models.dev catalog

## Why
`sats4tokens` is merged in `anomalyco/models.dev` using `@ai-sdk/openai-compatible` (PR #<num>), so it can be selected directly instead of through the generic OpenAI Compatible form.

## Scope
Built-in provider allowlist key only; zero custom transport code.
```

#### Template 5: Cursor / Grok Build (Docs-Only, No PR)

Note for `/guide`:
- Cursor (renamed Grok Build on 30 Nov 2026) only supports `Override OpenAI Base URL`. Anthropic and Google keys do not accept overrides.
- Base URL must be public and end in `/v1`. It does not read `/v1/models`; add each model via **Add Custom Model**.
- **Prefix trap:** `claude-*` routes to Cursor's Anthropic route and `gemini-*` routes to Google, bypassing your base URL completely. Document non-colliding custom ids if proxying those families.

#### Template 6: `https://sats4tokens.com/llms.txt` (Spec v2.1)

Serve as `200 text/plain` with open CORS and zero redirect (`web/llms.txt`). Include `<link rel="alternate" type="text/markdown" href="/llms.txt">` in `<head>`.

```markdown
# Sats4Tokens

> Prepaid, hard-capped OpenAI, Anthropic, and Gemini-compatible API keys paid with Base/Solana USDC, Tron/Solana USDT, Bitcoin Lightning sats, or Cashu eCash (custodial mint bridge). No account or signup required.

Canonical base URL: https://sats4tokens.com/
OpenAI-compatible inference base: https://sats4tokens.com/v1
Anthropic-compatible inference base: https://sats4tokens.com

## Pricing & Machine-Readable Datasets (CC BY 4.0)

- [Static Pricing Comparison Table](/pricing): Zero-JS SSR pricing table across all catalog models with USD and satoshi rates, BTC/USD reference snapshot, formula, worked 1M+200k example, bonus tiers, and disclaimer.
- [Pricing Dataset JSON](/pricing.json): CORS-open, no-key JSON dataset (CC BY 4.0).
- [Pricing Dataset CSV](/pricing.csv): CORS-open, no-key CSV dataset (CC BY 4.0).
- [Canonical Model Catalog JSON](/api/catalog): Live catalog schema with unit rates, endpoints, and long-context thresholds.
- [Cost Calculator](/calculator): Deterministic token, cache-hit, and satoshi quote calculator.
- [API Playground](/playground): Offline fixture request builder and snippet generator (cURL, Python, TypeScript, Go).
- [Client Setup Guide](/guide): Configuration for Claude Code, Codex CLI, OpenClaw, Cline, Cursor, SDKs, and cURL.
```

#### Template 7: Official MCP Registry (`registry.modelcontextprotocol.io`)

Only publish if shipping a real MCP server (not an "API wrapper only"). Validate first via `mcp-publisher validate`.
DNS TXT on apex `sats4tokens.com` (NOT `_mcp`): `v=MCPv1; k=ed25519; p=<base64 raw 32-byte pubkey>` (generate with OpenSSL 3; remove stale TXT records).

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "com.sats4tokens/prompt-cache-audit",
  "title": "Prompt Cache Audit",
  "description": "Grades LLM gateway cache billing gaps, model-id swaps, and cut SSE streams.",
  "version": "0.1.0",
  "repository": { "url": "https://github.com/<org>/prompt-cache-audit", "source": "github" },
  "remotes": [{ "type": "streamable-http", "url": "https://audit.sats4tokens.com/mcp" }]
}
```
*(Remote `initialize` must answer HTTP 200 without redirect or paywall. Omit `packages` for remote-only servers. `_meta` only permits the `publisher` key.)*

#### Template 8: Glama (`glama.ai/mcp/servers`)

For org-owned MCP repos, commit `glama.json` at repo root before claiming:
```json
{
  "$schema": "https://glama.ai/mcp/schemas/server.json",
  "maintainers": ["<github-username>"]
}
```
Submit via **Add MCP Server** (source repo URL, display name, short description) or wait ~1 hour for Glama to import Streamable HTTP entries from the Official MCP Registry. Verify score badge returns HTTP 200.

#### Template 9: `punkpeye/awesome-mcp-servers` (Local Installable MCP Only)

Branch: `add-new-server`. Commit: `Add new Prompt Cache Audit server`. Edit `README.md` only, alphabetical inside category, Glama backlink live in README & PR body:
```markdown
- [Prompt Cache Audit](https://github.com/<org>/prompt-cache-audit) - Local CLI and MCP server that grades LLM gateway cache-billing gaps, model-id swaps, and truncated SSE streams.
```

#### Template 10: `punkpeye/awesome-remote-mcp-servers` (Hosted MCP Only)

Star the repo first. Auth marker required (`🔓` none, `🔑` API key, `🔐` OAuth). Description <=120 characters ending in a period. Glama badge required for CI:
```markdown
- [Prompt Cache Audit](https://audit.sats4tokens.com) `https://audit.sats4tokens.com/mcp`
  [![Prompt Cache Audit MCP connector](https://glama.ai/mcp/connectors/com.sats4tokens/prompt-cache-audit/badges/score.svg)](https://glama.ai/mcp/connectors/com.sats4tokens/prompt-cache-audit)
  🔑 - Grades LLM gateway cache-billing gaps, model-id swaps, and truncated SSE streams.
```

#### Template 11: `igorbarinov/awesome-bitcoin`

Search open and closed PRs first. One entry per PR, neutral description ending in a period, zero trailing whitespace:
```markdown
* [Sats4Tokens](https://github.com/<org>/sats4tokens) - MIT Node gateway converting Lightning or Cashu ecash into hard-capped OpenAI-compatible API keys with write-ahead NUT-13/NUT-09 idempotency.
```

#### Template 12: `cashubtc/awesome-cashu` (Post-Launch Week PR; Never Launch Week)

Target section: AI agents. Single line, factual:
```markdown
- [Sats4Tokens](https://sats4tokens.com) - Lightning or Cashu token to a capped OpenAI-compatible API key with exactly-once write-ahead credit (NUT-03/04/07/09/13/17).
```
PR body notes the exact commit, `npm run crash-demo` verification, and MIT license. Tag nobody on X.

#### Template 13: Claude Connector Directory

Do not block Priorities 1-12 on this. Submit at `https://claude.com/docs/connectors/building/submission` only once the MCP server supports OAuth 2.0, annotates every tool with a title plus `readOnlyHint` or `destructiveHint`, and publishes a public privacy policy URL.

#### Template 14: PulseMCP (`PAUSED` - Follow-Up Email Template)

Direct submissions have been paused since 3 Sep 2026. Send **one** email 7 days after Template 7 is live on the Official MCP Registry. Do not follow up weekly.
```text
Subject: Official MCP Registry listing ready for import: com.sats4tokens/prompt-cache-audit

Hi PulseMCP team,

When your registry import pipeline reopens, please consider indexing:
- Registry name: com.sats4tokens/prompt-cache-audit
- Version: 0.1.0
- Repo: https://github.com/<org>/prompt-cache-audit
- Transport: streamable-http (no redirect, public initialize)

Thanks,
Sats4Tokens Maintainers
ops@sats4tokens.com
```

#### Template 15: Smithery (`SKIP`)

No PR or submission template. Smithery shut down its connection proxy, API, accounts, CLI, and SDKs on 31 Oct 2026; older verification wizards (`smithery.ai/new`, `smithery-verification=` TXT) are stale. Skip entirely unless official self-serve submission returns.

---

### 4.4 Repo README First-Screen Checklist (Patterns from 1k+ Star Solo CLIs)

Based on top 2025-2026 solo-maintainer CLI repos:
1. **One sentence above the fold** saying what it does and what it refuses to promise (e.g., "MIT gateway for capped AI API keys paid with Lightning/Cashu. Not a ZDR host, not non-custodial.").
2. **Real proof before prose:** inline dark SVG card or raw terminal transcript (`crash-demo` or real quote -> pay -> `/v1/chat/completions` output), not marketing diagrams.
3. **Three shields maximum:** License, latest release tag, CI status.
4. **Runnable commands with real outputs:** verify every sample model id exists live or explicitly mark it as `FIXTURE`.
5. **Cut a tagged release (`v1.0.0` / `v0.1.0`)** with checksums and a 15-line changelog before outreach.
6. **Zero referral links, wallet donation blocks above the license, or "please star" lines** on any URL submitted to curators.

---

## 5. 14-Day Zero-Spam X & Nostr Engagement Map

### 5.1 Active Technical Builder Graph (Verified Dec 26, 2026)

Avoid December 2026 "x402 in plain English" ambassador threads and token-ticker accounts (0-1 likes, zero builder signal). Engage only where protocol maintainers reply:

**x402 & Agentic Commerce (X)**
| Handle | Role | Trigger that earns a technical reply |
| --- | --- | --- |
| `@programmer` | Erik Reppel, x402 creator & TSC, Agency | Protocol design, agent budget + single payment run |
| `@yugacohler` | Head of Eng, Coinbase Dev Platform; x402 board | Governance & CDP engineering (less spec review) |
| `@kleffew94` | x402 whitepaper co-author, Coinbase GTM | Launch & adoption threads |
| `@organ_danny` | x402 whitepaper co-author | Spec/ecosystem replies (verify current bio before referencing employer) |
| `@rohinlohe` | Cloudflare agentic commerce, x402 TSC | Monetization Gateway, Agents SDK, working APIs |
| `@stevekaliski` | Stripe agentic commerce, x402 TSC, MPP co-author | Pasteable CLI + real GitHub sample |
| `@notorious_d_e_v` | PayAI builder, x402 PR contributor | Facilitator bugs, batch settlement, evals |
| `@PayAINetwork` | Hosted x402 facilitator (project acct) | Explicitly asks builders to reply with repos |
| `@x402` | Foundation account (publisher) | Quote for spec facts; builders reply underneath |

**Lightning, L402 & NWC (X)**
| Handle | Role | Trigger that earns a technical reply |
| --- | --- | --- |
| `@roasbeef` | CTO, Lightning Labs (L402, Aperture, pi402) | Macaroon budgets & client-side caps |
| `@lightning` | Lightning Labs (project acct) | Mainnet screen recordings |
| `@getAlby` | NWC (NIP-47), `fetch402`, 402-proxy | Working wallet-connect flows without pasting secrets |
| `@lightningenable` | L402 for agents (MCP daily wallet budget) | Technical budget-enforcement posts |
| `@notgrubles` | Ark-402 builder | Paid APIs + terse changelogs (Tor, local signing, pay-once credit) |

**Cashu, Ecash & Nostr (X + Nostr)**
| Handle | Role | Trigger that earns a technical reply |
| --- | --- | --- |
| `@callebtc` | Cashu protocol creator (Nostr active) | Running mint URL, faucet, token/change proof |
| `@CashuBTC` | Project account | Release notes and `awesome-cashu` diffs |
| `@thesimplekid` | CDK maintainer (Nostr active) | Mint PRs, on-chain melt, DoS fixes, NUT-09/NUT-13 edge cases |
| `@MinibitsCash` | Minibits wallet/mint, Ippon (Nostr active) | Interop bugs: BOLT11/12, mint swaps, NWC wakeups |
| `@routstrai` | Nostr + Cashu LLM marketplace (`routstrd`) | Node operators posting real CLI commands |
| `gandlaf21` (Nostr/GitHub) | Nutstash & `cashu-ts` maintainer | Input/output selection, `cashu-ts` PR reviews |
| `egge` (Nostr/GitHub) | Coco (`cashubtc/coco`) maintainer | TypeScript toolkit interop |

### 5.2 Five High-Signal Hooks (What Actually Gets Bookmarked)
1. **One command, one live price, one artifact** (mainnet transcript or 30s terminal recording).
2. **The header is the demo** (print `402`/`L402`/`PAYMENT-REQUIRED`/`X-Cashu`, then paid retry).
3. **Crash in the middle, shown twice** (`kill -9` between mint signing and local save, then replay rejected -> one credit).
4. **Wallet holds the secret; agent holds a budget** (second call rejected at NWC Hub with balance unchanged; never paste `nostr+walletconnect://<redacted>`).
5. **Change proofs checked against the mint** (pay Cashu quote with oversized token, print change, check state).

### 5.3 Pre-Day-4 Mainnet Reproduction Script (Verify Live Paths First)
```bash
# 1. Create order & lock quote
ORDER=$(curl -s -X POST https://sats4tokens.com/api/buy \
  -H 'content-type: application/json' \
  -d '{"money":1,"currency":"usd"}' | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.id)")

# 2a. Lightning: request a BOLT11 invoice from the configured mint (pay with NWC wallet budget kept locally)
curl -s -X POST "https://sats4tokens.com/api/order/${ORDER}/invoice"

# 2b. OR Cashu: swap a token (NUT-03; save any change proofs and verify via NUT-07)
# curl -s -X POST "https://sats4tokens.com/api/order/${ORDER}/token" \
#   -H 'content-type: application/json' -d '{"token":"cashuB..."}'

# 3. Poll until PAID and capture capped key (treat order id URL as secret while live)
curl -s "https://sats4tokens.com/api/order/${ORDER}"

# 4. Call inference once
curl -s https://api.sats4tokens.com/v1/chat/completions \
  -H "authorization: Bearer $SATS4TOKENS_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"ping"}]}'

# 5. Replay same payment / run local crash demo:
# npm run crash-demo -- lightning after-mint
# npm run crash-demo -- cashu after-mint
```

### 5.4 Day-by-Day Plan (Cap: 20 min reading + 1 public action/day)

Rules: English only. Replies only on posts <72h old or GitHub PRs actually read. Zero DMs, zero "gm", zero repost asks, max 1 tag per reply, never paste funded keys or NWC strings.

| Day | Channel | Action | Concrete output / draft rule |
| --- | --- | --- | --- |
| 1 | X reply | Pay someone else's public L402/x402-LN endpoint with own sats. | Reply under newest post from `@roasbeef`, `@lightning`, `@getAlby`, or `@callebtc` with status code + preimage/409 replay line. No product URL. |
| 2 | X reply | Cashu interop test (one mint, one token, one result). | Reply under `@CashuBTC` or `@MinibitsCash` release thread: "NUT-04 melt, proofs spent, change state unspent." No product URL. |
| 3 | X reply | NWC budget test (skip if no recent post). | Reply under `@getAlby` or `@lightningenable`: second 1,000-sat call rejected at wallet, secret never entered prompt. |
| 4 | X post | **Only launch post** (4 lines + `kill -9` gist/30s recording). | "sats in, one API key out. Lightning (via mint) or Cashu. No account. Custodial; hold 1 day of spend. `curl` buy, pay, call. Killed process mid-settle, restarted: same hash, one credit, replay rejected. https://sats4tokens.com" |
| 5 | GitHub | Technical issue/PR review in `cashubtc/nuts` or `cashubtc/cashu-ts` (NO directory/awesome-list PR blasts during launch week). | Answer or test one open Cashu NUT-09/NUT-13 edge case; keep Template 12 (`awesome-cashu`) for post-launch week (Day 8+). |
| 6 | Nostr | Kind 1 post from dedicated product `npub` (Section 3.6). | Paste Day-4 transcript; ask one spec question on keyset rotation mid-`SETTLING`. |
| 7 | X + GitHub | Answer technical questions; read `x402` `lnbtc` & `cashubtc/nuts` PRs. | If no technical questions, stay silent. |
| 8 | X/GitHub reply | Idempotency comment if someone asks about double settle/replay. | Map payment hash / NUT-13 counter range onto their thread. Link spec anchor + gist, not homepage. |
| 9 | X post | Change-token proof (2nd original post). | Oversized Cashu token in, key + change proof checked against mint. |
| 10 | X reply | Local 15-line agent loop gist (reply under own Day-4 post). | NWC pays inside cap, 1 completion, printed sats used & remaining. Tag no model vendors. |
| 11 | X reply | One-sentence x402 `lnbtc` spec answer if asked. | Stay in lane: Bitcoin receipt, not a competing stablecoin facilitator. Mention sats4tokens only if asked for implementations. |
| 12 | X post | Short threat model (3rd & final original post). | "What the mint sees: a melt/quote. What the key sees: a balance. Order id + payment hash prevent replay. The key is the account; losing it loses the balance. Gateway terminates TLS; do not send secrets." |
| 13 | GitHub + X | Triage & fix one demonstrated bug. | Post before/after log on the issue/PR. No new claims. |
| 14 | X + GitHub | 3-line status note (not a recap thread). | Quote command works, open issue needing review, commit SHA. Ask for PR review on GitHub, not in the tweet. |

**Hard stop triggers (abort the fortnight immediately if violated):**
- Posting a second launch post because the first was quiet.
- Tagging `@callebtc`, `@programmer`, and `@roasbeef` in the same tweet.
- Quote-posting your own demo under someone else's release.
- Arguing with ambassador/ticker clusters.
- Posting waitlists, unverified volume numbers, or "drop a follow".

**Success criteria:** a bookmark/quote pasting your real command, a technical reply from Section 5.1, or a maintainer review on `awesome-cashu` / `models.dev`. Raw like counts outside that graph are noise.

---

## 6. Air-Gap Verification Before Every External PR or Post

Run locally on any outgoing diff, gist, README, or tweet draft:

```bash
npm test -- test/clean-domain-gate.test.ts
```

Confirm zero matches for:
- CJK characters or fullwidth punctuation
- Non-USD/EUR/BTC/sats currencies
- Any unrelated brand, domain, personal GitHub handle, or domestic payment name
- Local filesystem home paths, private/tailnet IPs, or `.ts.net` hostnames
- Personal email addresses, API keys, JWTs, `nsec1...` keys, private keys, or live `nostr+walletconnect://` strings
- Stale cache-bust query parameters or external CDN URLs
