// High-kill-rate behavioral regression tests for Wave 3 mutation testing across
// chain, gateway, keyshop, nwc, and gateway-server financial/security invariants.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Amount, getEncodedToken, type Wallet } from '@cashu/cashu-ts';
import { Scanner, type Rail } from '../src/chain.ts';
import { Gateway } from '../src/gateway.ts';
import { createGatewayServer } from '../src/gateway-server.ts';
import { KeyShop } from '../src/keyshop.ts';
import { Ledger, makeKeyOrder, makeTopupOrder } from '../src/ledger.ts';
import { assertPublicRelayHost, isPrivateOrReservedIp } from '../src/nwc.ts';

const TRON_RAIL: Rail = {
  id: 'tron-usdt',
  net: 'tron',
  netName: 'Tron (TRC-20)',
  kind: 'tron',
  token: 'USDT',
  contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
  decimals: 6,
  address: 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL',
  rpc: 'https://api.trongrid.test',
  confirmations: 19,
  blockTimeS: 3,
  maxRange: 0,
  explorer: 'https://tronscan.org/#/transaction/',
};

// Kills S1: Tron pagination must not stop early when page tail lands on exact minTs.
test('mutation killer S1: Tron scanner keeps paging when page tail equals exact minTs', async () => {
  const minTs = 1_700_000_000_000;
  let pages = 0;
  const scanner = new Scanner(TRON_RAIL, async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/transactions/trc20')) {
      pages++;
      if (!u.includes('fingerprint=')) {
        return Response.json({
          success: true,
          data: [
            { transaction_id: 'tx_newer', type: 'Transfer', to: TRON_RAIL.address, token_info: { address: TRON_RAIL.contract }, value: '1', block_timestamp: minTs + 500 },
            { transaction_id: 'tx_boundary_1', type: 'Transfer', to: TRON_RAIL.address, token_info: { address: TRON_RAIL.contract }, value: '1', block_timestamp: minTs },
          ],
          meta: { fingerprint: 'cur_same_ms' },
        });
      }
      return Response.json({
        success: true,
        data: [
          { transaction_id: 'tx_boundary_real', type: 'Transfer', to: TRON_RAIL.address, token_info: { address: TRON_RAIL.contract }, value: '5000000', block_timestamp: minTs },
          { transaction_id: 'tx_older', type: 'Transfer', to: TRON_RAIL.address, token_info: { address: TRON_RAIL.contract }, value: '9000000', block_timestamp: minTs - 1 },
        ],
        meta: { fingerprint: 'cur_should_stop' },
      });
    }
    if (u.includes('/wallet/getblock')) {
      return Response.json({ block_header: { raw_data: { number: 5000 } } });
    }
    if (u.includes('/wallet/gettransactioninfobyid')) {
      return Response.json({ blockNumber: 4980, receipt: { result: 'SUCCESS' } });
    }
    throw new Error(`unexpected URL ${u}`);
  });

  const got = await scanner.scan(minTs, {}, new Set());
  assert.equal(pages, 2, 'must fetch next page when last item timestamp === minTs');
  const real = got.find((t) => t.tx === 'tx_boundary_real');
  assert.ok(real, 'same-millisecond transfer on page 2 must be discovered');
  assert.equal(real.units, 5_000_000n);
});

// Kills S2: Tron scanner must sustain full TRON_MAX_PAGES=20 depth under dust spam and cap runaway cursors.
test('mutation killer S2: Tron scanner pages past 15 dust pages to find real payment and caps at 20 pages', async () => {
  const minTs = 1_700_000_000_000;
  const totalItems = 3001; // 15 full pages of dust + real payment on page 16
  const desc = Array.from({ length: totalItems }, (_, idx) => {
    const rev = totalItems - 1 - idx;
    return {
      transaction_id: rev === 0 ? 'tx_deep_real' : `tx_dust_${rev}`,
      type: 'Transfer',
      to: TRON_RAIL.address,
      token_info: { address: TRON_RAIL.contract },
      value: rev === 0 ? '12000000' : '1',
      block_timestamp: minTs + rev,
    };
  });

  const scanner = new Scanner(TRON_RAIL, async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/transactions/trc20')) {
      const fp = Number(new URL(u).searchParams.get('fingerprint') || '0');
      const slice = desc.slice(fp, fp + 200);
      const next = fp + 200 < desc.length ? String(fp + 200) : '';
      return Response.json({ success: true, data: slice, meta: { fingerprint: next } });
    }
    if (u.includes('/wallet/getblock')) {
      return Response.json({ block_header: { raw_data: { number: 3000 } } });
    }
    if (u.includes('/wallet/gettransactioninfobyid')) {
      return Response.json({ blockNumber: 2900, receipt: { result: 'SUCCESS' } });
    }
    throw new Error(`unexpected URL ${u}`);
  });

  const got = await scanner.scan(minTs, {}, new Set());
  const deep = got.find((t) => t.tx === 'tx_deep_real');
  assert.ok(deep, 'real payment on page 16 (behind 3,000 dust transfers) must be visible');
  assert.equal(deep.units, 12_000_000n);

  let runawayPages = 0;
  const cappedScanner = new Scanner(TRON_RAIL, async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/transactions/trc20')) {
      runawayPages++;
      return Response.json({
        success: true,
        data: [{ transaction_id: `tx_r_${runawayPages}`, type: 'Transfer', to: TRON_RAIL.address, token_info: { address: TRON_RAIL.contract }, value: '1', block_timestamp: minTs + 100 }],
        meta: { fingerprint: `next_${runawayPages}` },
      });
    }
    if (u.includes('/wallet/getblock')) {
      return Response.json({ block_header: { raw_data: { number: 3000 } } });
    }
    return Response.json({ blockNumber: 2900, receipt: { result: 'SUCCESS' } });
  });
  await cappedScanner.scan(minTs, {}, new Set());
  assert.equal(runawayPages, 20, 'Tron pagination must hard-stop at TRON_MAX_PAGES=20');
});

// Kills S3: Cashu swap must reject negative and non-finite mint swap fees before write-ahead or swap.
test('mutation killer S3: Cashu swap rejects negative and non-finite mint swap fee', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-mut-s3-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const order = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    ledger.data.orders.push(order);
    const fakeMint = 'https://mint.mut.test';
    const tokenAmount = order.sats;
    let reportedFee = -50;
    let swapCalls = 0;

    const fakeWallet = {
      loadMint: async () => {},
      getMintInfo: () => ({
        isSupported: (n: number) =>
          n === 4 ? { disabled: false, params: [{ method: 'bolt11', unit: 'sat' }] } : { supported: true },
      }),
      decodeToken: () => ({
        mint: fakeMint,
        unit: 'sat',
        proofs: [{ id: '009a1f293253e41e', amount: Amount.from(tokenAmount), secret: 'neg-fee', C: '02' + 'ab'.repeat(32) }],
      }),
      checkProofsStates: async () => [{ state: 'UNSPENT' }],
      ops: {
        receive: () => ({
          asDeterministic: () => ({
            prepare: async () => ({
              keepOutputs: [{ blindedMessage: { id: '009a1f293253e41e' } }],
              fees: { toNumber: () => reportedFee },
            }),
          }),
        }),
      },
      completeSwap: async () => {
        swapCalls++;
        return { keep: [] };
      },
    } as unknown as Wallet;

    const gw = await Gateway.open(ledger, fakeMint, new Uint8Array(32), { createWallet: () => fakeWallet });
    const tok = getEncodedToken({
      mint: fakeMint,
      unit: 'sat',
      proofs: [{ id: '009a1f293253e41e', amount: Amount.from(tokenAmount), secret: 'neg-fee', C: '02' + 'ab'.repeat(32) }],
    });

    for (const badFee of [-50, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      reportedFee = badFee;
      await assert.rejects(() => gw.payWithToken(order.id, tok), /invalid mint swap fee/);
      assert.equal(order.state, 'PENDING');
      assert.equal(order.settle, undefined);
      assert.equal(swapCalls, 0);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Kills S4: saveSettleFinish must roll back ledger.data.proofs.length when ledger.save() throws.
test('mutation killer S4: Gateway rolls back in-memory proofs on finishSettle WAL save failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-mut-s4-'));
  const file = path.join(dir, 'ledger.json');
  try {
    const ledger = new Ledger(file);
    const order = makeKeyOrder('2', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    order.state = 'SETTLING';
    order.quote = { id: 'q_wal', request: 'lnbcrt1qwal' };
    order.settle = { via: 'lightning', keysetId: '00aa', counter: 1, count: 1, startedAt: Date.now() };
    ledger.data.nextCounter = 2;
    ledger.data.orders.push(order);
    ledger.save();

    const proof = { id: '00aa', amount: order.sats, secret: 'wal-proof-1', C: '02' + '11'.repeat(32) };
    const fakeWallet = {
      loadMint: async () => {},
      getMintInfo: () => ({
        isSupported: (n: number) =>
          n === 4 ? { disabled: false, params: [{ method: 'bolt11', unit: 'sat' }] } : { supported: true },
      }),
      restore: async () => ({ proofs: [proof] }),
      checkMintQuoteBolt11: async () => ({ quote: 'q_wal', state: 'ISSUED' }),
      on: { mintQuoteUpdates: async () => () => {} },
    } as unknown as Wallet;

    const gw = await Gateway.open(ledger, 'https://mint.mut.test', new Uint8Array(32), { createWallet: () => fakeWallet });

    const origSave = ledger.save.bind(ledger);
    let failOnce = true;
    ledger.save = () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('ENOSPC finish settle');
      }
      origSave();
    };

    await gw.tick();
    assert.equal(order.state, 'SETTLING');
    assert.equal(order.paid, undefined);
    assert.equal(ledger.data.proofs.length, 0, 'in-memory proofs must roll back on save() failure');
    assert.equal(gw.balance(), 0);

    await gw.tick();
    assert.equal(order.state, 'PAID');
    assert.equal(ledger.data.proofs.length, 1, 'retry must store proofs exactly once, never duplicate');
    assert.equal(gw.balance(), order.sats);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Kills S5: KeyShop.topUp clawback must cap at racedSpend so concurrent manual top-ups are preserved.
test('mutation killer S5: KeyShop.topUp clawback preserves concurrent manual top-up and clamps to remain_quota', async () => {
  const QPU = 500_000;
  const origFetch = globalThis.fetch;
  const db: Record<string, any> = {
    id: 9,
    status: 1,
    remain_quota: 400_000,
    used_quota: 600_000,
    unlimited_quota: false,
    name: 'btc-k',
    group: 'default',
    expired_time: -1,
    model_limits: '',
    allow_ips: '',
  };
  let injectRace = true;
  const putAmounts: number[] = [];

  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (u.pathname === '/api/status') return Response.json({ success: true, data: { quota_per_unit: QPU, price: 1 } });
    if (u.pathname === '/api/token/9' && method === 'GET') return Response.json({ success: true, data: { ...db } });
    if (u.pathname === '/api/token/' && method === 'PUT') {
      if (injectRace) {
        injectRace = false;
        // Concurrent call spends 200k AND an admin manually credits 1,000k before our PUT lands.
        db.used_quota += 200_000;
        db.remain_quota = body.remain_quota + 1_000_000;
      } else {
        db.remain_quota = body.remain_quota;
      }
      putAmounts.push(db.remain_quota);
      return Response.json({ success: true, data: { ...db } });
    }
    throw new Error(`unexpected ${method} ${u.pathname}`);
  }) as typeof fetch;

  try {
    const parent = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: 1000, ttlMs: 60_000 });
    parent.state = 'PAID';
    parent.apiKey = { key: 'sk-' + 'b'.repeat(40), baseUrl: 'https://x/v1', tokenId: 9 };
    const topup = makeTopupOrder(parent, '2', { fiat: 'eur', btcPrice: 100_000, now: 1000, ttlMs: 60_000 });
    const shop = new KeyShop('http://mock.test', '1', 'tok');
    const res = await shop.topUp(topup, () => {});
    // Initial base=1,000k, add=1,000k -> expected post-topup total without manual credit = 2,000k.
    // With 1,000k manual credit preserved, total must be 3,000k (remain=2,200k + used=800k), NOT 2,000k.
    assert.equal(db.used_quota, 800_000);
    assert.equal(db.remain_quota, 2_200_000, 'manual admin top-up must never be wiped by clawback');
    assert.deepEqual(res, { remaining: 4.4 });
    assert.equal(putAmounts.length, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// Kills S6: KeyShop.pool() must accept an exact 100,000-token pool (1,000 full pages) and clamp negative remain_quota.
test('mutation killer S6: KeyShop.pool handles exact 100k token boundary and clamps negative remain_quota', async () => {
  const origFetch = globalThis.fetch;
  try {
    const total = 100_000;
    let pagesRead = 0;
    globalThis.fetch = (async (u: string | URL) => {
      const s = String(u);
      if (s.endsWith('/api/status')) return Response.json({ success: true, data: { quota_per_unit: 500_000, price: 1 } });
      if (s.endsWith('/api/user/self')) return Response.json({ success: true, data: { quota: 100_000 * 500_000 } });
      if (s.includes('/api/token/?p=')) {
        pagesRead++;
        const items = Array.from({ length: 100 }, (_, i) => ({
          unlimited_quota: false,
          status: 1,
          // Negative glitched remain_quota on first row of page 1 must clamp to 0 instead of reducing owed.
          remain_quota: pagesRead === 1 && i === 0 ? -500_000 : 500_000,
        }));
        return Response.json({ success: true, data: { total, items } });
      }
      throw new Error(`unexpected ${s}`);
    }) as typeof fetch;

    const p = await new KeyShop('http://mock.test', '1', 'tok').pool();
    assert.equal(pagesRead, 1000);
    assert.deepEqual(p, { quota: 100_000, owed: 99_999, available: 1 });
  } finally {
    globalThis.fetch = origFetch;
  }
});

// Kills S7: NWC assertPublicRelayHost must fail closed on empty DNS lookup and block extra reserved IPv6/IPv4 ranges.
test('mutation killer S7: NWC rejects empty DNS result, ws:// scheme, NAT64/48, benchmarking, multicast, and TEST-NET IPs', async () => {
  await assert.rejects(
    () => assertPublicRelayHost('wss://empty-dns.example.com/ws', async () => []),
    /non-public relay host/,
  );
  await assert.rejects(
    () => assertPublicRelayHost('ws://relay.example.com/ws', async () => [{ address: '1.1.1.1' }]),
    /non-wss relay/,
  );
  for (const ip of [
    '64:ff9b:1:abcd::1',
    '2001:2::1',
    'ff02::1',
    '192.0.2.1',
    '198.51.100.1',
    '203.0.113.1',
    '100.127.255.255',
    '172.31.255.255',
  ]) {
    assert.equal(isPrivateOrReservedIp(ip), true, `${ip} must be blocked`);
  }
  assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);
  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
});

// Kills S8: CSP connect-src must exclude plaintext non-loopback http:// apiKey.baseUrl while permitting https:// & loopback;
// also locks down fits() POOL_RESERVE + bonus boundary, TRUST_PROXY=1, and custom ENABLED_CURRENCIES.
test('mutation killer S8: CSP blocks non-loopback http:// order baseUrl, fits() honors reserve+bonus, and TRUST_PROXY=1/ENABLED_CURRENCIES work', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-mut-s8-'));
  const origFetch = globalThis.fetch;
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const httpOrder = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    httpOrder.state = 'PAID';
    httpOrder.notify.done = true;
    httpOrder.apiKey = { key: 'sk-' + 'c'.repeat(40), baseUrl: 'http://evil-http.example/v1', tokenId: 1 };
    const httpsOrder = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    httpsOrder.state = 'PAID';
    httpsOrder.notify.done = true;
    httpsOrder.apiKey = { key: 'sk-' + 'd'.repeat(40), baseUrl: 'https://keys.sats4tokens.com/v1', tokenId: 2 };
    const localOrder = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    localOrder.state = 'PAID';
    localOrder.notify.done = true;
    localOrder.apiKey = { key: 'sk-' + 'e'.repeat(40), baseUrl: 'http://127.0.0.1:4000/v1', tokenId: 3 };
    ledger.data.orders.push(httpOrder, httpsOrder, localOrder);

    let availablePool = 20.49; // tier 10 + 5% bonus = 10.5, + POOL_RESERVE 10 = 20.50 required
    const app = await createGatewayServer({
      env: {
        EPAY_KEY: 'k'.repeat(32),
        FIAT: 'eur',
        DATA_DIR: dir,
        POOL_RESERVE: '10',
        ENABLED_CURRENCIES: 'usd',
        TRUST_PROXY: '1',
        FREE_MODELS: 'deepseek-flash',
        FREE_PER_DAY: '1',
      },
      ledger,
      gateway: {
        mintUrl: 'https://m.test',
        mintReady: true,
        balance: () => 0,
        watch: () => {},
        serial: (f) => f(),
        ensureQuote: async () => { throw new Error('unused'); },
        payWithToken: async () => { throw new Error('unused'); },
        withdrawAsToken: async () => { throw new Error('unused'); },
        checkSoon: () => {},
        tick: async () => {},
      },
      shop: {
        url: 'http://10.77.0.2:3000',
        pool: async () => ({ quota: availablePool, owed: 0, available: availablePool }),
        balance: async () => undefined,
        models: async () => [],
        usage: async () => ({ used: 0, remaining: 0, calls: [], totalCalls: 0 }),
        createKey: async () => { throw new Error('unused'); },
        topUp: async () => undefined,
        remaining: async () => 1,
        freeToken: async () => ({ id: 1, key: 'sk-free-mut' }),
        resetFreeToken: async () => ({ status: 1 }),
        recentCalls: async () => [],
      },
      btcPrice: async () => 100_000,
      usdPerFiat: async () => 1.1,
      accountRate: async () => 1,
      intervals: { gwTickMs: 0, notifyMs: 0, bitcoinScanMs: 0, stableTickMs: 0, autoTopupMs: 0, funnelFlushMs: 0, poolCheckMs: 0 },
    });
    const { url } = await app.listen(0, '127.0.0.1');
    try {
      const home = await origFetch(`${url}/`);
      const csp = home.headers.get('content-security-policy') ?? '';
      assert.equal(csp.includes('evil-http.example'), false, 'plaintext non-loopback http:// origin must be excluded from CSP');
      assert.ok(csp.includes('https://keys.sats4tokens.com'), 'https:// order baseUrl must be allowed in CSP');
      assert.ok(csp.includes('http://127.0.0.1:4000'), 'loopback http:// order baseUrl must be allowed in CSP');

      // ENABLED_CURRENCIES='usd' allows usd and rejects unlisted currencies like gbp and jpy
      assert.equal((await origFetch(`${url}/api/shop?currency=usd`)).status, 200);
      assert.equal((await origFetch(`${url}/api/shop?currency=gbp`)).status, 400);
      assert.equal((await origFetch(`${url}/api/shop?currency=jpy`)).status, 400);

      // fits(): tier 10 + 5% bonus (10.50) + POOL_RESERVE (10.00) = 20.50 exact boundary
      const denyBuy = await origFetch(`${url}/api/buy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ money: '10', currency: 'eur' }),
      });
      assert.equal(denyBuy.status, 503);

      availablePool = 20.5;
      const allowBuy = await origFetch(`${url}/api/buy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ money: '10', currency: 'usd' }),
      });
      assert.equal(allowBuy.status, 200);

      // TRUST_PROXY=1 honors distinct cf-connecting-ip and x-forwarded-for client IPs
      globalThis.fetch = (async (target: string | URL, init?: RequestInit) => {
        if (String(target).startsWith('http://10.77.0.2:3000/v1/chat/completions')) {
          return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return origFetch(target, init);
      }) as typeof fetch;

      const rCf1 = await origFetch(`${url}/api/free/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.10' },
        body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }),
      });
      const rCf2 = await origFetch(`${url}/api/free/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.11' },
        body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }),
      });
      const rXff = await origFetch(`${url}/api/free/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.20, 10.0.0.1' },
        body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(rCf1.status, 200);
      assert.equal(rCf2.status, 200);
      assert.equal(rXff.status, 200);
      await Promise.all([rCf1.text(), rCf2.text(), rXff.text()]);
    } finally {
      await app.close();
    }
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
