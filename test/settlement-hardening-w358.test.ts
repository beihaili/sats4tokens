// Regression & adversarial verification for Astra W3-58 (P1-1..P1-6) and Astra W3-59 Part B (B1..B3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MintQuoteState, type MintInfo, type Wallet } from '@cashu/cashu-ts';
import { Gateway } from '../src/gateway.ts';
import { Ledger, makeKeyOrder, type Order } from '../src/ledger.ts';
import { sign, signingString, verify, type Params } from '../src/epay.ts';
import { createGatewayServer } from '../src/gateway-server.ts';
import { buildPricingDataset, renderPricingPageHtml, renderPricingFallbackFragment } from '../src/pricing-geo.ts';
import { DISABLED_INTERVALS, stubGateway } from './helpers.ts';

const validMintInfo = (): Pick<MintInfo, 'isSupported'> =>
  ({
    isSupported: (n: number) =>
      n === 4
        ? { disabled: false, params: [{ method: 'bolt11', unit: 'sat' }] }
        : { supported: n === 7 || n === 9 },
  }) as unknown as Pick<MintInfo, 'isSupported'>;

function makeMockBolt11Wallet(opts: {
  quoteState?: MintQuoteState;
  prepareDelayMs?: number;
  onPrepare?: () => void;
  onCreateQuote?: () => void;
} = {}) {
  let quoteSeq = 0;
  let prepareCount = 0;
  let completeCount = 0;
  let createQuoteCount = 0;
  const wallet = {
    loadMint: async () => {},
    getMintInfo: () => validMintInfo(),
    createMintQuoteBolt11: async (amount: number) => {
      createQuoteCount++;
      opts.onCreateQuote?.();
      const id = `q-${++quoteSeq}`;
      return { quote: id, request: `lnbcrt${amount}n1${id}` };
    },
    checkMintQuoteBolt11: async (id: string) => ({
      quote: id,
      state: opts.quoteState ?? MintQuoteState.PAID,
    }),
    prepareMint: async (_m: string, amount: number, q: { quote: string }, _u: unknown, o: { counter: number }) => {
      prepareCount++;
      opts.onPrepare?.();
      if (opts.prepareDelayMs) await new Promise((r) => setTimeout(r, opts.prepareDelayMs));
      return {
        quoteId: q.quote,
        amount,
        counter: o.counter,
        outputData: [{ blindedMessage: { id: '00aa' } }],
      };
    },
    completeMint: async (p: { amount: number; counter: number }) => {
      completeCount++;
      return [{ id: '00aa', amount: p.amount, secret: `sec-${p.counter}`, C: '02' + String(p.counter).padStart(64, '0') }];
    },
    restore: async () => ({ proofs: [] }),
    on: { mintQuoteUpdates: async () => () => {} },
  } as unknown as Wallet;
  return {
    wallet,
    counts: () => ({ prepareCount, completeCount, createQuoteCount }),
  };
}

test('W3-58 P1-1: single-writer O_CREAT|O_EXCL lockfile blocks concurrent Gateway/Server instances and cross-process contention, reclaims stale PID', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-p1-1-lock-'));
  const file = path.join(dir, 'ledger.json');
  const lockFile = `${path.resolve(file)}.lock`;
  try {
    // 1. Two Gateway instances on the same ledger.json must fail closed (Astra P1-1 PoC).
    const l1 = new Ledger(file);
    const l2 = new Ledger(file);
    const mock = makeMockBolt11Wallet();
    const gw1 = await Gateway.open(l1, 'https://mint.example', new Uint8Array(32), { createWallet: () => mock.wallet });
    assert.equal(fs.existsSync(lockFile), true, 'lockfile must be created on DATA_DIR open');
    await assert.rejects(
      () => Gateway.open(l2, 'https://mint.example', new Uint8Array(32), { createWallet: () => mock.wallet }),
      /lock/i,
      'second Gateway instance on same ledger must be refused',
    );
    gw1.close();
    assert.equal(fs.existsSync(lockFile), false, 'lockfile must be released on close()');

    // 2. Two createGatewayServer instances on the same DATA_DIR must fail closed.
    const app1 = await createGatewayServer({
      env: { EPAY_KEY: 'epay-k-1', ADMIN_KEY: 'admin-k-1', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
      gateway: stubGateway(),
      intervals: DISABLED_INTERVALS,
    });
    assert.equal(fs.existsSync(lockFile), true, 'createGatewayServer must hold DATA_DIR lockfile');
    await assert.rejects(
      () =>
        createGatewayServer({
          env: { EPAY_KEY: 'epay-k-1', ADMIN_KEY: 'admin-k-1', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
          gateway: stubGateway(),
          intervals: DISABLED_INTERVALS,
        }),
      /lock/i,
      'second createGatewayServer on same DATA_DIR must be refused',
    );

    // 3. A second OS process trying to acquire the same DATA_DIR lock must also fail closed.
    const childCode = `
      import { Ledger } from ${JSON.stringify(path.resolve(import.meta.dirname, '../src/ledger.ts'))};
      const l = new Ledger(${JSON.stringify(file)});
      l.acquireLock();
      console.log('ACQUIRED');
    `;
    const childResult = await new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', childCode], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('exit', (code) => resolve({ code, stdout, stderr }));
    });
    assert.notEqual(childResult.code, 0, 'cross-process lock acquisition must exit non-zero while held');
    assert.match(childResult.stderr, /lock/i);

    await app1.close();
    assert.equal(fs.existsSync(lockFile), false, 'app.close() must release lockfile');

    // 4. Stale lockfile from a dead PID must be automatically reclaimed on startup.
    const deadPid = 999_999_991;
    fs.writeFileSync(lockFile, JSON.stringify({ pid: deadPid, token: 'stale-dead-token', acquiredAt: Date.now() - 60_000 }) + '\n', { mode: 0o600 });
    const app2 = await createGatewayServer({
      env: { EPAY_KEY: 'epay-k-1', ADMIN_KEY: 'admin-k-1', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
      gateway: stubGateway(),
      intervals: DISABLED_INTERVALS,
    });
    const parsedLock = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { pid: number; token: string };
    assert.equal(parsedLock.pid, process.pid);
    assert.notEqual(parsedLock.token, 'stale-dead-token');
    await app2.close();
    assert.equal(fs.existsSync(lockFile), false);

    // 5. A live external child process holding the lock MUST NOT be reclaimed until it exits.
    const holderCode = `
      import { Ledger } from ${JSON.stringify(path.resolve(import.meta.dirname, '../src/ledger.ts'))};
      const l = new Ledger(${JSON.stringify(file)});
      l.acquireLock();
      console.log('LOCKED');
      setTimeout(() => { l.releaseLock(); process.exit(0); }, 10000);
    `;
    const holder = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', holderCode], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on('data', (d) => {
          if (d.toString().includes('LOCKED')) resolve();
        });
        holder.on('exit', (code) => reject(new Error(`holder exited early: ${code}`)));
      });
      await assert.rejects(
        () =>
          createGatewayServer({
            env: { EPAY_KEY: 'epay-k-1', ADMIN_KEY: 'admin-k-1', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
            gateway: stubGateway(),
            intervals: DISABLED_INTERVALS,
          }),
        /lock.*active process/i,
      );
    } finally {
      holder.kill('SIGKILL');
      await new Promise<void>((r) => holder.once('exit', () => r()));
    }
    // After SIGKILL left a stale lockfile from the dead child PID, the next startup must reclaim it cleanly.
    assert.equal(fs.existsSync(lockFile), true, 'SIGKILL leaves stale lockfile behind');
    const app3 = await createGatewayServer({
      env: { EPAY_KEY: 'epay-k-1', ADMIN_KEY: 'admin-k-1', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
      gateway: stubGateway(),
      intervals: DISABLED_INTERVALS,
    });
    await app3.close();
    assert.equal(fs.existsSync(lockFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-58 P1-2: pollQuote serializes concurrent calls and enforces state gate before prepareMint', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-p1-2-poll-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const order = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
    order.quote = { id: 'q-concurrent', request: 'lnbcrt5000n1concurrent' };
    ledger.data.orders.push(order);
    ledger.save();

    const mock = makeMockBolt11Wallet({ quoteState: MintQuoteState.PAID, prepareDelayMs: 25 });
    const gw = await Gateway.open(ledger, 'https://mint.example', new Uint8Array(32), { createWallet: () => mock.wallet });
    try {
      // Exact Astra P1-2 PoC: concurrent pollQuote calls must enter prepareMint at most ONCE.
      await Promise.all([
        (gw as any).pollQuote(order),
        (gw as any).pollQuote(order),
        (gw as any).pollQuote(order),
      ]);
      assert.equal(mock.counts().prepareCount, 1, 'concurrent pollQuote must never call prepareMint more than once');
      assert.equal(mock.counts().completeCount, 1, 'concurrent pollQuote must never call completeMint more than once');
      assert.equal(order.state, 'PAID');

      // Calling pollQuote again on a PAID order must be a strict no-op.
      await (gw as any).pollQuote(order);
      assert.equal(mock.counts().prepareCount, 1, 'PAID order must never re-enter prepareMint');

      // A SETTLING order (e.g. crash recovery overlap while quote is still PAID) must NEVER enter prepareMint via pollQuote.
      const settlingOrder = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
      settlingOrder.quote = { id: 'q-settling', request: 'lnbcrt5000n1settling' };
      settlingOrder.state = 'SETTLING';
      settlingOrder.settle = { via: 'lightning', keysetId: '00aa', counter: 99, count: 1, startedAt: Date.now() };
      ledger.data.orders.push(settlingOrder);
      ledger.save();

      await (gw as any).pollQuote(settlingOrder);
      assert.equal(mock.counts().prepareCount, 1, 'SETTLING order must NEVER enter prepareMint via pollQuote');
      assert.equal(settlingOrder.settle.counter, 99, 'SETTLING order counter range must stay untouched');

      // Direct mintForOrder(..., fresh=true) on SETTLING or PAID must also refuse BEFORE prepareMint.
      await (gw as any).mintForOrder(settlingOrder, 100, true);
      await (gw as any).mintForOrder(order, 101, true);
      assert.equal(mock.counts().prepareCount, 1, 'mintForOrder(fresh=true) must never call prepareMint for SETTLING/PAID');
    } finally {
      gw.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-58 P1-3: pollQuote enforces 24h LATE_PAYMENT_MS boundary directly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-p1-3-late-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const now = Date.now();

    // 1. Exact Astra P1-3 PoC: EXPIRED 25h ago (> LATE_PAYMENT_MS) must NEVER call prepareMint.
    const tooOldExpired: Order = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: now - 26 * 3600_000, ttlMs: 3600_000 });
    tooOldExpired.state = 'EXPIRED';
    tooOldExpired.expiresAt = now - 25 * 3600_000;
    tooOldExpired.quote = { id: 'q-too-old', request: 'lnbcrt5000n1old' };

    // 2. Stale PENDING order > 24h past expiresAt must expire and NEVER mint.
    const tooOldPending: Order = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: now - 26 * 3600_000, ttlMs: 3600_000 });
    tooOldPending.state = 'PENDING';
    tooOldPending.expiresAt = now - 25 * 3600_000;
    tooOldPending.quote = { id: 'q-old-pending', request: 'lnbcrt5000n1oldp' };

    // 3. EXPIRED 23h ago (<= LATE_PAYMENT_MS) IS still inside the 24h late-payment grace window.
    const withinWindow: Order = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: now - 24 * 3600_000, ttlMs: 3600_000 });
    withinWindow.state = 'EXPIRED';
    withinWindow.expiresAt = now - 23 * 3600_000;
    withinWindow.quote = { id: 'q-within', request: 'lnbcrt5000n1within' };

    ledger.data.orders.push(tooOldExpired, tooOldPending, withinWindow);
    ledger.save();

    const mock = makeMockBolt11Wallet({ quoteState: MintQuoteState.PAID });
    const gw = await Gateway.open(ledger, 'https://mint.example', new Uint8Array(32), { createWallet: () => mock.wallet });
    try {
      await (gw as any).pollQuote(tooOldExpired);
      assert.equal(mock.counts().prepareCount, 0, 'EXPIRED order >24h past expiry must never enter mintForOrder');
      assert.equal(tooOldExpired.state, 'EXPIRED');

      await (gw as any).pollQuote(tooOldPending);
      assert.equal(mock.counts().prepareCount, 0, 'PENDING order >24h past expiry must never enter mintForOrder');
      assert.equal(tooOldPending.state, 'EXPIRED');

      await (gw as any).pollQuote(withinWindow);
      assert.equal(mock.counts().prepareCount, 1, 'EXPIRED order within 24h late-payment window should still settle');
      assert.equal(withinWindow.state, 'PAID');
    } finally {
      gw.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-58 P1-4: quote-creation rate limiting caps both Gateway.ensureQuote bursts and HTTP POST /api/order/:id/invoice per-IP', async () => {
  // 1. Direct Gateway.ensureQuote global rate limit (Astra P1-4 PoC).
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-p1-4-gw-'));
  try {
    const ledger = new Ledger(path.join(dir1, 'ledger.json'));
    const orders: Order[] = [];
    for (let i = 0; i < 6; i++) {
      const o = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
      ledger.data.orders.push(o);
      orders.push(o);
    }
    ledger.save();

    const mock = makeMockBolt11Wallet();
    const gw = await Gateway.open(ledger, 'https://mint.example', new Uint8Array(32), {
      createWallet: () => mock.wallet,
      maxQuotesPerMin: 3,
    });
    try {
      const results = await Promise.allSettled(orders.map((o) => gw.ensureQuote(o.id)));
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 3, 'only maxQuotesPerMin quotes should be created in the window');
      assert.equal(rejected.length, 3, 'excess ensureQuote calls must be rate-limited');
      assert.equal(mock.counts().createQuoteCount, 3, 'mint createMintQuoteBolt11 must be capped at maxQuotesPerMin');

      // Already-quoted order remains idempotent even while rate-limited.
      const again = await gw.ensureQuote(orders[0]!.id);
      assert.ok(again.quote?.request);
      assert.equal(mock.counts().createQuoteCount, 3);
    } finally {
      gw.close();
    }
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  // 2. HTTP per-IP rate limiting on POST /api/order/:id/invoice.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-p1-4-http-'));
  try {
    const ledger = new Ledger(path.join(dir2, 'ledger.json'));
    const orders: Order[] = [];
    for (let i = 0; i < 4; i++) {
      const o = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
      ledger.data.orders.push(o);
      orders.push(o);
    }
    ledger.save();

    let quoteCreates = 0;
    const app = await createGatewayServer({
      env: {
        EPAY_KEY: 'epay-k-4',
        ADMIN_KEY: 'admin-k-4',
        DATA_DIR: dir2,
        FIAT: 'eur',
        BTC_PRICE: '100000',
        QUOTE_RATE_PER_MIN: '2',
      },
      ledger,
      gateway: stubGateway({
        mintReady: true,
        ensureQuote: async (id) => {
          const o = ledger.order(id)!;
          if (!o.quote) {
            quoteCreates++;
            o.quote = { id: 'q-' + id, request: 'lnbc-' + id };
            ledger.save();
          }
          return o;
        },
      }),
      intervals: DISABLED_INTERVALS,
    });
    const { url } = await app.listen(0, '127.0.0.1');
    try {
      const r1 = await fetch(`${url}/api/order/${orders[0]!.id}/invoice`, { method: 'POST' });
      assert.equal(r1.status, 200);
      const r2 = await fetch(`${url}/api/order/${orders[1]!.id}/invoice`, { method: 'POST' });
      assert.equal(r2.status, 200);
      // 3rd distinct unquoted order from same IP must be rate-limited (429).
      const r3 = await fetch(`${url}/api/order/${orders[2]!.id}/invoice`, { method: 'POST' });
      assert.equal(r3.status, 429, '3rd unquoted invoice from same IP must return HTTP 429');
      assert.equal(quoteCreates, 2);

      // Re-fetching an ALREADY-quoted order must still succeed (200) without consuming rate-limit budget.
      const rRepeat = await fetch(`${url}/api/order/${orders[0]!.id}/invoice`, { method: 'POST' });
      assert.equal(rRepeat.status, 200);
      assert.equal(quoteCreates, 2);
    } finally {
      await app.close();
    }
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('W3-58 P1-5: epay signingString/sign/verify reject & and = parameter smuggling without breaking go-epay vectors', () => {
  const key = 'merchant-secret';
  const a: Params = {
    device: 'web&money=1',
    name: 'item',
    notify_url: 'https://merchant.example/cb',
    out_trade_no: 'O-1',
    pid: '1001',
    return_url: 'https://merchant.example/return',
    type: 'alipay',
  };
  const b: Params = {
    device: 'web',
    money: '1',
    name: 'item',
    notify_url: 'https://merchant.example/cb',
    out_trade_no: 'O-1',
    pid: '1001',
    return_url: 'https://merchant.example/return',
    type: 'alipay',
  };

  // Smuggled value containing '&' or '=' must throw in signingString() and sign().
  assert.throws(() => signingString(a), /delimiter|&|=/i);
  assert.throws(() => sign(a, key), /delimiter|&|=/i);
  assert.throws(() => signingString({ 'bad&key': '1' }), /delimiter|&|=/i);
  assert.throws(() => signingString({ 'bad=key': '1' }), /delimiter|&|=/i);
  assert.throws(() => signingString({ '': '1' }), /empty|delimiter/i);

  // Even if an external party pre-computes the raw colliding MD5 digest, verify() must fail closed (false, not throw).
  const validSigB = sign(b, key);
  const rawCollisionDigest = createHash('md5')
    .update(
      'device=web&money=1&name=item&notify_url=https://merchant.example/cb&out_trade_no=O-1&pid=1001&return_url=https://merchant.example/return&type=alipay' + key,
    )
    .digest('hex');
  assert.equal(validSigB, rawCollisionDigest);
  assert.equal(verify({ ...a, sign: rawCollisionDigest }, key), false, 'verify() must reject smuggled &/= parameter values');
  assert.equal(verify({ ...b, sign: validSigB }, key), true, 'clean parameter map must still verify');
});

test('W3-58 P1-5 HTTP: POST /submit.php returns 400 (not 500) on smuggled &/= EPay parameters', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-p1-5-http-'));
  const key = 'merchant-secret-http';
  const app = await createGatewayServer({
    env: { EPAY_KEY: key, ADMIN_KEY: 'admin-secret-http', EPAY_PID: '1001', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
    gateway: stubGateway(),
    intervals: DISABLED_INTERVALS,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    const rawCollisionDigest = createHash('md5')
      .update(
        'device=web&money=1&name=item&notify_url=https://merchant.example/cb&out_trade_no=O-1&pid=1001&return_url=https://merchant.example/return&type=bitcoin' + key,
      )
      .digest('hex');
    const form = new URLSearchParams({
      device: 'web&money=1',
      name: 'item',
      notify_url: 'https://merchant.example/cb',
      out_trade_no: 'O-1',
      pid: '1001',
      return_url: 'https://merchant.example/return',
      type: 'bitcoin',
      sign: rawCollisionDigest,
      sign_type: 'MD5',
    });
    const res = await fetch(`${url}/submit.php`, { method: 'POST', body: form, redirect: 'manual' });
    assert.equal(res.status, 400, '/submit.php must fail closed with 400 on delimiter-smuggled EPay params');
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-58 P1-6: ADMIN_KEY never falls back to EPAY_KEY and is strictly required in NODE_ENV=production', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-p1-6-admin-'));
  try {
    // 1. Production without ADMIN_KEY must fail closed at startup.
    await assert.rejects(
      () =>
        createGatewayServer({
          env: { NODE_ENV: 'production', EPAY_KEY: 'epay-prod-secret', DATA_DIR: path.join(dir, 'p1') },
          gateway: stubGateway(),
          intervals: DISABLED_INTERVALS,
        }),
      /ADMIN_KEY/,
    );

    // 2. ADMIN_KEY === EPAY_KEY must fail closed in both production and non-production.
    await assert.rejects(
      () =>
        createGatewayServer({
          env: { NODE_ENV: 'production', EPAY_KEY: 'same-secret', ADMIN_KEY: 'same-secret', DATA_DIR: path.join(dir, 'p2') },
          gateway: stubGateway(),
          intervals: DISABLED_INTERVALS,
        }),
      /ADMIN_KEY.*EPAY_KEY|distinct/i,
    );
    await assert.rejects(
      () =>
        createGatewayServer({
          env: { EPAY_KEY: 'same-secret', ADMIN_KEY: 'same-secret', DATA_DIR: path.join(dir, 'p3') },
          gateway: stubGateway(),
          intervals: DISABLED_INTERVALS,
        }),
      /ADMIN_KEY.*EPAY_KEY|distinct/i,
    );

    // 3. Non-production without ADMIN_KEY starts cleanly, but /admin rejects EPAY_KEY with 403.
    const appNoAdmin = await createGatewayServer({
      env: { EPAY_KEY: 'epay-dev-secret', DATA_DIR: path.join(dir, 'dev') },
      gateway: stubGateway(),
      intervals: DISABLED_INTERVALS,
    });
    const { url } = await appNoAdmin.listen(0, '127.0.0.1');
    try {
      const res = await fetch(`${url}/admin`, { headers: { 'x-admin-key': 'epay-dev-secret' } });
      assert.equal(res.status, 403, '/admin must NEVER accept EPAY_KEY as fallback');
    } finally {
      await appNoAdmin.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-59 B1: static file handler rejects non-regular files (FIFO) with 404 without stalling', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-b1-fifo-'));
  const webDir = path.join(dir, 'web');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'ok.txt'), 'regular-ok\n');
  const fifoPath = path.join(webDir, 'pipe.txt');
  execFileSync('mkfifo', [fifoPath]);

  const app = await createGatewayServer({
    env: { EPAY_KEY: 'epay-b1', ADMIN_KEY: 'admin-b1', DATA_DIR: dataDir },
    gateway: stubGateway(),
    intervals: DISABLED_INTERVALS,
    webRoot: webDir,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    const okRes = await fetch(`${url}/ok.txt`);
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), 'regular-ok\n');

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1_500);
    try {
      const fifoRes = await fetch(`${url}/pipe.txt`, { signal: ctrl.signal });
      assert.equal(fifoRes.status, 404, 'FIFO must be rejected with HTTP 404');
      const fifoHead = await fetch(`${url}/pipe.txt`, { method: 'HEAD', signal: ctrl.signal });
      assert.equal(fifoHead.status, 404, 'HEAD on FIFO must be rejected with HTTP 404');
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-59 B2: hasWorkedExample rejects undefined and NaN numeric fields in pricing-geo', () => {
  const base = buildPricingDataset();
  const validSecondary = base.rows.find((r) => r.pricingUnit === 'per_1m_tokens' && r.model !== base.workedExample.model)!;
  const corruptPrimary = {
    ...base.rows.find((r) => r.model === base.workedExample.model)!,
    example1mIn200kOutUsd: undefined as unknown as number,
    example1mIn200kOutSats: undefined as unknown as number,
  };
  const nanSecondary = {
    ...validSecondary,
    model: 'gpt-6.1-sol',
    example1mIn200kOutUsd: Number.NaN,
    example1mIn200kOutSats: Number.NaN,
  };
  const cleanFallback = {
    ...validSecondary,
    model: 'clean-token-model',
  };
  const poisonedDataset = {
    ...base,
    rows: [corruptPrimary, nanSecondary, cleanFallback],
  };

  const html = renderPricingPageHtml(poisonedDataset);
  const frag = renderPricingFallbackFragment(poisonedDataset);
  assert.equal(html.includes('NaN'), false, 'pricing HTML must never render NaN from corrupt workedExample row');
  assert.equal(html.includes('undefined'), false, 'pricing HTML must never render undefined from corrupt workedExample row');
  assert.equal(frag.includes('NaN'), false, 'pricing fragment must never render NaN');
  assert.ok(html.includes('clean-token-model'), 'fallback valid finite row must be selected');
});

test('W3-59 B3: web/robots.txt anchors Allow: /api/catalog$ so /api/catalogue is disallowed', () => {
  const raw = fs.readFileSync(path.resolve(import.meta.dirname, '../web/robots.txt'), 'utf8');
  const allowCatalogLines = raw.split(/\r?\n/).filter((l) => /^Allow:\s*\/api\/catalog/i.test(l.trim()));
  assert.ok(allowCatalogLines.length >= 2, 'robots.txt must keep Allow: /api/catalog$ for AI stanza and wildcard stanza');
  for (const line of allowCatalogLines) {
    assert.equal(line.trim(), 'Allow: /api/catalog$', `expected end-anchored Allow: /api/catalog$, got ${line}`);
  }
});
