// Permanent regression suite for 12-26 clean-domain prelaunch P0/P1 red-team fixes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Amount, getEncodedToken } from '@cashu/cashu-ts';
import { Scanner, type Rail } from '../src/chain.ts';
import { Gateway } from '../src/gateway.ts';
import { createGatewayServer } from '../src/gateway-server.ts';
import { KeyShop } from '../src/keyshop.ts';
import { publicRelay } from '../src/autotopup.ts';
import { assertPublicRelayHost, isPrivateOrReservedIp } from '../src/nwc.ts';
import { Ledger, checkSubmit, emptyLedger, makeKeyOrder, makeTopupOrder } from '../src/ledger.ts';
import { accountPrincipal } from '../src/shop-pricing.ts';
import { quoteStable, stableMicro } from '../src/stable.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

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

test('Tron scanner: newest-first + TRON_MAX_PAGES prevents older dust-spam from blinding real payments', async () => {
  const since = 1_700_000_000_000;
  const totalDust = 1000;
  const all = Array.from({ length: totalDust + 1 }, (_, i) => ({
    transaction_id: `tx_${String(i).padStart(4, '0')}`,
    type: 'Transfer',
    to: TRON_RAIL.address,
    from: 'TFromAddr',
    token_info: { address: TRON_RAIL.contract },
    value: i === totalDust ? '10000000' : '1',
    block_timestamp: since + i * 1000,
  }));
  const desc = [...all].reverse();
  const seenUrls: string[] = [];

  const scanner = new Scanner(TRON_RAIL, async (url: string | URL) => {
    const u = String(url);
    seenUrls.push(u);
    if (u.includes('/transactions/trc20')) {
      const parsed = new URL(u);
      assert.equal(parsed.searchParams.get('order_by'), 'block_timestamp,desc');
      const fp = Number(parsed.searchParams.get('fingerprint') || '0');
      const slice = desc.slice(fp, fp + 200);
      const next = fp + 200 < desc.length ? String(fp + 200) : '';
      return new Response(JSON.stringify({ success: true, data: slice, meta: { fingerprint: next } }), { status: 200 });
    }
    if (u.includes('/wallet/getblock')) {
      return new Response(JSON.stringify({ block_header: { raw_data: { number: 2000 } } }), { status: 200 });
    }
    if (u.includes('/wallet/gettransactioninfobyid')) {
      return new Response(JSON.stringify({ blockNumber: 1900, receipt: { result: 'SUCCESS' } }), { status: 200 });
    }
    throw new Error(`unexpected URL ${u}`);
  });

  const got = await scanner.scan(since, {}, new Set(), since + 1_200_000);
  const real = got.find((t) => t.tx === 'tx_1000');
  assert.ok(real, 'Real $10 payment must be visible even behind 1,000 dust transfers');
  assert.equal(real.units, 10_000_000n);
});

test('Tron scanner: URL-encodes meta.fingerprint and does not poison txBlock when receipt is not yet indexed', async () => {
  const since = 1_700_000_000_000;
  const pageUrls: string[] = [];
  let infoCalls = 0;

  const scanner = new Scanner(TRON_RAIL, async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/transactions/trc20')) {
      pageUrls.push(u);
      if (pageUrls.length === 1 || pageUrls.length === 3) {
        return new Response(
          JSON.stringify({
            success: true,
            data: Array.from({ length: 200 }, (_, i) => ({
              transaction_id: i === 0 ? 'tx_real' : `tx_pad_${i}`,
              type: 'Transfer',
              to: TRON_RAIL.address,
              from: 'TBuyer',
              token_info: { address: TRON_RAIL.contract },
              value: i === 0 ? '10000000' : '0',
              block_timestamp: since + 5000,
            })),
            meta: { fingerprint: 'a+b/c=d&min_timestamp=0' },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ success: true, data: [], meta: {} }), { status: 200 });
    }
    if (u.includes('/wallet/getblock')) {
      return new Response(JSON.stringify({ block_header: { raw_data: { number: 2000 } } }), { status: 200 });
    }
    if (u.includes('/wallet/gettransactioninfobyid')) {
      infoCalls++;
      const body = infoCalls === 1 ? { blockNumber: 1950 } : { blockNumber: 1950, receipt: { result: 'SUCCESS' } };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    throw new Error(`unexpected URL ${u}`);
  });

  const p1 = await scanner.scan(since, {}, new Set(), since + 10_000);
  const p2 = await scanner.scan(since, {}, new Set(), since + 25_000);
  assert.ok(pageUrls[1].includes('fingerprint=a%2Bb%2Fc%3Dd%26min_timestamp%3D0'), 'fingerprint must be URL-encoded');
  assert.equal(new URL(pageUrls[1]).searchParams.get('min_timestamp'), String(since));
  assert.equal(p1.length, 1);
  assert.equal(p1[0].confirmations, 0);
  assert.equal(p2.length, 1);
  assert.equal(p2[0].confirmations, 51);
  assert.equal(infoCalls, 2);
});

test('Cashu swap rejects fee shortfall and empty keepOutputs before write-ahead or swap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-cashu-fee-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const order = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    ledger.data.orders.push(order);
    const fakeMint = 'https://mint.repro.test';
    let swapCalls = 0;
    let emptyOutputs = false;
    const fakeWallet = {
      loadMint: async () => {},
      getMintInfo: () => ({
        isSupported: (n: number) =>
          n === 4 ? { disabled: false, params: [{ method: 'bolt11', unit: 'sat' }] } : { supported: true },
      }),
      decodeToken: () => ({
        mint: fakeMint,
        unit: 'sat',
        proofs: [{ id: '009a1f293253e41e', amount: Amount.from(order.sats), secret: 'in', C: '02' + 'cd'.repeat(32) }],
      }),
      checkProofsStates: async () => [{ state: 'UNSPENT' }],
      ops: {
        receive: () => ({
          asDeterministic: () => ({
            prepare: async () => ({
              keepOutputs: emptyOutputs ? [] : [{ blindedMessage: { id: '009a1f293253e41e' } }],
              fees: { toNumber: () => 10 },
            }),
          }),
        }),
      },
      completeSwap: async () => {
        swapCalls++;
        return { keep: [] };
      },
    };
    const gw = await Gateway.open(ledger, fakeMint, new Uint8Array(32), {
      createWallet: () => fakeWallet as any,
    });
    const tok = getEncodedToken({
      mint: fakeMint,
      unit: 'sat',
      proofs: [{ id: '009a1f293253e41e', amount: Amount.from(order.sats), secret: 'in', C: '02' + 'cd'.repeat(32) }],
    });

    await assert.rejects(() => gw.payWithToken(order.id, tok), /after 10 sat mint fee/);
    assert.equal(order.state, 'PENDING');
    assert.equal(swapCalls, 0);

    emptyOutputs = true;
    await assert.rejects(() => gw.payWithToken(order.id, tok), /does not cover the mint swap fee/);
    assert.equal(order.state, 'PENDING');
    assert.equal(swapCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quoteStable avoids +$0.01 double-rounding on USD purchases backed by EUR ledger', () => {
  const rail: Rail = { ...TRON_RAIL, id: 'base-usdc', net: 'base', token: 'USDC', kind: 'evm' };
  const now = 1_750_000_000_000;
  for (let i = 10000; i < 10200; i++) {
    const usdPerEur = i / 10000;
    const principal = accountPrincipal('10', 1 / usdPerEur);
    const data = emptyLedger();
    const o = makeKeyOrder(principal, { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 30 * 60_000 });
    o.purchase = { currency: 'usd', amount: '10', accountRate: 1 / usdPerEur };
    data.orders.push(o);
    const q = quoteStable(data, o, rail, usdPerEur, now, 24 * 3600_000);
    assert.equal(q.amount, '10.00', `usdPerEur=${usdPerEur} rounded to ${q.amount}`);
    assert.equal(BigInt(q.units), stableMicro('10', 1));
  }
});

test('checkSubmit rejects javascript: and data: URIs in return_url', () => {
  for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
    const res = checkSubmit(
      emptyLedger(),
      {
        pid: '1001',
        type: 'lightning',
        out_trade_no: 'ORD1',
        notify_url: 'https://merchant.test/notify',
        return_url: bad,
        name: 'Topup',
        money: '1.00',
      },
      '1001',
    );
    assert.deepEqual(res, { kind: 'reject', reason: 'bad return_url' });
  }
});

test('KeyShop.topUp claws back overwritten GET->PUT call cost without affecting manual top-ups', async () => {
  const QPU = 500_000;
  const origFetch = globalThis.fetch;
  let chargeBeforePut = 500_000;
  let puts = 0;
  const db: Record<string, any> = { id: 7, status: 1, remain_quota: 400_000, used_quota: 600_000, unlimited_quota: false, name: 'btc-k', group: 'default', expired_time: -1, model_limits: '', allow_ips: '' };

  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (u.pathname === '/api/status') return Response.json({ success: true, data: { quota_per_unit: QPU, price: 0.5 } });
    if (u.pathname === '/api/token/7' && method === 'GET') return Response.json({ success: true, data: { ...db } });
    if (u.pathname === '/api/token/' && method === 'PUT') {
      db.used_quota += chargeBeforePut;
      chargeBeforePut = 0;
      db.remain_quota = body.remain_quota;
      puts++;
      return Response.json({ success: true, data: { ...db } });
    }
    throw new Error(`unexpected ${method} ${u.pathname}`);
  }) as typeof fetch;

  try {
    const parent = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: 1000, ttlMs: 60_000 });
    parent.state = 'PAID';
    parent.apiKey = { key: 'sk-' + 'a'.repeat(40), baseUrl: 'https://x/v1', tokenId: 7 };
    const topup = makeTopupOrder(parent, '2', { fiat: 'eur', btcPrice: 100_000, now: 1000, ttlMs: 60_000 });
    const shop = new KeyShop('http://mock.test', '1', 'tok');
    const res = await shop.topUp(topup, () => {});
    assert.equal(db.remain_quota + db.used_quota, 1_000_000 + 2_000_000);
    assert.equal(db.remain_quota, 1_900_000);
    assert.deepEqual(res, { remaining: 1.9 });
    assert.equal(puts, 2, 'initial PUT + 1 compensating clawback PUT');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('gateway server: security headers, error sanitization, TRUST_PROXY gating, default stable tab, and fail-closed pool', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-prelaunch-srv-'));
  const origFetch = globalThis.fetch;
  try {
    const gwStub = {
      mintUrl: 'https://mint.repro.test',
      mintReady: true,
      mintError: undefined,
      balance: () => 0,
      watch: () => {},
      serial: <T>(fn: () => Promise<T>) => fn(),
      ensureQuote: async () => { throw new Error('unused'); },
      payWithToken: async () => { throw new Error('unused'); },
      withdrawAsToken: async () => { throw new Error('unused'); },
      checkSoon: () => {},
      tick: async () => {},
    };
    const shopStub = {
      url: 'http://10.99.99.99:3000',
      pool: async () => { throw new Error('502 upstream pool down'); },
      balance: async () => ({ used: 0, remaining: 1, exhausted: false }),
      models: async () => { throw new Error('upstream http://10.99.99.99:3000/api/pricing failed: ECONNREFUSED'); },
      usage: async () => { throw new Error('http://10.99.99.99:3000/api/log failed'); },
      createKey: async () => { throw new Error('unused'); },
      topUp: async () => { throw new Error('unused'); },
      remaining: async () => 1,
      freeToken: async () => ({ id: 1, key: 'sk-free-test' }),
      resetFreeToken: async () => ({ status: 1 }),
      recentCalls: async () => [],
    };
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const ord = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    ledger.data.orders.push(ord);

    const app = await createGatewayServer({
      env: {
        EPAY_KEY: 'test-key-012345678901234567890123456789',
        FIAT: 'eur',
        DATA_DIR: dir,
        FREE_MODELS: 'deepseek-flash',
        FREE_PER_DAY: '1',
        STABLE_ADDR_EVM: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'.padEnd(42, '0'),
      },
      ledger,
      gateway: gwStub,
      shop: shopStub,
      btcPrice: async () => 100_000,
      usdPerFiat: async () => 1.1,
      accountRate: async () => 1,
      intervals: { gwTickMs: 0, notifyMs: 0, bitcoinScanMs: 0, stableTickMs: 0, autoTopupMs: 0, funnelFlushMs: 0, poolCheckMs: 0 },
    });
    const { url } = await app.listen(0, '127.0.0.1');
    try {
      const buyPage = await origFetch(`${url}/buy`);
      assert.equal(buyPage.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(buyPage.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(buyPage.headers.get('x-frame-options'), 'DENY');
      assert.ok(buyPage.headers.get('content-security-policy')?.includes("default-src 'self'"));

      const ordJson = (await (await origFetch(`${url}/api/order/${ord.id}`)).json()) as { tab: string };
      assert.equal(ordJson.tab, 'stable', 'stablecoins should be the default checkout tab when rails are active');

      const zhRes = await origFetch(`${url}/guide/zh`, { redirect: 'manual' });
      assert.equal(zhRes.status, 302);
      assert.equal(zhRes.headers.get('location'), '/guide');
      assert.equal(zhRes.headers.get('referrer-policy'), 'no-referrer');

      const mRes = await origFetch(`${url}/api/models`);
      assert.equal(mRes.status, 502);
      assert.deepEqual(await mRes.json(), { error: 'upstream unavailable' });

      const buyRes = await origFetch(`${url}/api/buy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ money: '10', currency: 'usd' }),
      });
      assert.equal(buyRes.status, 503, 'pool errors must fail closed instead of selling < 100 blindly');

      globalThis.fetch = (async (target: string | URL, init?: RequestInit) => {
        if (String(target).startsWith('http://10.99.99.99:3000/v1/chat/completions')) {
          return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return origFetch(target, init);
      }) as typeof fetch;

      const sendFree = (ip: string) =>
        origFetch(`${url}/api/free/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
          body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }),
        });
      const r1 = await sendFree('203.0.113.10');
      const r2 = await sendFree('203.0.113.11'); // spoofed header ignored when TRUST_PROXY != 1
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 429);
      await r1.text();
      await r2.text();
    } finally {
      await app.close();
    }
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prelaunch clean-domain hygiene: media, docs/apps.md, root / stablecoin copy, and unified ?v= tags', () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'web', 'demo.mp4')), false, 'polluted web/demo.mp4 must be deleted');
  const landing = fs.readFileSync(path.join(REPO_ROOT, 'web', 'claude-code-bitcoin.html'), 'utf8');
  assert.equal(landing.includes('demo.mp4'), false);

  const extraDenylist = (process.env.CLEAN_DOMAIN_EXTRA_DENYLIST ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const localPathRe = /(?:^|[\s"'=:(])(?:\/Users|\/home)\/[A-Za-z0-9._-]+/;
  const hanRe = /[\u4e00-\u9fff]/;

  for (const rel of [
    'web/og-card.png',
    'web/demo-poster.jpg',
    'docs/images/1-cover.png',
    'docs/images/2-flow.png',
    'docs/images/3-keypage.png',
    'docs/images/5-arch.png',
  ]) {
    const buf = fs.readFileSync(path.join(REPO_ROOT, rel));
    assert.ok(buf.length > 10_000, `${rel} must be a non-empty rendered asset`);
    const latin = buf.toString('latin1');
    assert.equal(localPathRe.test(latin), false, `${rel} metadata must not contain local home paths`);
    const lower = latin.toLowerCase();
    for (const term of extraDenylist) {
      assert.equal(lower.includes(term), false, `${rel} metadata must not contain denylisted term`);
    }
  }

  for (const rel of [
    '.agents/skills/verify-sats4tokens/SKILL.md',
    '.agents/skills/verify-sats4tokens/features/clean-domain.md',
    '.agents/skills/verify-sats4tokens/features/payments.md',
    '.agents/skills/verify-sats4tokens/features/web-conversion.md',
    'test/prelaunch-redteam.test.ts',
    'docs/apps.md',
    'web/guide.html',
    'web/guide.js',
    'web/models.js',
    'web/chat.html',
    'web/chat.js',
    'web/checkout.html',
    'web/robots.txt',
    'web/sitemap.xml',
    'scripts/launch-gate-10probe.mjs',
    'deploy/demo/sync-channels.sh',
    'deploy/demo/patch-console.py',
    'deploy/demo/README.md',
    'src/epay.ts',
    'README.md',
    'CLAUDE.md',
    'docs/user-guide.md',
    'docs/self-hosting.md',
  ]) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(localPathRe.test(text), false, `${rel} must not contain hardcoded local home paths`);
    assert.equal(hanRe.test(text), false, `${rel} must not contain CJK characters`);
    const lower = text.toLowerCase();
    for (const term of extraDenylist) {
      assert.equal(lower.includes(term), false, `${rel} must not contain denylisted term`);
    }
  }

  const appsDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'apps.md'), 'utf8');
  assert.equal(/relayups/i.test(appsDoc), false, 'docs/apps.md must not reference RelayUPS');

  const guideHtml = fs.readFileSync(path.join(REPO_ROOT, 'web', 'guide.html'), 'utf8');
  assert.equal(guideHtml.includes('sats4tokens.example'), false, 'web/guide.html must not leave .example fallbacks');

  for (const rel of ['web/chat.html', 'web/chat.js', 'web/checkout.html']) {
    const s = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(/USDC/i.test(s) && /USDT/i.test(s), `${rel} must surface USDC and USDT`);
  }

  const webDir = path.join(REPO_ROOT, 'web');
  const versions = new Set<string>();
  for (const f of fs.readdirSync(webDir)) {
    if (!f.endsWith('.html') && !f.endsWith('.js')) continue;
    const s = fs.readFileSync(path.join(webDir, f), 'utf8');
    for (const m of s.matchAll(/\?v=(\d{8})\b/g)) versions.add(m[1]);
  }
  assert.deepEqual([...versions], ['20270101'], 'all web ?v= cache-bust query strings must stay unified');

  const guideJs = fs.readFileSync(path.join(REPO_ROOT, 'web', 'guide.js'), 'utf8');
  assert.equal(/[\u4e00-\u9fff]/.test(guideJs), false, 'web/guide.js must contain zero dead Chinese strings');
  const modelsJs = fs.readFileSync(path.join(REPO_ROOT, 'web', 'models.js'), 'utf8');
  assert.equal(/kiro/i.test(modelsJs), false, 'web/models.js must not leak internal upstream codename');
  const claimJs = fs.readFileSync(path.join(REPO_ROOT, 'web', 'claim.js'), 'utf8');
  assert.ok(claimJs.includes('$1 / €1'));
});

test('P2: ENABLED_CURRENCIES defaults to usd/eur and rejects cny; KeyShop.pool() reads past 10k tokens and rejects truncation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-p2-cur-'));
  try {
    const app = await createGatewayServer({
      env: { EPAY_KEY: 'k'.repeat(32), FIAT: 'eur', DATA_DIR: dir },
      ledger: new Ledger(path.join(dir, 'ledger.json')),
      gateway: {
        mintUrl: 'https://m.test', mintReady: true, balance: () => 0, watch: () => {}, serial: (f) => f(),
        ensureQuote: async () => { throw new Error('u'); }, payWithToken: async () => { throw new Error('u'); },
        withdrawAsToken: async () => { throw new Error('u'); }, checkSoon: () => {}, tick: async () => {},
      },
      shop: {
        url: 'http://mock.test', pool: async () => ({ quota: 1000, owed: 0, available: 1000 }),
        balance: async () => undefined, models: async () => [], usage: async () => ({ used: 0, remaining: 0, calls: [], totalCalls: 0 }),
        createKey: async () => { throw new Error('u'); }, topUp: async () => undefined, remaining: async () => 1,
        freeToken: async () => ({ id: 1, key: 'sk-f' }), resetFreeToken: async () => ({ status: 1 }), recentCalls: async () => [],
      },
      btcPrice: async () => 100_000,
      usdPerFiat: async () => 1.1,
      accountRate: async () => 1,
      intervals: { gwTickMs: 0, notifyMs: 0, bitcoinScanMs: 0, stableTickMs: 0, autoTopupMs: 0, funnelFlushMs: 0, poolCheckMs: 0 },
    });
    const { url } = await app.listen(0, '127.0.0.1');
    try {
      const sCny = await fetch(`${url}/api/shop?currency=cny`);
      assert.equal(sCny.status, 400);
      const bCny = await fetch(`${url}/api/buy`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ money: '10', currency: 'cny' }),
      });
      assert.equal(bCny.status, 400);
      const sUsd = await fetch(`${url}/api/shop?currency=usd`);
      assert.equal(sUsd.status, 200);
    } finally {
      await app.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const origFetch = globalThis.fetch;
  try {
    let total = 10_500;
    globalThis.fetch = (async (u: string | URL) => {
      const s = String(u);
      if (s.endsWith('/api/status')) return Response.json({ success: true, data: { quota_per_unit: 500_000, price: 1 } });
      if (s.endsWith('/api/user/self')) return Response.json({ success: true, data: { quota: total * 500_000 } });
      if (s.includes('/api/token/?p=')) {
        const items = Array.from({ length: 100 }, () => ({ unlimited_quota: false, status: 1, remain_quota: 500_000 }));
        return Response.json({ success: true, data: { total, items } });
      }
      throw new Error(`unexpected ${s}`);
    }) as typeof fetch;

    const p = await new KeyShop('http://mock.test', '1', 'tok').pool();
    assert.deepEqual(p, { quota: 10_500, owed: 10_500, available: 0 });

    total = 100_500;
    await assert.rejects(() => new KeyShop('http://mock.test', '1', 'tok').pool(), /pagination truncated/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('P2: NWC publicRelay and assertPublicRelayHost block loopback, private, CGNAT, and DNS-rebinding relays', async () => {
  assert.equal(publicRelay('wss://127.0.0.1.nip.io/relay'), false);
  assert.equal(publicRelay('wss://localhost.localdomain/relay'), false);
  assert.equal(publicRelay('wss://relay.internal/ws'), false);
  assert.equal(publicRelay('wss://relay.getalby.com/v1'), true);

  for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '100.64.0.10', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1']) {
    assert.equal(isPrivateOrReservedIp(ip), true, `${ip} must be blocked`);
  }
  assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);
  assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);

  await assert.rejects(
    () => assertPublicRelayHost('wss://rebind.example.com/ws', async () => [{ address: '127.0.0.1' }]),
    /non-public relay host/,
  );
  await assertPublicRelayHost('wss://relay.example.com/ws', async () => [{ address: '1.1.1.1' }]);
});

test('Hydrogen X-model: NWC blocks expanded/mapped/compatible/NAT64/6to4 IPv6 and multi-A private records', async () => {
  const blockedIps = [
    '0:0:0:0:0:0:0:1',
    '0000::0001',
    '::0',
    '::127.0.0.1',
    '::7f00:1',
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:127.0.0.1',
    '0:0:0:0:0:ffff:7f00:1',
    '::ffff:0:127.0.0.1',
    '64:ff9b::127.0.0.1',
    '64:ff9b::7f00:1',
    '64:ff9b:1::10.0.0.1',
    '2002:7f00:1::1',
    '2002:a9fe:a9fe::1',
    '2001::1',
    '2001:db8::1',
    '100::1',
    'fec0::1',
    '192.0.0.1',
    '198.18.0.1',
  ];
  for (const ip of blockedIps) {
    assert.equal(isPrivateOrReservedIp(ip), true, `${ip} must be blocked`);
  }
  assert.equal(isPrivateOrReservedIp('::ffff:1.1.1.1'), false);
  assert.equal(isPrivateOrReservedIp('2001:4860:4860::8888'), false);

  for (const badSecond of ['127.0.0.1', '0:0:0:0:0:0:0:1', '::ffff:7f00:1', '64:ff9b::127.0.0.1', '2002:7f00:1::1']) {
    await assert.rejects(
      () => assertPublicRelayHost('wss://dual-stack.example.com/ws', async () => [{ address: '1.1.1.1' }, { address: badSecond }]),
      /non-public relay host/,
    );
  }
  await assert.rejects(() => assertPublicRelayHost('wss://[::1]/ws'), /non-public relay host/);
  await assert.rejects(() => assertPublicRelayHost('wss://relay.home.arpa/ws'), /non-public relay host/);
  assert.equal(publicRelay('wss://relay.home.arpa/ws'), false);
  assert.equal(publicRelay('wss://127.0.0.1.lvh.me/ws'), false);
});

test('Hydrogen X-model: Tron scanner paginates partial filtered pages, breaks cursor cycles, and dedupes shifted desc pages', async () => {
  const since = 1_700_000_000_000;
  let calls = 0;
  const scanner = new Scanner(TRON_RAIL, async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/transactions/trc20')) {
      calls++;
      if (!u.includes('fingerprint=')) {
        return new Response(JSON.stringify({
          success: true,
          data: [{ transaction_id: 'tx_a', type: 'Transfer', to: TRON_RAIL.address, token_info: { address: TRON_RAIL.contract }, value: '1000000', block_timestamp: since + 2000 }],
          meta: { fingerprint: 'page2' },
        }), { status: 200 });
      }
      if (u.includes('fingerprint=page2')) {
        return new Response(JSON.stringify({
          success: true,
          data: [
            { transaction_id: 'tx_a', type: 'Transfer', to: TRON_RAIL.address, token_info: { address: TRON_RAIL.contract }, value: '1000000', block_timestamp: since + 2000 },
            { transaction_id: 'tx_b', type: 'Transfer', to: TRON_RAIL.address, token_info: { address: TRON_RAIL.contract }, value: '2000000', block_timestamp: since + 1000 },
          ],
          meta: { fingerprint: 'page2' }, // repeated cursor must terminate without looping 20 pages
        }), { status: 200 });
      }
      throw new Error('unexpected cursor');
    }
    if (u.includes('/wallet/getblock')) {
      return new Response(JSON.stringify({ block_header: { raw_data: { number: 2000 } } }), { status: 200 });
    }
    if (u.includes('/wallet/gettransactioninfobyid')) {
      return new Response(JSON.stringify({ blockNumber: 1900, receipt: { result: 'SUCCESS' } }), { status: 200 });
    }
    throw new Error(`unexpected URL ${u}`);
  });

  const got = await scanner.scan(since, {}, new Set());
  assert.equal(calls, 2, 'must stop immediately on repeated cursor');
  assert.deepEqual(got.map((t) => t.tx), ['tx_a', 'tx_b']);
});

test('Hydrogen X-model: Cashu rejects duplicate proof secrets cleanly without wedging order in SETTLING', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-cashu-dup-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const order = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    ledger.data.orders.push(order);
    const fakeMint = 'https://mint.repro.test';
    const dupProof = { id: '009a1f293253e41e', amount: Amount.from(Math.ceil(order.sats / 2)), secret: 'same-secret', C: '02' + 'cd'.repeat(32) };
    let swapCalls = 0;
    const fakeWallet = {
      loadMint: async () => {},
      getMintInfo: () => ({
        isSupported: (n: number) =>
          n === 4 ? { disabled: false, params: [{ method: 'bolt11', unit: 'sat' }] } : { supported: true },
      }),
      decodeToken: () => ({ mint: fakeMint, unit: 'sat', proofs: [dupProof, dupProof] }),
      checkProofsStates: async () => [{ state: 'UNSPENT' }, { state: 'UNSPENT' }],
      ops: {
        receive: () => ({
          asDeterministic: () => ({
            prepare: async () => ({ keepOutputs: [{ blindedMessage: { id: '009a1f293253e41e' } }], fees: { toNumber: () => 0 } }),
          }),
        }),
      },
      completeSwap: async () => {
        swapCalls++;
        throw new Error('Duplicate inputs');
      },
    };
    const gw = await Gateway.open(ledger, fakeMint, new Uint8Array(32), { createWallet: () => fakeWallet as any });
    const tok = getEncodedToken({ mint: fakeMint, unit: 'sat', proofs: [dupProof, dupProof] });

    await assert.rejects(() => gw.payWithToken(order.id, tok), /duplicate proofs/);
    assert.equal(order.state, 'PENDING');
    assert.equal(swapCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Hydrogen X-model: KeyShop.topUp converges across 3-wave concurrent consumption without over-credit', async () => {
  const QPU = 500_000;
  const origFetch = globalThis.fetch;
  const db: Record<string, any> = { id: 7, status: 1, remain_quota: 400_000, used_quota: 600_000, unlimited_quota: false, name: 'btc-k', group: 'default', expired_time: -1, model_limits: '', allow_ips: '' };
  let wave = 0;

  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (u.pathname === '/api/status') return Response.json({ success: true, data: { quota_per_unit: QPU, price: 1 } });
    if (u.pathname === '/api/token/7' && method === 'GET') return Response.json({ success: true, data: { ...db } });
    if (u.pathname === '/api/token/' && method === 'PUT') {
      if (wave < 3) {
        db.used_quota += 200_000;
        wave++;
      }
      db.remain_quota = body.remain_quota;
      return Response.json({ success: true, data: { ...db } });
    }
    throw new Error(`unexpected ${method} ${u.pathname}`);
  }) as typeof fetch;

  try {
    const parent = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: 1000, ttlMs: 60_000 });
    parent.state = 'PAID';
    parent.apiKey = { key: 'sk-' + 'a'.repeat(40), baseUrl: 'https://x/v1', tokenId: 7 };
    const topup = makeTopupOrder(parent, '2', { fiat: 'eur', btcPrice: 100_000, now: 1000, ttlMs: 60_000 });
    const shop = new KeyShop('http://mock.test', '1', 'tok');
    const res = await shop.topUp(topup, () => {});
    assert.equal(db.remain_quota + db.used_quota, 1_000_000 + 1_000_000);
    assert.equal(db.remain_quota, 800_000);
    assert.deepEqual(res, { remaining: 1.6 });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Hydrogen X-model: CSP permits cross-origin KEY_BASE_URL, baseFiat cny works across /api/shop and /api/buy, FX snap respects FX drops, and checkSubmit rejects malformed URLs', async () => {
  const rail: Rail = { ...TRON_RAIL, id: 'base-usdc', net: 'base', token: 'USDC', kind: 'evm' };
  const now = 1_750_000_000_000;
  const data = emptyLedger();
  const o1 = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 60_000 });
  data.orders.push(o1);
  quoteStable(data, o1, rail, 1.0, now + 100, 3600_000);

  const o2 = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 60_000 });
  o2.purchase = { currency: 'usd', amount: '10', accountRate: 1.0 };
  data.orders.push(o2);
  const q2 = quoteStable(data, o2, rail, 0.999, now + 100, 3600_000);
  assert.equal(q2.amount, '9.99', 'real FX drop to 9.99 must not falsely snap up to 10.00 and clash to 10.01');

  assert.equal(Number(accountPrincipal('1', 1 / 1e9)) > 0, true);
  assert.equal(quoteStable(emptyLedger(), (() => {
    const o = makeKeyOrder(accountPrincipal('500', 1 / 30_000_000), { fiat: 'eur', btcPrice: 100_000, now, ttlMs: 60_000 });
    o.purchase = { currency: 'usd', amount: '500', accountRate: 1 / 30_000_000 };
    return o;
  })(), rail, 30_000_000, now + 100, 3600_000).amount, '500.00');

  for (const badUrl of ['https://', 'http://[invalid']) {
    assert.deepEqual(
      checkSubmit(emptyLedger(), { pid: '1001', type: 'lightning', out_trade_no: 'BAD1', notify_url: 'https://m.test/n', return_url: badUrl, name: 'T', money: '1.00' }, '1001'),
      { kind: 'reject', reason: 'bad return_url' },
    );
    assert.deepEqual(
      checkSubmit(emptyLedger(), { pid: '1001', type: 'lightning', out_trade_no: 'BAD2', notify_url: badUrl, name: 'T', money: '1.00' }, '1001'),
      { kind: 'reject', reason: 'bad notify_url' },
    );
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's4t-xmodel-srv-'));
  try {
    const ledger = new Ledger(path.join(dir, 'ledger.json'));
    const legacyOrder = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 30 * 60_000 });
    legacyOrder.state = 'PAID';
    legacyOrder.notify.done = true;
    legacyOrder.apiKey = { key: 'sk-' + '9'.repeat(40), baseUrl: 'https://retired-tunnel.trycloudflare.com/v1', tokenId: 77 };
    ledger.data.orders.push(legacyOrder);

    const app = await createGatewayServer({
      env: { EPAY_KEY: 'k'.repeat(32), DATA_DIR: dir, KEY_BASE_URL: 'https://api.sats4tokens.com/v1' },
      ledger,
      gateway: {
        mintUrl: 'https://m.test', mintReady: true, balance: () => 0, watch: () => {}, serial: (f) => f(),
        ensureQuote: async () => { throw new Error('u'); }, payWithToken: async () => { throw new Error('u'); },
        withdrawAsToken: async () => { throw new Error('u'); }, checkSoon: () => {}, tick: async () => {},
      },
      shop: {
        url: 'http://10.88.0.5:3000', pool: async () => ({ quota: 1000, owed: 0, available: 1000 }),
        balance: async () => ({ remaining: 1, used: 0, exhausted: false }), models: async () => [], usage: async () => ({ used: 0, remaining: 0, calls: [], totalCalls: 0 }),
        createKey: async () => { throw new Error('u'); }, topUp: async () => undefined, remaining: async () => 1,
        freeToken: async () => ({ id: 1, key: 'sk-f' }), resetFreeToken: async () => ({ status: 1 }), recentCalls: async () => [],
      },
      btcPrice: async () => 100_000,
      usdPerFiat: async () => 0.15,
      accountRate: async () => 1,
      intervals: { gwTickMs: 0, notifyMs: 0, bitcoinScanMs: 0, stableTickMs: 0, autoTopupMs: 0, funnelFlushMs: 0, poolCheckMs: 0 },
    });
    const { url } = await app.listen(0, '127.0.0.1');
    try {
      const home = await fetch(`${url}/`);
      const csp = home.headers.get('content-security-policy') ?? '';
      assert.match(csp, /connect-src 'self' https:\/\/api\.sats4tokens\.com\b/);
      assert.equal(csp.includes('10.88.0.5'), false, 'CSP must never leak internal shop.url');
      assert.equal(csp.includes('trycloudflare.com'), false, 'CSP must never leak historical order domains when KEY_BASE_URL is configured');

      const keyResp = await fetch(`${url}/api/key`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: legacyOrder.apiKey.key }),
      });
      assert.equal(keyResp.status, 200);
      const keyBody = await keyResp.json() as { baseUrl?: string };
      assert.equal(keyBody.baseUrl, 'https://api.sats4tokens.com/v1', 'POST /api/key must serve active KEY_BASE_URL for historical keys');

      const shopCny = await fetch(`${url}/api/shop?currency=cny`);
      assert.equal(shopCny.status, 200);
      const buyCny = await fetch(`${url}/api/buy`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ money: '10', currency: 'cny' }),
      });
      assert.equal(buyCny.status, 200, 'POST /api/buy must allow baseFiat cny consistently with /api/shop');
    } finally {
      await app.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clean-domain git hygiene: zero tracked node_modules symlinks and zero tracked symlink local-path leaks', () => {
  if (!fs.existsSync(path.join(REPO_ROOT, '.git'))) return;
  const localPathRe = /(?:^|[\s"'=:(])(?:\/Users|\/home)\/[A-Za-z0-9._-]+/i;
  const extraDenylist = (process.env.CLEAN_DOMAIN_EXTRA_DENYLIST ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const inspectSymlinks = (entries: Array<{ sha: string; file: string }>, source: string) => {
    for (const { sha, file } of entries) {
      const base = path.posix.basename(file);
      assert.notEqual(base, 'node_modules', `${source}: node_modules symlink must never be tracked (${file})`);
      const target = execFileSync('git', ['-C', REPO_ROOT, 'cat-file', '-p', sha], { encoding: 'utf8' }).trim();
      assert.equal(localPathRe.test(target), false, `${source}: tracked symlink ${file} target must not leak local home paths`);
      const lower = target.toLowerCase();
      for (const term of extraDenylist) {
        assert.equal(lower.includes(term), false, `${source}: tracked symlink ${file} target must not contain denylisted term`);
      }
    }
  };

  const lsTree = execFileSync('git', ['-C', REPO_ROOT, 'ls-tree', '-r', 'HEAD'], { encoding: 'utf8' });
  const headSymlinks = lsTree
    .split('\n')
    .filter((line) => line.startsWith('120000 '))
    .map((line) => {
      const [meta, file] = line.split('\t');
      const sha = meta.split(/\s+/)[2];
      return { sha, file };
    });
  inspectSymlinks(headSymlinks, 'HEAD');

  const lsFiles = execFileSync('git', ['-C', REPO_ROOT, 'ls-files', '-s'], { encoding: 'utf8' });
  const indexSymlinks = lsFiles
    .split('\n')
    .filter((line) => line.startsWith('120000 '))
    .map((line) => {
      const [meta, file] = line.split('\t');
      const sha = meta.split(/\s+/)[1];
      return { sha, file };
    });
  inspectSymlinks(indexSymlinks, 'index');

  const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^node_modules$/m, '.gitignore must ignore node_modules symlinks (no trailing slash)');
});
