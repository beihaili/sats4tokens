// Independent W10 adversarial edge verification & mutation-killer suite for W3-58 / W3-59 / W3-79 hardening.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MintQuoteState, type MintInfo, type Wallet } from '@cashu/cashu-ts';
import { Gateway, LATE_PAYMENT_MS, QuoteRateLimitError } from '../src/gateway.ts';
import { DataDirLock, Ledger, makeKeyOrder, reclaimStaleLock, type Order } from '../src/ledger.ts';
import { sign, signingString, verify, type Params } from '../src/epay.ts';
import { createGatewayServer, takeQuoteRateSlot } from '../src/gateway-server.ts';
import {
  buildPricingDataset,
  renderBuyCompareFallback,
  renderCalculatorRowsFallback,
  renderPricingFallbackFragment,
  renderPricingPageHtml,
  renderWorkedExampleRows,
  satsCeilExact,
} from '../src/pricing-geo.ts';
import { DISABLED_INTERVALS, stubGateway } from './helpers.ts';

const validMintInfo = (): Pick<MintInfo, 'isSupported'> =>
  ({
    isSupported: (n: number) =>
      n === 4
        ? { disabled: false, params: [{ method: 'bolt11', unit: 'sat' }] }
        : { supported: n === 7 || n === 9 },
  }) as unknown as Pick<MintInfo, 'isSupported'>;

function countOpenFds(): number | null {
  for (const dir of ['/dev/fd', '/proc/self/fd']) {
    try {
      return fs.readdirSync(dir).length;
    } catch {
      // try next
    }
  }
  return null;
}

test('W10 edge 1: DataDirLock rejects symlink/dangling-symlink/FIFO/dir, preserves fresh corrupt lock, guards token on release, and blocks stale-reclaim clobbering', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w10-lock-'));
  const lockPath = path.join(dir, 'ledger.json.lock');
  try {
    // 1. Symlink lockfile pointing to an existing sensitive file must be rejected (never followed or deleted).
    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'do-not-read-or-delete\n');
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(victim, oldTime, oldTime);
    fs.symlinkSync(victim, lockPath);
    assert.throws(() => DataDirLock.acquire(lockPath), /symlink/i, 'symlink lockfile must fail closed');
    assert.equal(fs.readFileSync(victim, 'utf8'), 'do-not-read-or-delete\n', 'symlink target must remain intact');
    fs.unlinkSync(lockPath);

    // 2. Dangling symlink lockfile must also be rejected cleanly as a symlink.
    fs.symlinkSync(path.join(dir, 'does-not-exist'), lockPath);
    assert.throws(() => DataDirLock.acquire(lockPath), /symlink/i, 'dangling symlink lockfile must fail closed');
    fs.unlinkSync(lockPath);

    // 3. FIFO at lockPath must fail closed immediately without hanging.
    execFileSync('mkfifo', [lockPath]);
    assert.throws(() => DataDirLock.acquire(lockPath), /regular file/i, 'FIFO lockfile must fail closed immediately');
    fs.unlinkSync(lockPath);

    // 4. Directory at lockPath must fail closed as non-regular.
    fs.mkdirSync(lockPath);
    assert.throws(() => DataDirLock.acquire(lockPath), /regular file|EISDIR/i, 'directory lockfile must fail closed');
    fs.rmdirSync(lockPath);

    // 5. Fresh corrupt/half-written lockfile (<= 5s) must NOT be reclaimed; once stale (> 5s) it IS reclaimed.
    fs.writeFileSync(lockPath, '{"pid":', { mode: 0o600 });
    const recentTime = new Date(Date.now() - 1_000);
    fs.utimesSync(lockPath, recentTime, recentTime);
    assert.throws(() => DataDirLock.acquire(lockPath), /held\/initializing/i, 'fresh corrupt lock (1s old) must fail closed');
    fs.utimesSync(lockPath, oldTime, oldTime);
    const recovered = DataDirLock.acquire(lockPath);
    assert.equal(recovered.released, false);
    recovered.release();
    assert.equal(fs.existsSync(lockPath), false);

    // 6. DataDirLock.release() must NEVER delete a lockfile owned by a different token.
    const lockA = DataDirLock.acquire(lockPath);
    fs.rmSync(lockPath, { force: true });
    const lockB = DataDirLock.acquire(lockPath);
    lockA.release();
    assert.equal(fs.existsSync(lockPath), true, 'stale lockA.release() must not unlink lockB lockfile');
    const diskRec = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { token: string };
    assert.equal(diskRec.token, lockB.token);
    lockB.release();
    assert.equal(fs.existsSync(lockPath), false);

    // 7. reclaimStaleLock must refuse to clobber a newly created live lock whose inode/content changed.
    const staleRaw = JSON.stringify({ pid: 999_999_992, token: 'dead-token-race', acquiredAt: Date.now() - 60_000 }) + '\n';
    fs.writeFileSync(lockPath, staleRaw, { mode: 0o600 });
    const staleStat = fs.statSync(lockPath);
    fs.unlinkSync(lockPath);
    const liveLock = DataDirLock.acquire(lockPath);
    try {
      const clobbered = reclaimStaleLock(lockPath, staleRaw, staleStat);
      assert.equal(clobbered, false, 'delayed reclaimStaleLock must refuse when live lock replaced stale lock');
      assert.equal(fs.existsSync(lockPath), true, 'live lockfile must still exist after delayed reclaim attempt');
      const liveRec = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { token: string };
      assert.equal(liveRec.token, liveLock.token);
    } finally {
      liveLock.release();
    }

    // 8. Real multi-process contention: 5 child processes racing on one stale dead-PID lockfile yield at most 1 winner.
    fs.writeFileSync(lockPath, staleRaw, { mode: 0o600 });
    const ledgerMod = path.resolve(import.meta.dirname, '../src/ledger.ts');
    const racerCode = `
      import { DataDirLock } from ${JSON.stringify(ledgerMod)};
      try {
        const lock = DataDirLock.acquire(${JSON.stringify(lockPath)});
        console.log('WON:' + process.pid + ':' + lock.token);
        setTimeout(() => { lock.release(); process.exit(0); }, 250);
      } catch {
        process.exit(2);
      }
    `;
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        new Promise<{ code: number | null; stdout: string }>((resolve) => {
          const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', racerCode], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          child.stdout.on('data', (d) => { stdout += d.toString(); });
          child.on('exit', (code) => resolve({ code, stdout }));
        }),
      ),
    );
    const winners = results.filter((r) => r.code === 0 && r.stdout.includes('WON:'));
    assert.equal(winners.length, 1, `exactly 1 process must win stale-lock race (got ${winners.length})`);
    assert.equal(fs.existsSync(lockPath), false, 'winner must clean up lockfile on exit');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W10 edge 2: Gateway activeSettlements finally-cleanup, exact LATE_PAYMENT_MS boundary (=== vs >), W3-79 P1-1 lock release, Infinity cap & W3-79 P1-5 ensureQuote rollback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w10-gw-'));
  try {
    // 1. W3-79 P1-1: createWallet() throwing during Gateway.open must release DATA_DIR lock (both strict and allowDegraded).
    const p1File = path.join(dir, 'p1-ledger.json');
    const p1Ledger = new Ledger(p1File);
    await assert.rejects(
      () =>
        Gateway.open(p1Ledger, 'https://mint.example', new Uint8Array(32), {
          allowDegraded: true,
          createWallet: () => {
            throw new Error('wallet constructor failure');
          },
        }),
      /wallet constructor failure/,
    );
    assert.equal(p1Ledger.isLocked(), false, 'Ledger lock flag must be released when createWallet() throws');
    assert.equal(fs.existsSync(p1Ledger.lockPath()), false, 'DATA_DIR lockfile must be deleted when createWallet() throws');

    // Subsequent Gateway.open on same ledger must succeed cleanly.
    let failPrepareOnce = true;
    let failCreateQuoteCount = 0;
    let checkQuoteCalls = 0;
    let prepareCalls = 0;
    let createQuoteCalls = 0;
    let quoteSeq = 0;
    const mockWallet = {
      loadMint: async () => {},
      getMintInfo: () => validMintInfo(),
      createMintQuoteBolt11: async (amount: number) => {
        if (failCreateQuoteCount > 0) {
          failCreateQuoteCount--;
          throw new Error('transient mint 503');
        }
        createQuoteCalls++;
        const id = `q-${++quoteSeq}`;
        return { quote: id, request: `lnbcrt${amount}n1${id}` };
      },
      checkMintQuoteBolt11: async (id: string) => {
        checkQuoteCalls++;
        return { quote: id, state: MintQuoteState.PAID };
      },
      prepareMint: async (_m: string, amount: number, q: { quote: string }, _u: unknown, o: { counter: number }) => {
        prepareCalls++;
        if (failPrepareOnce) {
          failPrepareOnce = false;
          throw new Error('transient prepareMint failure');
        }
        return {
          quoteId: q.quote,
          amount,
          counter: o.counter,
          outputData: [{ blindedMessage: { id: '00aa' } }],
        };
      },
      completeMint: async (p: { amount: number; counter: number }) => [
        { id: '00aa', amount: p.amount, secret: `s-${p.counter}`, C: '02' + String(p.counter).padStart(64, '0') },
      ],
      restore: async () => ({ proofs: [] }),
      on: { mintQuoteUpdates: async () => () => {} },
    } as unknown as Wallet;

    const gw = await Gateway.open(p1Ledger, 'https://mint.example', new Uint8Array(32), {
      createWallet: () => mockWallet,
      maxQuotesPerMin: 2,
    });
    try {
      // 2. activeSettlements cleanup in finally: a transient prepareMint error must NOT permanently wedge the order.
      const retryOrder = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
      retryOrder.quote = { id: 'q-retry', request: 'lnbcrt5000n1retry' };
      p1Ledger.data.orders.push(retryOrder);
      p1Ledger.save();

      await assert.rejects(() => (gw as any).pollQuote(retryOrder), /transient prepareMint failure/);
      assert.equal(retryOrder.state, 'PENDING');
      await (gw as any).pollQuote(retryOrder);
      assert.equal(retryOrder.state, 'PAID', 'order must settle on retry after prepareMint exception');
      assert.equal(prepareCalls, 2);

      // 2b. pollQuote MUST serialize across DISTINCT orders via serial() so deterministic counters never collide (kills M06).
      const usedCounters: number[] = [];
      const walletAny = mockWallet as any;
      const origCheck = walletAny.checkMintQuoteBolt11;
      const origPrepare = walletAny.prepareMint;
      walletAny.checkMintQuoteBolt11 = async (id: string) => {
        checkQuoteCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return { quote: id, state: MintQuoteState.PAID };
      };
      walletAny.prepareMint = async (_m: string, amount: number, q: { quote: string }, _u: unknown, o: { counter: number }) => {
        prepareCalls++;
        usedCounters.push(o.counter);
        await new Promise((r) => setTimeout(r, 15));
        return {
          quoteId: q.quote,
          amount,
          counter: o.counter,
          outputData: [{ blindedMessage: { id: '00aa' } }],
        };
      };
      try {
        const ordA = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
        ordA.quote = { id: 'q-par-a', request: 'lnbcrt5000n1para' };
        const ordB = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
        ordB.quote = { id: 'q-par-b', request: 'lnbcrt5000n1parb' };
        p1Ledger.data.orders.push(ordA, ordB);
        p1Ledger.save();

        await Promise.all([(gw as any).pollQuote(ordA), (gw as any).pollQuote(ordB)]);
        assert.equal(ordA.state, 'PAID');
        assert.equal(ordB.state, 'PAID');
        assert.equal(usedCounters.length, 2);
        assert.notEqual(usedCounters[0], usedCounters[1], 'concurrent pollQuote on distinct orders must use distinct counters');

        // 2c. State gate MUST block SETTLING even if settle metadata is missing (kills M07).
        const bareSettling = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
        bareSettling.state = 'SETTLING';
        bareSettling.quote = { id: 'q-bare-settling', request: 'lnbcrt5000n1bare' };
        p1Ledger.data.orders.push(bareSettling);
        p1Ledger.save();
        const checkBeforeBare = checkQuoteCalls;
        await (gw as any).pollQuote(bareSettling);
        assert.equal(checkQuoteCalls, checkBeforeBare, 'SETTLING order without settle metadata must still be blocked by state gate');
        assert.equal(bareSettling.state, 'SETTLING');
      } finally {
        walletAny.checkMintQuoteBolt11 = origCheck;
        walletAny.prepareMint = origPrepare;
      }

      // 3. Exact LATE_PAYMENT_MS boundary: === LATE_PAYMENT_MS is allowed, LATE_PAYMENT_MS + 1 is blocked before checkMintQuoteBolt11.
      const fixedNow = 1_800_000_000_000;
      const origDateNow = Date.now;
      Date.now = () => fixedNow;
      try {
        const exactBoundary: Order = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: fixedNow - LATE_PAYMENT_MS - 1000, ttlMs: 1000 });
        exactBoundary.state = 'EXPIRED';
        exactBoundary.expiresAt = fixedNow - LATE_PAYMENT_MS; // elapsed === LATE_PAYMENT_MS
        exactBoundary.quote = { id: 'q-exact-24h', request: 'lnbcrt5000n1exact' };

        const oneMsPast: Order = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: fixedNow - LATE_PAYMENT_MS - 1001, ttlMs: 1000 });
        oneMsPast.state = 'PENDING';
        oneMsPast.expiresAt = fixedNow - LATE_PAYMENT_MS - 1; // elapsed === LATE_PAYMENT_MS + 1
        oneMsPast.quote = { id: 'q-past-24h', request: 'lnbcrt5000n1past' };

        p1Ledger.data.orders.push(exactBoundary, oneMsPast);
        p1Ledger.save();

        const checkCallsBeforePast = checkQuoteCalls;
        const prepareCallsBeforePast = prepareCalls;
        await (gw as any).pollQuote(oneMsPast);
        assert.equal(oneMsPast.state, 'EXPIRED', 'PENDING order 1ms past LATE_PAYMENT_MS must expire');
        assert.equal(checkQuoteCalls, checkCallsBeforePast, 'must NOT call checkMintQuoteBolt11 past LATE_PAYMENT_MS');
        assert.equal(prepareCalls, prepareCallsBeforePast, 'must NOT enter prepareMint 1ms past LATE_PAYMENT_MS');

        await (gw as any).pollQuote(exactBoundary);
        assert.equal(exactBoundary.state, 'PAID', 'EXPIRED order at exact LATE_PAYMENT_MS (===) must still settle');
        assert.equal(prepareCalls, prepareCallsBeforePast + 1);
      } finally {
        Date.now = origDateNow;
      }

      // 4. W3-79 P1-5: failed createMintQuoteBolt11() must roll back quoteCreatedAt slot; then exact maxQuotesPerMin=2 enforces cap.
      const qOrders = Array.from({ length: 4 }, () => {
        const o = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
        p1Ledger.data.orders.push(o);
        return o;
      });
      p1Ledger.save();

      failCreateQuoteCount = 3;
      for (let i = 0; i < 3; i++) {
        await assert.rejects(() => gw.ensureQuote(qOrders[0]!.id), /transient mint 503/);
      }
      // After 3 transient failures, BOTH slots (maxQuotesPerMin=2) must still be available!
      await gw.ensureQuote(qOrders[0]!.id);
      await gw.ensureQuote(qOrders[1]!.id);
      assert.equal(createQuoteCalls, 2);
      // 3rd distinct order within window must hit exact cap (>= maxQuotesPerMin, not >).
      await assert.rejects(() => gw.ensureQuote(qOrders[2]!.id), (err) => err instanceof QuoteRateLimitError);
      assert.equal(createQuoteCalls, 2);
    } finally {
      gw.close();
    }

    // 5. Non-finite maxQuotesPerMin (Infinity) must fall back to default cap (15), never disabling rate limit.
    const infLedger = new Ledger(path.join(dir, 'inf-ledger.json'));
    const infOrders = Array.from({ length: 16 }, () => {
      const o = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
      infLedger.data.orders.push(o);
      return o;
    });
    infLedger.save();
    const gwInf = await Gateway.open(infLedger, 'https://mint.example', new Uint8Array(32), {
      createWallet: () => mockWallet,
      maxQuotesPerMin: Number.POSITIVE_INFINITY,
    });
    try {
      for (let i = 0; i < 15; i++) {
        await gwInf.ensureQuote(infOrders[i]!.id);
      }
      await assert.rejects(() => gwInf.ensureQuote(infOrders[15]!.id), (err) => err instanceof QuoteRateLimitError);
    } finally {
      gwInf.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W10 edge 3: epay rejects raw and URL-encoded NUL/CR/LF/&/= delimiter smuggling and fails closed over HTTP', async () => {
  const key = 'epay-w10-secret';
  const badParams: Params[] = [
    { name: 'item\0evil', money: '1.00' },
    { name: 'item\revil', money: '1.00' },
    { name: 'item\nevil', money: '1.00' },
    { 'bad\0key': '1' },
    { 'bad\rkey': '1' },
    { 'bad\nkey': '1' },
  ];
  for (const p of badParams) {
    assert.throws(() => signingString(p), /delimiter|NUL|CR|LF/i);
    assert.throws(() => sign(p, key), /delimiter|NUL|CR|LF/i);
    const rawStr = Object.keys(p)
      .sort()
      .map((k) => `${k}=${p[k]}`)
      .join('&');
    const rawDigest = createHash('md5').update(rawStr + key).digest('hex');
    assert.equal(verify({ ...p, sign: rawDigest }, key), false, 'verify must fail closed (false, never throw) on control chars');
  }

  // HTTP POST /submit.php with URL-encoded %00, %0d%0a, and %26/%3d must all return 400 (never 500).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w10-epay-'));
  const app = await createGatewayServer({
    env: { EPAY_KEY: key, ADMIN_KEY: 'admin-w10-secret', EPAY_PID: '1001', DATA_DIR: dir, FIAT: 'eur', BTC_PRICE: '100000' },
    gateway: stubGateway(),
    intervals: DISABLED_INTERVALS,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    const payloads = [
      'pid=1001&type=bitcoin&out_trade_no=O-NUL&notify_url=https%3A%2F%2Fm.example%2Fcb&return_url=https%3A%2F%2Fm.example%2Fr&name=ok%00evil&money=5.00&sign=0123456789abcdef0123456789abcdef&sign_type=MD5',
      'pid=1001&type=bitcoin&out_trade_no=O-CRLF&notify_url=https%3A%2F%2Fm.example%2Fcb&return_url=https%3A%2F%2Fm.example%2Fr&name=ok%0d%0aX-Hdr%3A1&money=5.00&sign=0123456789abcdef0123456789abcdef&sign_type=MD5',
      'pid=1001&type=bitcoin&out_trade_no=O-AMP&notify_url=https%3A%2F%2Fm.example%2Fcb&return_url=https%3A%2F%2Fm.example%2Fr&device=web%26money%3D1&name=item&sign=0123456789abcdef0123456789abcdef&sign_type=MD5',
    ];
    for (const body of payloads) {
      const res = await fetch(`${url}/submit.php`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        redirect: 'manual',
      });
      assert.equal(res.status, 400, `smuggled /submit.php payload must return HTTP 400 (got ${res.status})`);
    }
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W10 edge 4: takeQuoteRateSlot expired-sweep & LRU eviction, spoofed X-Forwarded-For immunity, QuoteRateLimitError HTTP 429, ADMIN_KEY whitespace rejection, and CLI trim', async () => {
  // 1. takeQuoteRateSlot sweeps expired IPs before evicting active rate-limited abusers, and refreshes LRU order.
  const hits = new Map<string, number[]>();
  assert.equal(takeQuoteRateSlot(hits, 'abuser', 50_000, 2, 60_000, 3), true);
  assert.equal(takeQuoteRateSlot(hits, 'abuser', 51_000, 2, 60_000, 3), true);
  assert.equal(takeQuoteRateSlot(hits, 'stale-1', 1_000, 2, 60_000, 3), true);
  assert.equal(takeQuoteRateSlot(hits, 'stale-2', 1_000, 2, 60_000, 3), true);
  assert.equal(takeQuoteRateSlot(hits, 'abuser', 55_000, 2, 60_000, 3), false, 'abuser rate-limited at cap');
  // At t=62_000, stale-1 and stale-2 expired (1000 <= 2000) while abuser (50000, 51000) is still active!
  assert.equal(takeQuoteRateSlot(hits, 'new-ip', 62_000, 2, 60_000, 3), true);
  assert.equal(hits.has('stale-1'), false, 'expired entry stale-1 must be swept');
  assert.equal(hits.has('stale-2'), false, 'expired entry stale-2 must be swept');
  assert.equal(hits.has('abuser'), true, 'active rate-limited abuser must NOT be evicted');
  assert.equal(takeQuoteRateSlot(hits, 'abuser', 62_000, 2, 60_000, 3), false, 'abuser must remain rate-limited');

  // Even with all 3 active (none expired), LRU refresh keeps recently active ip-a while evicting least-recent ip-b.
  const lruHits = new Map<string, number[]>();
  assert.equal(takeQuoteRateSlot(lruHits, 'ip-a', 1_000, 2, 60_000, 3), true);
  assert.equal(takeQuoteRateSlot(lruHits, 'ip-b', 1_100, 2, 60_000, 3), true);
  assert.equal(takeQuoteRateSlot(lruHits, 'ip-c', 1_200, 2, 60_000, 3), true);
  assert.equal(takeQuoteRateSlot(lruHits, 'ip-a', 1_300, 2, 60_000, 3), true); // refreshes ip-a to MRU
  assert.equal(takeQuoteRateSlot(lruHits, 'ip-d', 1_400, 2, 60_000, 3), true); // must evict ip-b, NOT ip-a
  assert.equal(lruHits.has('ip-b'), false, 'least-recently-used ip-b must be evicted');
  assert.equal(lruHits.has('ip-a'), true, 'refreshed ip-a must stay tracked');
  assert.equal(takeQuoteRateSlot(lruHits, 'ip-a', 1_500, 2, 60_000, 3), false, 'ip-a must stay capped at 2');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w10-http-'));
  try {
    // 2. Spoofed X-Forwarded-For & CF-Connecting-IP cannot bypass QUOTE_RATE_PER_MIN when TRUST_PROXY is off.
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const orders = Array.from({ length: 4 }, () => {
      const o = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
      ledger.data.orders.push(o);
      return o;
    });
    ledger.save();

    let throwGlobalLimit = false;
    const app = await createGatewayServer({
      env: {
        EPAY_KEY: 'epay-w10-k',
        ADMIN_KEY: 'admin-w10-k',
        DATA_DIR: dir,
        FIAT: 'eur',
        BTC_PRICE: '100000',
        QUOTE_RATE_PER_MIN: '2',
      },
      ledger,
      gateway: stubGateway({
        mintReady: true,
        ensureQuote: async (id) => {
          if (throwGlobalLimit) throw new QuoteRateLimitError();
          const o = ledger.order(id)!;
          if (!o.quote) {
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
      const r1 = await fetch(`${url}/api/order/${orders[0]!.id}/invoice`, {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.1', 'cf-connecting-ip': '198.51.100.1' },
      });
      assert.equal(r1.status, 200);
      const r2 = await fetch(`${url}/api/order/${orders[1]!.id}/invoice`, {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.2', 'cf-connecting-ip': '198.51.100.2' },
      });
      assert.equal(r2.status, 200);
      // 3rd request rotating both spoofed headers must STILL return 429 (same direct remote IP).
      const r3 = await fetch(`${url}/api/order/${orders[2]!.id}/invoice`, {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.3', 'cf-connecting-ip': '198.51.100.3' },
      });
      assert.equal(r3.status, 429, 'rotating X-Forwarded-For/CF-Connecting-IP must NOT bypass QUOTE_RATE_PER_MIN');

      // 3. /admin rejects whitespace-only header, wrong-length header, and ?key= query auth.
      assert.equal((await fetch(`${url}/admin`, { headers: { 'x-admin-key': '   ' } })).status, 403);
      assert.equal((await fetch(`${url}/admin`, { headers: { 'x-admin-key': 'short' } })).status, 403);
      assert.equal((await fetch(`${url}/admin?key=admin-w10-k`, { headers: { 'x-admin-key': 'admin-w10-k' } })).status, 403);
      assert.equal((await fetch(`${url}/admin`, { headers: { 'x-admin-key': 'admin-w10-k' } })).status, 200);
    } finally {
      await app.close();
    }

    // 4. Gateway QuoteRateLimitError maps strictly to HTTP 429 (not 503 or 400) even when per-IP quota is open.
    const appGlobal = await createGatewayServer({
      env: {
        EPAY_KEY: 'epay-w10-g',
        ADMIN_KEY: 'admin-w10-g',
        DATA_DIR: path.join(dir, 'global'),
        FIAT: 'eur',
        BTC_PRICE: '100000',
        QUOTE_RATE_PER_MIN: '10',
      },
      gateway: stubGateway({
        mintReady: true,
        ensureQuote: async () => {
          throw new QuoteRateLimitError();
        },
      }),
      intervals: DISABLED_INTERVALS,
    });
    const gOrder = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 1_800_000 });
    appGlobal.ledger.data.orders.push(gOrder);
    appGlobal.ledger.save();
    const { url: gUrl } = await appGlobal.listen(0, '127.0.0.1');
    try {
      const r = await fetch(`${gUrl}/api/order/${gOrder.id}/invoice`, { method: 'POST' });
      assert.equal(r.status, 429, 'QuoteRateLimitError from Gateway.ensureQuote must map to HTTP 429');
    } finally {
      await appGlobal.close();
    }

    // 5. Whitespace-only ADMIN_KEY must be rejected at startup (even in non-production) & padded EPAY_KEY collision rejected.
    await assert.rejects(
      () =>
        createGatewayServer({
          env: { EPAY_KEY: 'epay-ws', ADMIN_KEY: '   \t ', DATA_DIR: path.join(dir, 'ws1') },
          gateway: stubGateway(),
          intervals: DISABLED_INTERVALS,
        }),
      /whitespace/i,
    );
    await assert.rejects(
      () =>
        createGatewayServer({
          env: { NODE_ENV: 'production', EPAY_KEY: 'epay-ws', ADMIN_KEY: '   ', DATA_DIR: path.join(dir, 'ws2') },
          gateway: stubGateway(),
          intervals: DISABLED_INTERVALS,
        }),
      /ADMIN_KEY/,
    );
    await assert.rejects(
      () =>
        createGatewayServer({
          env: { EPAY_KEY: '  same-key  ', ADMIN_KEY: 'same-key', DATA_DIR: path.join(dir, 'ws3') },
          gateway: stubGateway(),
          intervals: DISABLED_INTERVALS,
        }),
      /distinct/i,
    );

    // 6. src/cli.ts rejects whitespace-only ADMIN_KEY and never falls back to EPAY_KEY.
    const cliPath = path.resolve(import.meta.dirname, '../src/cli.ts');
    const cliRes = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cliPath, 'balance'], {
        env: { ...process.env, ADMIN_KEY: '   \t  ', EPAY_KEY: 'epay-fallback-attempt', GATEWAY: 'http://127.0.0.1:1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('exit', (code) => resolve({ code, stderr }));
    });
    assert.equal(cliRes.code, 1, 'cli.ts must exit 1 on whitespace-only ADMIN_KEY');
    assert.match(cliRes.stderr, /usage: ADMIN_KEY=/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W10 edge 5: static file handler leaks zero FDs across HEAD/GET/FIFO and /llms.txt blocks symlink escape & FIFO (W3-79 P1-3)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w10-static-'));
  const webDir = path.join(dir, 'web');
  const dataDir = path.join(dir, 'data');
  const outsideSecret = path.join(dir, 'secret.txt');
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'ok.txt'), 'static-ok-payload\n');
  fs.writeFileSync(outsideSecret, 'TOP-SECRET-OUTSIDE-WEBROOT\n');
  fs.symlinkSync(outsideSecret, path.join(webDir, 'llms.txt'));
  execFileSync('mkfifo', [path.join(webDir, 'pipe.txt')]);

  const app = await createGatewayServer({
    env: { EPAY_KEY: 'epay-w10-st', ADMIN_KEY: 'admin-w10-st', DATA_DIR: dataDir },
    gateway: stubGateway(),
    intervals: DISABLED_INTERVALS,
    webRoot: webDir,
  });
  const { url } = await app.listen(0, '127.0.0.1');
  try {
    // 1. W3-79 P1-3: /llms.txt symlink pointing outside webRoot must return 404 and never leak target content.
    const symLlms = await fetch(`${url}/llms.txt`);
    assert.equal(symLlms.status, 404, '/llms.txt symlink escaping webRoot must return 404');
    assert.equal((await symLlms.text()).includes('TOP-SECRET'), false);

    // 2. /llms.txt as FIFO must return 404 without stalling.
    fs.unlinkSync(path.join(webDir, 'llms.txt'));
    execFileSync('mkfifo', [path.join(webDir, 'llms.txt')]);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1_500);
    try {
      const fifoLlms = await fetch(`${url}/llms.txt`, { signal: ctrl.signal });
      assert.equal(fifoLlms.status, 404, '/llms.txt FIFO must return 404 without stalling');
    } finally {
      clearTimeout(timer);
    }

    // 3. Regular /llms.txt works normally.
    fs.unlinkSync(path.join(webDir, 'llms.txt'));
    fs.writeFileSync(path.join(webDir, 'llms.txt'), '# Sats4Tokens\n');
    const okLlms = await fetch(`${url}/llms.txt`);
    assert.equal(okLlms.status, 200);
    assert.equal(await okLlms.text(), '# Sats4Tokens\n');

    // 4. Repeated HEAD/GET/FIFO static requests must not leak file descriptors.
    // Warm up connection pool first so socket FDs are settled.
    assert.equal((await fetch(`${url}/ok.txt`, { method: 'HEAD' })).status, 200);
    const fdsBefore = countOpenFds();
    for (let i = 0; i < 30; i++) {
      const rHead = await fetch(`${url}/ok.txt`, { method: 'HEAD' });
      assert.equal(rHead.status, 200);
      const rFifo = await fetch(`${url}/pipe.txt`);
      assert.equal(rFifo.status, 404);
    }
    const fdsAfter = countOpenFds();
    if (fdsBefore !== null && fdsAfter !== null) {
      assert.ok(
        fdsAfter - fdsBefore < 10,
        `static handler leaked FDs across 30 HEAD + 30 FIFO requests (before=${fdsBefore}, after=${fdsAfter})`,
      );
    }
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W10 edge 6: pricing-geo handles -Infinity, +Infinity, NaN, undefined, 0, and -0 safely without crashing or leaking NaN/Infinity', () => {
  // 1. satsCeilExact non-finite & zero/negative boundaries.
  assert.equal(satsCeilExact(Number.NaN, 96_000), 0);
  assert.equal(satsCeilExact(Number.POSITIVE_INFINITY, 96_000), 0);
  assert.equal(satsCeilExact(Number.NEGATIVE_INFINITY, 96_000), 0);
  assert.equal(satsCeilExact(10, 0), 0);
  assert.equal(satsCeilExact(10, -100), 0);
  assert.equal(satsCeilExact(10, Number.NEGATIVE_INFINITY), 0);
  assert.equal(satsCeilExact(10, Number.NaN), 0);
  assert.equal(satsCeilExact(0, 96_000), 0);
  assert.equal(satsCeilExact(-0, 96_000), 0);
  assert.equal(satsCeilExact(1, 100_000), 1000);

  // 2. Renderers handle -Infinity / +Infinity / NaN / undefined / 0 / -0 across all SSR outputs.
  const base = buildPricingDataset();
  const sampleTok = base.rows.find((r) => r.pricingUnit === 'per_1m_tokens')!;
  const sampleImg = base.rows.find((r) => r.pricingUnit === 'per_call')!;
  const poisonedTok = {
    ...sampleTok,
    model: 'poison-neg-inf-model',
    officialInputUsdPer1M: Number.NEGATIVE_INFINITY,
    officialCacheReadUsdPer1M: Number.NaN,
    officialOutputUsdPer1M: Number.POSITIVE_INFINITY,
    s4tInputUsdPer1M: Number.NEGATIVE_INFINITY,
    s4tCacheReadUsdPer1M: undefined as unknown as number,
    s4tCacheReadSatsPer1M: Number.NEGATIVE_INFINITY,
    s4tOutputUsdPer1M: Number.NaN,
    s4tInputSatsPer1M: Number.NEGATIVE_INFINITY,
    s4tOutputSatsPer1M: Number.POSITIVE_INFINITY,
    example1mIn200kOutUsd: Number.NEGATIVE_INFINITY,
    example1mIn200kOutSats: Number.NaN,
    discountVsListPct: Number.NEGATIVE_INFINITY,
  };
  const zeroTok = {
    ...sampleTok,
    model: 'zero-price-model',
    officialInputUsdPer1M: 0,
    officialCacheReadUsdPer1M: -0,
    officialOutputUsdPer1M: 0,
    s4tInputUsdPer1M: -0,
    s4tCacheReadUsdPer1M: 0,
    s4tCacheReadSatsPer1M: -0,
    s4tOutputUsdPer1M: 0,
    s4tInputSatsPer1M: -0,
    s4tOutputSatsPer1M: 0,
    example1mIn200kOutUsd: -0,
    example1mIn200kOutSats: -0,
    discountVsListPct: 0,
  };
  const poisonedImg = {
    ...sampleImg,
    model: 'poison-img-model',
    s4tPerCallUsd: Number.NEGATIVE_INFINITY,
    s4tPerCallSats: Number.NaN,
  };

  // All-poisoned dataset with poisoned workedExample fallback & btcUsd=0.
  const allPoisoned = {
    ...base,
    referenceSnapshot: { ...base.referenceSnapshot, btcUsd: 0 },
    workedExample: {
      ...base.workedExample,
      model: 'poison-neg-inf-model',
      s4tUsd: Number.NEGATIVE_INFINITY,
      s4tSats: Number.NaN,
      officialListUsd: Number.POSITIVE_INFINITY,
    },
    rows: [poisonedTok, poisonedImg],
  };

  const outputs: Array<[string, string]> = [
    ['renderPricingPageHtml(allPoisoned)', renderPricingPageHtml(allPoisoned)],
    ['renderPricingFallbackFragment(allPoisoned)', renderPricingFallbackFragment(allPoisoned)],
    ['renderWorkedExampleRows(allPoisoned)', renderWorkedExampleRows(allPoisoned)],
    ['renderCalculatorRowsFallback(allPoisoned)', renderCalculatorRowsFallback(allPoisoned)],
    ['renderBuyCompareFallback(allPoisoned).noteHtml', renderBuyCompareFallback(allPoisoned).noteHtml],
    ['renderBuyCompareFallback(allPoisoned).tbodyHtml', renderBuyCompareFallback(allPoisoned).tbodyHtml],
  ];

  for (const [label, html] of outputs) {
    assert.equal(html.includes('NaN'), false, `${label} must never render NaN`);
    assert.equal(html.includes('Infinity'), false, `${label} must never render Infinity/-Infinity`);
    assert.equal(html.includes('undefined'), false, `${label} must never render undefined`);
    assert.equal(html.includes('-0 sat'), false, `${label} must never render -0 sat`);
  }
  assert.ok(
    renderCalculatorRowsFallback(allPoisoned).includes('<td class="cached">N/A</td>'),
    'calculator fallback must render N/A when s4tCacheReadUsdPer1M is undefined/non-finite',
  );

  // Zero-priced finite row must render $0.0000 and 0 sat (never misclassified as missing '—' or '-0 sat').
  const zeroDs = { ...base, rows: [zeroTok] };
  const zeroHtml = renderPricingPageHtml(zeroDs);
  assert.ok(zeroHtml.includes('$0.0000'), 'finite 0 USD must render as $0.0000');
  assert.ok(zeroHtml.includes('0 sat'), 'finite 0 sats must render as 0 sat');
  assert.ok(zeroHtml.includes('At official list (0%)'), 'finite 0 discount must render 0% label');
  assert.equal(zeroHtml.includes('-0 sat'), false, '-0 must normalize to 0 sat');
  assert.equal(zeroHtml.includes('$-0'), false, '-0 must normalize to $0');
});

test('W3-91 A1: ensureQuote rolls back strictly by unique slot identity in same-millisecond concurrent calls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w391-a1-'));
  const origDateNow = Date.now;
  const fixedNow = 1_700_000_000_000;
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const mk = () => {
      const o = makeKeyOrder('5', { fiat: 'eur', btcPrice: 100_000, now: fixedNow, ttlMs: 1_800_000 });
      ledger.data.orders.push(o);
      return o;
    };
    const o1 = mk();
    const o2 = mk();
    const o3 = mk();
    const o4 = mk();
    const o5 = mk();
    ledger.save();

    const failIds = new Set<string>([o2.id, o3.id]);
    const capturedSlots = new Map<string, { ts: number }>();
    let gwRef: Gateway | undefined;
    let injectConcurrentSlotForOrder: string | undefined;
    let injectedSlot: { ts: number } | undefined;
    let seq = 0;

    const mockWallet = {
      loadMint: async () => {},
      getMintInfo: () => validMintInfo(),
      createMintQuoteBolt11: async (amount: number, desc: string) => {
        const orderId = desc.replace(/^order\s+/, '');
        const slots = (gwRef as any).quoteCreatedAt as Array<{ ts: number }>;
        capturedSlots.set(orderId, slots[slots.length - 1]!);
        await new Promise((r) => setTimeout(r, 5));
        if (injectConcurrentSlotForOrder === orderId) {
          injectedSlot = { ts: fixedNow };
          slots.push(injectedSlot);
        }
        if (failIds.has(orderId)) throw new Error(`mint failed for ${orderId}`);
        const id = `q-a1-${++seq}`;
        return { quote: id, request: `lnbcrt${amount}n1${id}` };
      },
      on: { mintQuoteUpdates: async () => () => {} },
    } as unknown as Wallet;

    Date.now = () => fixedNow;
    const gw = await Gateway.open(ledger, 'https://mint.example', new Uint8Array(32), {
      createWallet: () => mockWallet,
      maxQuotesPerMin: 2,
    });
    gwRef = gw;
    try {
      // 1. Concurrent same-ms calls where o1 succeeds and o2 rejects: ONLY o2's slot is removed, o1's exact slot stays.
      const [r1, r2] = await Promise.allSettled([gw.ensureQuote(o1.id), gw.ensureQuote(o2.id)]);
      assert.equal(r1.status, 'fulfilled');
      assert.equal(r2.status, 'rejected');
      const slotsAfter12 = (gw as any).quoteCreatedAt as Array<{ ts: number }>;
      assert.equal(slotsAfter12.length, 1, 'only the succeeding quote slot must remain');
      assert.strictEqual(slotsAfter12[0], capturedSlots.get(o1.id), 'must preserve exact slot object of o1');
      assert.notStrictEqual(slotsAfter12[0], capturedSlots.get(o2.id), 'o2 failed slot must be removed');
      assert.ok(o1.quote?.id);
      assert.equal(o2.quote, undefined);

      // 2. Concurrent same-ms calls where o3 rejects and o4 succeeds: ONLY o3's slot is removed, o4 takes the 2nd slot.
      const [r3, r4] = await Promise.allSettled([gw.ensureQuote(o3.id), gw.ensureQuote(o4.id)]);
      assert.equal(r3.status, 'rejected');
      assert.equal(r4.status, 'fulfilled');
      const slotsAfter34 = (gw as any).quoteCreatedAt as Array<{ ts: number }>;
      assert.equal(slotsAfter34.length, 2, 'exactly o1 and o4 slots must remain');
      assert.strictEqual(slotsAfter34[0], capturedSlots.get(o1.id));
      assert.strictEqual(slotsAfter34[1], capturedSlots.get(o4.id));

      // 3. Capacity is now full (2/2): o5 must hit QuoteRateLimitError.
      await assert.rejects(() => gw.ensureQuote(o5.id), (err) => err instanceof QuoteRateLimitError);

      // 4. Direct Astra W3-91 A1 interleaving PoC: slotA pushed at fixedNow, concurrent slotB pushed at SAME fixedNow
      //    while slotA's createMintQuoteBolt11 awaits, then slotA rejects -> MUST remove slotA (index 0), NOT slotB (index 1)!
      ((gw as any).quoteCreatedAt as Array<{ ts: number }>).length = 0;
      const oInterleave = mk();
      ledger.save();
      failIds.add(oInterleave.id);
      injectConcurrentSlotForOrder = oInterleave.id;
      await assert.rejects(() => gw.ensureQuote(oInterleave.id), /mint failed/);
      const slotsAfterInterleave = (gw as any).quoteCreatedAt as Array<{ ts: number }>;
      assert.equal(slotsAfterInterleave.length, 1, 'interleaved rollback must remove exactly 1 slot');
      assert.strictEqual(
        slotsAfterInterleave[0],
        injectedSlot,
        'rollback must remove failed call own slot by identity, preserving concurrent same-ms slotB',
      );
      assert.notStrictEqual(slotsAfterInterleave[0], capturedSlots.get(oInterleave.id));
    } finally {
      gw.close();
    }
  } finally {
    Date.now = origDateNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-91 A4: reclaimStaleLock sweeps orphan regular .stale.* markers while skipping symlinks and fresh live-PID markers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-w391-a4-'));
  const lockPath = path.join(dir, 'ledger.json.lock');
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
  try {
    const staleRaw = JSON.stringify({ pid: 999_999_993, token: 'dead-a4-token', acquiredAt: Date.now() - 60_000 }) + '\n';
    fs.writeFileSync(lockPath, staleRaw, { mode: 0o600 });
    const staleStat = fs.statSync(lockPath);

    const orphanDead = `${lockPath}.stale.999999994.deadbeef`;
    fs.writeFileSync(orphanDead, staleRaw, { mode: 0o600 });

    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'untouched\n');
    const orphanSymlink = `${lockPath}.stale.999999995.cafe1234`;
    fs.symlinkSync(victim, orphanSymlink);

    const freshLiveMarker = `${lockPath}.stale.${sleeper.pid}.live1234`;
    fs.writeFileSync(freshLiveMarker, staleRaw, { mode: 0o600 });

    assert.equal(reclaimStaleLock(lockPath, staleRaw, staleStat), true);
    assert.equal(fs.existsSync(lockPath), false, 'reclaimed stale lock must be removed');
    assert.equal(fs.existsSync(orphanDead), false, 'orphan dead-PID regular .stale.* marker must be swept');
    assert.equal(fs.lstatSync(orphanSymlink).isSymbolicLink(), true, 'symlink .stale.* entry must never be unlinked or followed');
    assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched\n', 'symlink target must remain intact');
    assert.equal(fs.existsSync(freshLiveMarker), true, 'fresh .stale.* marker for a live external PID must not be touched');
  } finally {
    sleeper.kill('SIGKILL');
    await new Promise<void>((r) => sleeper.once('exit', () => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W3-91 A5: takeQuoteRateSlot maintains deterministic LRU order across allowed/capped hits, enforces maxTracked, and ignores limit<=0 without polluting map', () => {
  const hits = new Map<string, number[]>();
  assert.equal(takeQuoteRateSlot(hits, 'k1', 1_000, 1, 60_000, 3), true);
  assert.equal(takeQuoteRateSlot(hits, 'k2', 1_100, 1, 60_000, 3), true);
  assert.equal(takeQuoteRateSlot(hits, 'k3', 1_200, 1, 60_000, 3), true);
  assert.deepEqual([...hits.keys()], ['k1', 'k2', 'k3']);

  // Capped hit on k1 promotes k1 to MRU tail -> order becomes [k2, k3, k1].
  assert.equal(takeQuoteRateSlot(hits, 'k1', 1_300, 1, 60_000, 3), false);
  assert.deepEqual([...hits.keys()], ['k2', 'k3', 'k1']);

  // New key k4 must deterministically evict LRU head (k2), leaving [k3, k1, k4].
  assert.equal(takeQuoteRateSlot(hits, 'k4', 1_400, 1, 60_000, 3), true);
  assert.deepEqual([...hits.keys()], ['k3', 'k1', 'k4']);
  assert.equal(takeQuoteRateSlot(hits, 'k1', 1_450, 1, 60_000, 3), false, 'k1 remains tracked and capped');

  // If map starts over capacity (size > maxTracked), inserting a new key trims strictly down to maxTracked.
  assert.equal(takeQuoteRateSlot(hits, 'k5', 1_500, 1, 60_000, 2), true);
  assert.equal(hits.size, 2, 'size must never exceed maxTracked after eviction');
  assert.deepEqual([...hits.keys()], ['k1', 'k5']);

  // limit <= 0 must reject without adding junk empty buckets to the map.
  const zeroHits = new Map<string, number[]>();
  assert.equal(takeQuoteRateSlot(zeroHits, 'ghost', 2_000, 0, 60_000, 3), false);
  assert.equal(zeroHits.size, 0, 'limit<=0 must not insert empty entry into map');
});
