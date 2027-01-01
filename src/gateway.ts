// The payment engine: one Cashu wallet (deterministic, seed-backed) + the ledger.
//
// Two ways for a customer to pay an order:
//   lightning — we ask the mint for a bolt11 quote; the customer pays the invoice from any LN wallet;
//               when the quote turns PAID we mint ecash to ourselves. No Lightning node on our side.
//   cashu     — the customer pastes an ecash token; we swap it at the mint for fresh proofs of our own.
// Either way the mint signs blinded messages derived from (seed, counter). Before that request we
// write the counter range into the order (ledger.beginSettle + save), so after any crash
// recover() can ask the mint "did you sign these?" (NUT-09 restore) and never pay out twice.
import {
  Wallet,
  MintQuoteState,
  sumProofs,
  serializeProofs,
  deserializeProofs,
  getEncodedToken,
  getTokenMetadata,
  type MintInfo,
  type Proof,
  type Token,
} from '@cashu/cashu-ts';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  Ledger,
  beginSettle,
  finishSettle,
  abortSettle,
  isTokenRetry,
  tokenFingerprint,
  decideSettle,
  fsyncDir,
  requireNoFollowFlag,
  type Order,
  type SettleFacts,
} from './ledger.ts';

const WITHDRAW_MAX_ATTEMPTS = 3;

const sats = (proofs: Proof[]): number => sumProofs(proofs).toNumber();
export const LATE_PAYMENT_MS = 24 * 3600_000;
const DEFAULT_MAX_QUOTES_PER_MIN = 15;
const QUOTE_RATE_WINDOW_MS = 60_000;

export class QuoteRateLimitError extends Error {
  readonly status = 429;
  constructor(message = 'mint invoice rate limit reached — please retry shortly') {
    super(message);
    this.name = 'QuoteRateLimitError';
  }
}
// Be gentle with the mint: public mints rate-limit per IP (Coinos answers 429 above ~20 quote calls/min)
// and firewall IPs that keep going (Minibits banned the demo VPS after hours of 4 quotes × every 2s).
// Primary signal is NUT-17: one WebSocket, the mint pushes "quote PAID" (then one HTTP check confirms and mints).
// HTTP polling is the safety net, slow while the subscription is up, faster only if it isn't.
const QUOTE_GAP_MS = 8_000; // at most one quote check per this, across all orders (≤7.5/min)
const POLL_WATCHED_MS = 8_000; // no subscription, checkout page open (polled /api/order in the last WATCH_MS)
const POLL_PENDING_MS = 30_000; // no subscription, nobody looking
const POLL_SUBSCRIBED_MS = 60_000; // subscription up: the push should come first
const WS_RETRY_MS = 30_000; // after a subscription error, wait this long before subscribing again
const POLL_LATE_MS = 120_000; // expired order, waiting for a late invoice payment
const WATCH_MS = 20_000;
const MINT_BACKOFF_MAX_MS = 60_000; // mint unreachable / 429: pause all polling, doubling from 5s up to this
const MINT_INIT_BACKOFF_BASE_MS = 15_000;
const MINT_INIT_BACKOFF_MAX_MS = 300_000; // degraded startup: retry loadMint() every 15s→5m until NUT-04/07/09 pass
const RECOVER_BACKOFF_BASE_MS = 10_000;
const RECOVER_BACKOFF_MAX_MS = 300_000;
const TRANSIENT_MINT_RE = /fetch failed|timed? ?out|ECONN|ENOTFOUND|EAI_AGAIN|socket|network|429|too many|HTTP 5\d\d|\b50[0234]\b/i;
const normUrl = (u: string): string => u.replace(/\/+$/, '');
/** Reject if `p` hasn't settled after `ms` (a hung WebSocket handshake must not stall the watcher). */
const withTimeout = <T>(ms: number, p: Promise<T>): Promise<T> =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms}ms`)), ms).unref())]);

/** Fault injection for the crash demo: CRASH_AT=after-writeahead | after-mint */
function crashPoint(name: string): void {
  if (process.env.CRASH_AT === name) {
    console.error(`💥 CRASH_AT=${name} — killing the process`);
    process.kill(process.pid, 'SIGKILL');
  }
}

/** Load the wallet seed from SEED (hex) or data/seed.hex, creating it on first run. */
export function loadSeed(dataDir: string, env: NodeJS.ProcessEnv = process.env): Uint8Array {
  if (env.SEED) return Buffer.from(env.SEED, 'hex');
  const file = path.join(dataDir, 'seed.hex');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  }
  return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
}

/**
 * What this gateway needs from a mint, per its NUT-06 info. Empty list = OK.
 * Without NUT-09 restore (and NUT-07 state checks) a crash mid-payment can't be recovered,
 * so the gateway refuses to start rather than silently losing its exactly-once guarantee.
 */
export function mintProblems(info: Pick<MintInfo, 'isSupported'>): string[] {
  const problems: string[] = [];
  const mint = info.isSupported(4);
  if (mint.disabled || !mint.params.some((m) => m.method === 'bolt11' && m.unit === 'sat'))
    problems.push('no bolt11 minting in sat (NUT-04)');
  if (!info.isSupported(7).supported) problems.push('no proof state check (NUT-07)');
  if (!info.isSupported(9).supported) problems.push('no restore (NUT-09), crash recovery impossible');
  return problems;
}

export interface GatewayOpenOptions {
  /** Allow starting when the mint is temporarily unreachable so other payment rails keep working. */
  allowDegraded?: boolean;
  /** Test seam for constructing the Cashu wallet without live network calls. */
  createWallet?: (mintUrl: string, seed: Uint8Array) => Wallet;
  /** Global sliding-window cap on newly created BOLT11 mint quotes per window (protects mint IP quota). */
  maxQuotesPerMin?: number;
  /** Sliding-window duration in ms for maxQuotesPerMin (defaults to 60_000). */
  quoteRateWindowMs?: number;
}

export class Gateway {
  ledger: Ledger;
  wallet: Wallet;
  mintUrl: string;
  mintReady: boolean;
  mintError?: string;
  private queue: Promise<unknown> = Promise.resolve();
  private nextPoll = new Map<string, number>(); // order id → earliest next quote check
  private watched = new Map<string, number>(); // order id → last time its checkout page asked for status
  private lastQuoteCheck = 0;
  private subs = new Map<string, () => void>(); // order id → cancel its NUT-17 quote subscription
  private wsRetryAt = 0;
  private mintDownUntil = 0;
  private mintFailures = 0;
  private mintInitRetryAt = 0;
  private mintInitFailures = 0;
  private recoverNextAt = new Map<string, number>();
  private recoverFailures = new Map<string, number>();
  private activeSettlements = new Set<string>();
  private quoteCreatedAt: Array<{ ts: number }> = [];
  private maxQuotesPerMin: number;
  private quoteRateWindowMs: number;
  private ownsLock: boolean;
  private makeWallet: () => Wallet;

  private constructor(
    ledger: Ledger,
    wallet: Wallet,
    mintUrl: string,
    makeWallet: () => Wallet,
    mintReady: boolean,
    ownsLock: boolean,
    maxQuotesPerMin: number,
    quoteRateWindowMs: number,
    mintError?: string,
  ) {
    this.ledger = ledger;
    this.wallet = wallet;
    this.mintUrl = mintUrl;
    this.makeWallet = makeWallet;
    this.mintReady = mintReady;
    this.ownsLock = ownsLock;
    this.maxQuotesPerMin = maxQuotesPerMin;
    this.quoteRateWindowMs = quoteRateWindowMs;
    this.mintError = mintError;
    if (!mintReady) this.mintInitRetryAt = Date.now() + MINT_INIT_BACKOFF_BASE_MS;
  }

  private static async verifyMint(wallet: Wallet, mintUrl: string): Promise<void> {
    await wallet.loadMint();
    const problems = mintProblems(wallet.getMintInfo());
    if (problems.length) throw new Error(`mint ${mintUrl} can't be used: ${problems.join('; ')}`);
  }

  static async open(ledger: Ledger, mintUrl: string, seed: Uint8Array, opts?: GatewayOpenOptions): Promise<Gateway> {
    const ownsLock = !ledger.isLocked();
    if (ownsLock) ledger.acquireLock();
    const maxQuotesPerMin =
      typeof opts?.maxQuotesPerMin === 'number' && Number.isFinite(opts.maxQuotesPerMin) && opts.maxQuotesPerMin > 0
        ? opts.maxQuotesPerMin
        : DEFAULT_MAX_QUOTES_PER_MIN;
    const quoteRateWindowMs =
      typeof opts?.quoteRateWindowMs === 'number' && Number.isFinite(opts.quoteRateWindowMs) && opts.quoteRateWindowMs > 0
        ? opts.quoteRateWindowMs
        : QUOTE_RATE_WINDOW_MS;
    const makeWallet = () => (opts?.createWallet ? opts.createWallet(mintUrl, seed) : new Wallet(mintUrl, { unit: 'sat', bip39seed: seed }));
    let wallet: Wallet | undefined;
    let normalized: string | undefined;
    try {
      normalized = normUrl(mintUrl);
      wallet = makeWallet();
      await Gateway.verifyMint(wallet, mintUrl);
      return new Gateway(ledger, wallet, normalized, makeWallet, true, ownsLock, maxQuotesPerMin, quoteRateWindowMs);
    } catch (e) {
      if (!opts?.allowDegraded || !wallet || normalized === undefined) {
        if (ownsLock) ledger.releaseLock();
        throw e;
      }
      const msg = (e as Error).message || String(e);
      console.warn(`⚠️ mint ${normalized} unavailable at startup (${msg}) — starting in degraded mode (Lightning/Cashu paused; other rails stay online)`);
      return new Gateway(ledger, wallet, normalized, makeWallet, false, ownsLock, maxQuotesPerMin, quoteRateWindowMs, msg);
    }
  }

  /** Cancel active NUT-17 quote subscriptions and release the DATA_DIR lock if owned by this Gateway. */
  close(): void {
    for (const cancel of this.subs.values()) {
      try { cancel(); } catch {}
    }
    this.subs.clear();
    if (this.ownsLock) {
      this.ownsLock = false;
      this.ledger.releaseLock();
    }
  }

  /** Attempt to initialize and verify the mint when running in degraded mode. */
  async tryReconnectMint(now = Date.now()): Promise<boolean> {
    if (this.mintReady) return true;
    try {
      const nextWallet = this.makeWallet();
      await Gateway.verifyMint(nextWallet, this.mintUrl);
      this.wallet = nextWallet;
      this.mintReady = true;
      this.mintError = undefined;
      this.mintInitFailures = 0;
      this.mintInitRetryAt = 0;
      console.log(`✅ mint ${this.mintUrl} connected and verified (NUT-04/07/09); Lightning/Cashu resumed`);
      return true;
    } catch (e) {
      const msg = (e as Error).message || String(e);
      this.mintError = msg;
      const wait = Math.min(MINT_INIT_BACKOFF_MAX_MS, MINT_INIT_BACKOFF_BASE_MS * 2 ** this.mintInitFailures++);
      this.mintInitRetryAt = now + wait;
      console.warn(`⚠️ mint ${this.mintUrl} still unavailable (${msg}) — retrying in ${Math.round(wait / 1000)}s`);
      return false;
    }
  }

  private requireMintReady(): void {
    if (!this.mintReady) {
      throw new Error('Lightning and Cashu are temporarily unavailable while the mint reconnects. Please pay with USDT/USDC or retry shortly.');
    }
  }

  /** Every wallet/ledger mutation runs through here, one at a time (counter ranges must not interleave). */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  balance(): number {
    return sats(deserializeProofs(this.ledger.data.proofs));
  }

  private saveExpired(order: Order): void {
    const prev = order.state;
    order.state = 'EXPIRED';
    try {
      this.ledger.save();
    } catch (e) {
      order.state = prev;
      throw e;
    }
  }

  private saveSettleBegin(
    order: Order,
    s: Omit<NonNullable<Order['settle']>, 'counter' | 'startedAt'>,
    now: number,
    rawToken?: string,
  ): void {
    const prevCounter = this.ledger.data.nextCounter;
    const prevState = order.state;
    const prevSettle = order.settle;
    const prevLastError = order.lastError;
    const prevTokenHash = order.tokenHash;
    beginSettle(this.ledger.data, order, s, now);
    if (rawToken) order.tokenHash = tokenFingerprint(rawToken);
    try {
      this.ledger.save(); // ← write-ahead: the counter range is durable BEFORE the mint signs
    } catch (e) {
      this.ledger.data.nextCounter = prevCounter;
      order.state = prevState;
      order.settle = prevSettle;
      order.lastError = prevLastError;
      order.tokenHash = prevTokenHash;
      throw e;
    }
  }

  private saveSettleFinish(order: Order, proofs: string[], satsAmount: number, now: number): void {
    const prevProofsLen = this.ledger.data.proofs.length;
    const prevState = order.state;
    const prevPaid = order.paid;
    const prevNextAt = order.notify.nextAt;
    const prevToken = order.settle?.token;
    finishSettle(this.ledger.data, order, proofs, satsAmount, now);
    try {
      this.ledger.save();
    } catch (e) {
      this.ledger.data.proofs.length = prevProofsLen;
      order.state = prevState;
      order.paid = prevPaid;
      order.notify.nextAt = prevNextAt;
      if (order.settle && prevToken !== undefined) order.settle.token = prevToken;
      throw e;
    }
  }

  // ---------------------------------------------------------------- lightning

  /**
   * Give a PENDING order its bolt11 invoice (a mint quote), once. Created lazily when the customer
   * picks Lightning, so cashu-only payers never leave an orphan quote behind. No money moves yet.
   */
  ensureQuote(orderId: string): Promise<Order> {
    return this.serial(async () => {
      const order = this.ledger.order(orderId);
      if (!order) throw new Error('unknown order');
      if (order.quote || order.state !== 'PENDING') return order;
      const now = Date.now();
      if (now > order.expiresAt) throw new Error('order expired');
      this.requireMintReady();
      const cutoff = now - this.quoteRateWindowMs;
      while (this.quoteCreatedAt.length > 0 && this.quoteCreatedAt[0]!.ts <= cutoff) {
        this.quoteCreatedAt.shift();
      }
      if (this.quoteCreatedAt.length >= this.maxQuotesPerMin) {
        throw new QuoteRateLimitError();
      }
      const slot = { ts: now };
      this.quoteCreatedAt.push(slot);
      let q: { quote: string; request: string };
      try {
        q = await this.wallet.createMintQuoteBolt11(order.sats, `order ${order.id}`);
      } catch (e) {
        const idx = this.quoteCreatedAt.indexOf(slot);
        if (idx !== -1) this.quoteCreatedAt.splice(idx, 1);
        throw e;
      }
      order.quote = { id: q.quote, request: q.request };
      try {
        this.ledger.save();
      } catch (e) {
        order.quote = undefined;
        throw e;
      }
      return order;
    });
  }

  /** Serialized entry point for polling one order's quote. */
  private pollQuote(order: Order): Promise<void> {
    return this.serial(() => this.pollQuoteInSerial(order));
  }

  /** Poll one PENDING (or within-24h EXPIRED) order's quote; mint if paid. Caller must hold serial(). */
  private async pollQuoteInSerial(order: Order): Promise<void> {
    const cur = this.ledger.order(order.id) ?? order;
    // Strict state gate: SETTLING (recovery-only) and PAID orders must NEVER enter fresh minting.
    if (cur.state !== 'PENDING' && cur.state !== 'EXPIRED') return;
    if (cur.settle || this.activeSettlements.has(cur.id)) return;
    const now = Date.now();
    // Enforce the 24h late-payment boundary directly here (not just in tick()).
    if (now - cur.expiresAt > LATE_PAYMENT_MS) {
      if (cur.state === 'PENDING') this.saveExpired(cur);
      return;
    }
    if (!cur.quote) {
      if (cur.state === 'PENDING' && now > cur.expiresAt) this.saveExpired(cur);
      return;
    }
    const q = await this.wallet.checkMintQuoteBolt11(cur.quote.id);
    if (q.state === MintQuoteState.PAID) {
      if ((cur.state !== 'PENDING' && cur.state !== 'EXPIRED') || cur.settle || this.activeSettlements.has(cur.id)) return;
      if (Date.now() - cur.expiresAt > LATE_PAYMENT_MS) {
        if (cur.state === 'PENDING') this.saveExpired(cur);
        return;
      }
      return this.mintForOrder(cur, this.ledger.data.nextCounter, true);
    }
    if (q.state === MintQuoteState.ISSUED) throw new Error('quote ISSUED but order not settled — needs a human');
    if (cur.state === 'PENDING' && Date.now() > cur.expiresAt) {
      this.saveExpired(cur); // still polled for a day: a late invoice payment is still credited
    }
  }

  /**
   * Mint `order.sats` from the order's PAID quote using outputs at `counter`.
   * fresh=true: claim the range now (write-ahead). fresh=false: retry inside an existing claim.
   */
  private async mintForOrder(order: Order, counter: number, fresh: boolean): Promise<void> {
    if (this.activeSettlements.has(order.id)) return;
    if (fresh) {
      if ((order.state !== 'PENDING' && order.state !== 'EXPIRED') || order.settle) return;
      if (Date.now() - order.expiresAt > LATE_PAYMENT_MS) {
        if (order.state === 'PENDING') this.saveExpired(order);
        return;
      }
    } else {
      if (order.state !== 'SETTLING' || !order.settle || order.settle.via !== 'lightning' || order.settle.counter !== counter) {
        throw new Error(`order ${order.id} is not eligible for lightning recovery`);
      }
    }
    this.activeSettlements.add(order.id);
    try {
      const quote = await this.wallet.checkMintQuoteBolt11(order.quote!.id);
      if (fresh && quote.state !== MintQuoteState.PAID) return;
      const preview = await this.wallet.prepareMint('bolt11', order.sats, quote, undefined, {
        type: 'deterministic',
        counter,
      });
      if (fresh) {
        const keysetId = preview.outputData[0].blindedMessage.id;
        this.saveSettleBegin(order, { via: 'lightning', keysetId, count: preview.outputData.length }, Date.now());
        crashPoint('after-writeahead');
      }
      const proofs = await this.wallet.completeMint(preview);
      crashPoint('after-mint'); // the mint signed, we haven't stored the proofs: worst moment to die
      this.saveSettleFinish(order, serializeProofs(proofs), sats(proofs), Date.now());
      console.log(`⚡ ${order.id} paid via lightning: ${sats(proofs)} sat`);
    } finally {
      this.activeSettlements.delete(order.id);
    }
  }

  // ---------------------------------------------------------------- cashu token

  /** Validate a pasted token against the order. Throws a user-facing message. */
  private checkToken(order: Order, token: string): Token {
    if (order.state !== 'PENDING') throw new Error(`order is ${order.state.toLowerCase()}`);
    if (Date.now() > order.expiresAt) throw new Error('order expired — go back and create a new one');
    // Mint first: decodeToken needs the issuing mint's keysets, so a token from another mint would only
    // fail with "not a valid cashu token". getTokenMetadata reads the mint URL without them.
    let meta: ReturnType<typeof getTokenMetadata>;
    try {
      meta = getTokenMetadata(token.trim());
    } catch {
      throw new Error('not a valid cashu token');
    }
    if (normUrl(meta.mint) !== this.mintUrl) {
      throw new Error(`this token is from ${meta.mint} — ecash only works at the mint that issued it; send one from ${this.mintUrl}, or pay with ⚡ instead (any wallet, including yours, can pay the invoice)`);
    }
    let t: Token;
    try {
      t = this.wallet.decodeToken(token.trim());
    } catch {
      throw new Error('not a valid cashu token');
    }
    if (normUrl(t.mint) !== this.mintUrl) throw new Error(`token is from ${t.mint}; we accept ${this.mintUrl}`);
    if ((t.unit ?? 'sat') !== 'sat') throw new Error('token must be in sat');
    if (!t.proofs.length) throw new Error('token contains no proofs');
    const seenSecrets = new Set<string>();
    for (const p of t.proofs) {
      const amt = Number(p.amount);
      if (!Number.isSafeInteger(amt) || amt <= 0) throw new Error('token contains invalid proof amount');
      if (typeof p.secret !== 'string' || !p.secret || seenSecrets.has(p.secret)) {
        throw new Error('token contains duplicate proofs');
      }
      seenSecrets.add(p.secret);
    }
    const amount = sats(t.proofs);
    if (amount < order.sats) throw new Error(`token is ${amount} sat, order needs ${order.sats} sat`);
    return t;
  }

  /** Customer pasted a token: swap it into our wallet. Overpayment is kept (tokens can't be split here). */
  payWithToken(orderId: string, token: string): Promise<Order> {
    token = token.trim().replace(/^cashu:/i, ''); // some wallets share a cashu: URI
    return this.serial(async () => {
      const order = this.ledger.order(orderId);
      if (!order) throw new Error('unknown order');
      if (isTokenRetry(order, token)) return order; // same token again (client retry): same 200, nothing new happens
      this.requireMintReady();
      const t = this.checkToken(order, token);
      const states = await this.wallet.checkProofsStates(t.proofs);
      if (states.length !== t.proofs.length || states.some((s) => s.state !== 'UNSPENT')) throw new Error('token already spent');
      await this.swapForOrder(order, t, this.ledger.data.nextCounter, true, token);
      return order;
    });
  }

  private saveSettleAbort(order: Order, reason: string, expireIfPast: boolean): void {
    const prevState = order.state;
    const prevSettle = order.settle;
    const prevTokenHash = order.tokenHash;
    const prevLastError = order.lastError;
    abortSettle(order, reason);
    if (expireIfPast && Date.now() > order.expiresAt) order.state = 'EXPIRED';
    try {
      this.ledger.save();
    } catch (e) {
      order.state = prevState;
      order.settle = prevSettle;
      order.tokenHash = prevTokenHash;
      order.lastError = prevLastError;
      throw e;
    }
    this.recoverNextAt.delete(order.id);
    this.recoverFailures.delete(order.id);
  }

  private async swapForOrder(order: Order, t: Token, counter: number, fresh: boolean, raw?: string): Promise<void> {
    const preview = await this.wallet.ops.receive(t).asDeterministic(counter).prepare();
    const outs = preview.keepOutputs ?? [];
    if (fresh) {
      if (!outs.length) throw new Error('token amount does not cover the mint swap fee');
      const fee = preview.fees.toNumber();
      if (!Number.isFinite(fee) || fee < 0) throw new Error('invalid mint swap fee');
      const net = sats(t.proofs) - fee;
      if (net < order.sats) throw new Error(`token after ${fee} sat mint fee is ${net} sat, order needs ${order.sats} sat`);
      const keysetId = outs[0].blindedMessage.id;
      this.saveSettleBegin(order, { via: 'cashu', keysetId, count: outs.length, token: raw }, Date.now(), raw);
      crashPoint('after-writeahead');
    }
    let keep: Proof[];
    try {
      ({ keep } = await this.wallet.completeSwap(preview));
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (!TRANSIENT_MINT_RE.test(msg) && order.settle) {
        let restored: Proof[] | undefined;
        try {
          ({ proofs: restored } = await this.wallet.restore(order.settle.counter, order.settle.count, { keysetId: order.settle.keysetId }));
        } catch {
          // Restore failed transiently: keep SETTLING for crash recovery.
        }
        if (restored !== undefined) {
          if (restored.length > 0) {
            if (sats(restored) < order.sats) throw new Error(`mint returned ${sats(restored)} sat, order needs ${order.sats} sat`);
            this.saveSettleFinish(order, serializeProofs(restored), sats(restored), Date.now());
            this.recoverNextAt.delete(order.id);
            this.recoverFailures.delete(order.id);
            console.log(`🥜 ${order.id} paid via cashu (restored): ${sats(restored)} sat`);
            return;
          }
          // Deterministic mint rejection with 0 restored outputs: never wedge order in SETTLING forever.
          this.saveSettleAbort(order, msg, true);
        }
      }
      throw e;
    }
    crashPoint('after-mint');
    if (sats(keep) < order.sats) throw new Error(`mint returned ${sats(keep)} sat, order needs ${order.sats} sat`);
    this.saveSettleFinish(order, serializeProofs(keep), sats(keep), Date.now());
    this.recoverNextAt.delete(order.id);
    this.recoverFailures.delete(order.id);
    console.log(`🥜 ${order.id} paid via cashu: ${sats(keep)} sat (fee ${preview.fees.toNumber()})`);
  }

  // ---------------------------------------------------------------- recovery

  /** An order is SETTLING: we claimed a counter range but don't know if the mint signed. Find out. */
  private async recover(order: Order): Promise<void> {
    const s = order.settle!;
    const { proofs } = await this.wallet.restore(s.counter, s.count, { keysetId: s.keysetId });
    const facts: SettleFacts = { restored: proofs.length };
    let token: Token | undefined;
    if (s.via === 'lightning') {
      facts.quoteState = (await this.wallet.checkMintQuoteBolt11(order.quote!.id)).state as SettleFacts['quoteState'];
    } else {
      token = this.wallet.decodeToken(s.token!);
      const st = await this.wallet.checkProofsStates(token.proofs);
      facts.inputState = st.length !== token.proofs.length
        ? 'PENDING'
        : st.some((x) => x.state === 'SPENT') ? 'SPENT' : st.some((x) => x.state === 'PENDING') ? 'PENDING' : 'UNSPENT';
    }
    const action = decideSettle(s.via, facts);
    console.log(`🔁 recover ${order.id} (${s.via}, counters ${s.counter}..${s.counter + s.count - 1}):`, facts, '→', action);
    switch (action) {
      case 'finish':
        this.saveSettleFinish(order, serializeProofs(proofs), sats(proofs), Date.now());
        this.recoverNextAt.delete(order.id);
        this.recoverFailures.delete(order.id);
        return;
      case 'retry':
        if (s.via === 'lightning') return this.mintForOrder(order, s.counter, false);
        return this.swapForOrder(order, token!, s.counter, false);
      case 'abort': {
        this.saveSettleAbort(order, 'token was spent somewhere else', true);
        return;
      }
      case 'wait':
        return;
      case 'conflict': {
        const prevLastError = order.lastError;
        order.lastError = `CONFLICT: ${JSON.stringify(facts)} — needs a human`;
        try {
          this.ledger.save();
        } catch (e) {
          order.lastError = prevLastError;
          throw e;
        }
        this.scheduleRecoverBackoff(order.id);
        throw new Error(`order ${order.id}: ${order.lastError}`);
      }
    }
  }

  /** One pass over all unfinished orders. Called by the watcher loop and at startup. */
  /** The checkout page is showing this order; check its quote more often. */
  watch(orderId: string): void {
    this.watched.set(orderId, Date.now());
  }

  /** Check this order's quote on the next pass (an auto top-up's wallet says it just paid). */
  checkSoon(orderId: string): void {
    this.nextPoll.set(orderId, 0);
    this.watch(orderId);
  }

  /**
   * One watcher pass, called every 2s and at startup. SETTLING orders (crash recovery) are all handled;
   * then at most ONE quote is checked — the most overdue one — and only if QUOTE_GAP_MS has passed.
   */
  tick(): Promise<void> {
    return this.serial(async () => {
      const now = Date.now();
      for (const o of this.ledger.data.orders) {
        // Expire unquoted overdue orders (and any quoted PENDING order past the 24h late-payment window)
        if (o.state === 'PENDING' && ((!o.quote && now > o.expiresAt) || now - o.expiresAt > LATE_PAYMENT_MS)) {
          this.saveExpired(o);
        }
      }
      if (!this.mintReady) {
        if (now < this.mintInitRetryAt) return;
        if (!(await this.tryReconnectMint(now))) return;
      }
      if (Date.now() < this.mintDownUntil) return; // mint unreachable or rate-limiting us: back off
      try {
        for (const o of this.ledger.data.orders) {
          if (o.state !== 'SETTLING') continue;
          if ((this.recoverNextAt.get(o.id) ?? 0) > now) continue;
          await this.tryMint(o, () => this.recover(o), true);
        }
        await this.syncSubscriptions();
        if (now - this.lastQuoteCheck < QUOTE_GAP_MS) return;
        const due = this.ledger.data.orders
          .filter((o) => o.quote && (o.state === 'PENDING' || o.state === 'EXPIRED') && now - o.expiresAt <= LATE_PAYMENT_MS)
          .map((o) => ({ o, at: this.nextPoll.get(o.id) ?? 0 }))
          .filter((x) => x.at <= now)
          .sort((a, b) => a.at - b.at);
        if (!due.length) return;
        const o = due[0].o;
        const interval =
          o.state === 'EXPIRED' ? POLL_LATE_MS
          : this.subs.has(o.id) ? POLL_SUBSCRIBED_MS
          : now - (this.watched.get(o.id) ?? 0) < WATCH_MS ? POLL_WATCHED_MS
          : POLL_PENDING_MS;
        this.nextPoll.set(o.id, now + interval);
        this.lastQuoteCheck = now;
        await this.tryMint(o, () => this.pollQuoteInSerial(o));
      } catch {
        // tryMint already logged and set the backoff; stop this pass
      }
    });
  }

  /**
   * Keep exactly the PENDING orders with an invoice subscribed (NUT-17 bolt11_mint_quote). A PAID push only
   * makes that order due now; the normal pollQuote path (HTTP check → write-ahead → mint) does the rest.
   */
  private async syncSubscriptions(): Promise<void> {
    const want = new Set(this.ledger.data.orders.filter((o) => o.state === 'PENDING' && o.quote).map((o) => o.id));
    for (const [id, cancel] of this.subs) {
      if (!want.has(id)) {
        cancel();
        this.subs.delete(id);
      }
    }
    if (Date.now() < this.wsRetryAt) return;
    for (const id of want) {
      if (this.subs.has(id)) continue;
      const o = this.ledger.order(id)!;
      const quoteId = o.quote!.id;
      try {
        const cancel = await withTimeout(10_000, this.wallet.on.mintQuoteUpdates(
          [quoteId],
          (q) => {
            if (q.state === MintQuoteState.PAID || q.state === MintQuoteState.ISSUED) {
              console.log(`🔔 ${id}: mint says quote ${q.state}`);
              this.nextPoll.set(id, 0);
              this.lastQuoteCheck = 0; // a push is worth a request right away
            }
          },
          (e) => {
            console.warn(`🔔 ${id}: subscription error: ${e.message} — HTTP polling only for ${WS_RETRY_MS / 1000}s`);
            this.subs.get(id)?.();
            this.subs.delete(id);
            this.wsRetryAt = Date.now() + WS_RETRY_MS;
          },
        ));
        this.subs.set(id, cancel);
      } catch (e) {
        console.warn(`🔔 ${id}: can't subscribe: ${(e as Error).message} — HTTP polling only for ${WS_RETRY_MS / 1000}s`);
        this.wsRetryAt = Date.now() + WS_RETRY_MS;
        return;
      }
    }
  }

  private scheduleRecoverBackoff(orderId: string): void {
    const fails = (this.recoverFailures.get(orderId) ?? 0) + 1;
    this.recoverFailures.set(orderId, fails);
    const delay = Math.min(RECOVER_BACKOFF_MAX_MS, RECOVER_BACKOFF_BASE_MS * 2 ** (fails - 1));
    this.recoverNextAt.set(orderId, Date.now() + delay);
  }

  /** Run one mint interaction for `o`. Network failures and 429 pause all polling (and rethrow); others are logged. */
  private async tryMint(o: Order, fn: () => Promise<void>, isRecovery = false): Promise<void> {
    try {
      await fn();
      this.mintFailures = 0;
      if (isRecovery && o.state !== 'SETTLING') {
        this.recoverNextAt.delete(o.id);
        this.recoverFailures.delete(o.id);
      }
    } catch (e) {
      const msg = (e as Error).message;
      if (!TRANSIENT_MINT_RE.test(msg)) {
        console.error(`tick ${o.id}:`, msg);
        return;
      }
      const wait = Math.min(MINT_BACKOFF_MAX_MS, 5_000 * 2 ** this.mintFailures++);
      this.mintDownUntil = Date.now() + wait;
      console.error(`tick ${o.id}: ${msg} — pausing mint polls for ${wait / 1000}s`);
      throw e;
    }
  }

  // ---------------------------------------------------------------- operator

  /**
   * Move the whole balance out as one cashu token (import it into any cashu wallet).
   * The token is durably written (O_CREAT|O_EXCL|O_NOFOLLOW, mode 0600, fsync + dir fsync)
   * to data/withdrawals/ BEFORE the proofs leave the ledger, so it can't get lost.
   */
  withdrawAsToken(dir: string): Promise<{ file: string; sats: number }> {
    return this.serial(async () => {
      const proofs = deserializeProofs(this.ledger.data.proofs);
      if (!proofs.length) throw new Error('balance is 0');
      const token = getEncodedToken({ mint: this.mintUrl, proofs, unit: 'sat' });
      const buf = Buffer.from(token + '\n', 'utf8');
      const nofollow = requireNoFollowFlag();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const preDirStat = fs.lstatSync(dir);
      if (preDirStat.isSymbolicLink() || !preDirStat.isDirectory()) {
        throw new Error(`Withdrawal directory must be a non-symlink directory (${dir})`);
      }
      const openFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | nofollow;

      let file = '';
      let fd = -1;
      for (let attempt = 1; attempt <= WITHDRAW_MAX_ATTEMPTS; attempt++) {
        const candidate = path.join(dir, `withdraw-${Date.now()}-${randomBytes(8).toString('hex')}.txt`);
        try {
          fd = fs.openSync(candidate, openFlags, 0o600);
          file = candidate;
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'EEXIST' && attempt < WITHDRAW_MAX_ATTEMPTS) {
            continue;
          }
          throw e;
        }
      }
      if (fd < 0) {
        throw new Error(`Failed to allocate unique withdrawal token file after ${WITHDRAW_MAX_ATTEMPTS} attempts`);
      }

      let closed = false;
      let synced = false;
      let ownsFile = true;
      let openStat: fs.Stats | undefined;
      try {
        openStat = fs.fstatSync(fd);
        if (!openStat.isFile()) {
          ownsFile = false;
          throw new Error(`Withdrawal token descriptor is not a regular file (${file})`);
        }
        let offset = 0;
        while (offset < buf.length) {
          const n = fs.writeSync(fd, buf, offset, buf.length - offset);
          if (!(n > 0)) throw new Error('short write saving withdrawal token');
          offset += n;
        }
        fs.fsyncSync(fd);
        const fdStat = fs.fstatSync(fd);
        if (!fdStat.isFile() || fdStat.dev !== openStat.dev || fdStat.ino !== openStat.ino) {
          ownsFile = false;
          throw new Error(`Withdrawal token descriptor identity changed before close (${file})`);
        }
        const postFileStat = fs.lstatSync(file);
        if (
          postFileStat.isSymbolicLink()
          || !postFileStat.isFile()
          || postFileStat.dev !== fdStat.dev
          || postFileStat.ino !== fdStat.ino
        ) {
          ownsFile = false;
          throw new Error(`Withdrawal token file was replaced before close (${file})`);
        }
        const postDirStat = fs.lstatSync(dir);
        if (
          postDirStat.isSymbolicLink()
          || !postDirStat.isDirectory()
          || postDirStat.dev !== preDirStat.dev
          || postDirStat.ino !== preDirStat.ino
        ) {
          ownsFile = false;
          throw new Error(`Withdrawal directory changed before close (${dir})`);
        }
        closed = true;
        fs.closeSync(fd);
        synced = true;
      } finally {
        if (!closed) {
          try { fs.closeSync(fd); } catch {}
        }
        if (!synced && ownsFile && openStat) {
          try {
            const cleanupStat = fs.lstatSync(file);
            if (
              !cleanupStat.isSymbolicLink()
              && cleanupStat.isFile()
              && cleanupStat.dev === openStat.dev
              && cleanupStat.ino === openStat.ino
            ) {
              fs.unlinkSync(file);
            }
          } catch {}
        }
      }

      fsyncDir(dir);

      const prevProofs = this.ledger.data.proofs;
      this.ledger.data.proofs = [];
      try {
        this.ledger.save();
      } catch (e) {
        this.ledger.data.proofs = prevProofs;
        throw e;
      }
      return { file, sats: sats(proofs) };
    });
  }
}
