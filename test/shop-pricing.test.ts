import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createGatewayServer } from '../src/gateway-server.ts';
import { stubGateway } from './helpers.ts';

test('three currencies lock account principal, settle BTC, and top up the same key once', { timeout: 10_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 's4t-shop-'));
  const tokens: Array<Record<string, any>> = [];
  let receipts: Array<{ address: string; amount: number; confirmations: number; txids: string[] }> = [];
  let n = 0;

  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const b = body ? JSON.parse(body) : {};
    const url = new URL(req.url!, 'http://local');
    let data: unknown;
    if (url.pathname === '/wallet/test') {
      let result: unknown;
      if (b.method === 'getblockchaininfo') result = { chain: 'main', initialblockdownload: false, blocks: 1, headers: 1, time: Date.now() / 1000 };
      if (b.method === 'getwalletinfo') result = { scanning: false, blank: false, private_keys_enabled: false };
      if (b.method === 'getnewaddress') result = 'bc1q' + String(++n).padStart(38, 'a');
      if (b.method === 'listreceivedbyaddress') result = receipts;
      if (b.method === 'gettransaction') result = { timereceived: Math.floor(Date.now() / 1000) };
      res.end(JSON.stringify({ result }));
      return;
    }
    if (url.pathname === '/api/status') data = { quota_per_unit: 500000, price: 1, server_address: 'http://local' };
    if (url.pathname === '/api/user/self') data = { quota: 5000000000 };
    if (url.pathname === '/api/token/search') data = tokens.filter((t) => t.name === url.searchParams.get('keyword'));
    if (url.pathname === '/api/token/' && req.method === 'POST') tokens.push({ ...b, id: tokens.length + 1, used_quota: 0, status: 1 });
    if (url.pathname === '/api/token/' && req.method === 'PUT') Object.assign(tokens.find((t) => t.id === b.id)!, b);
    if (url.pathname === '/api/token/' && req.method === 'GET') data = { items: tokens, total: tokens.length };
    const m = url.pathname.match(/^\/api\/token\/(\d+)(\/key)?$/);
    if (m) data = m[2] ? { key: 'synthetic-key-' + m[1] } : tokens.find((t) => t.id === Number(m[1]));
    if (url.pathname === '/api/pricing') data = [];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ success: true, data }));
  });

  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const app = await createGatewayServer({
    env: {
      EPAY_KEY: 'synthetic',
      NEWAPI_URL: upstreamUrl,
      NEWAPI_USER_ID: '1',
      NEWAPI_TOKEN: 'synthetic',
      BTC_RPC_URL: upstreamUrl + '/wallet/test',
      BTC_RPC_USER: 'test',
      BTC_RPC_PASSWORD: 'test',
      DATA_DIR: dir,
      FIAT: 'eur',
      ENABLED_CURRENCIES: 'eur,usd,cny',
      BTC_PRICE: '100000',
      USD_PER_EUR: '1.2',
      USD_PER_CNY: '0.15',
      KEY_BONUS: '5:5,10:10',
      SUPPORT_URL: 'https://t.me/example',
    },
    gateway: stubGateway(),
    intervals: {
      gwTickMs: 0,
      notifyMs: 25,
      bitcoinScanMs: 25,
      stableTickMs: 0,
      autoTopupMs: 0,
      funnelFlushMs: 0,
      poolCheckMs: 0,
    },
  });

  const { url: base } = await app.listen(0, '127.0.0.1');
  const wait = async <T>(f: () => Promise<T | undefined | false>): Promise<T> => {
    for (let i = 0; i < 200; i++) {
      const v = await f();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Integration timeout');
  };

  try {
    const request = async (p: string, body?: unknown) => {
      const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    const order = async (id: string) => (await request('/api/order/' + id)).body;

    for (const currency of ['eur', 'usd', 'cny']) {
      const shop = (await request('/api/shop?currency=' + currency)).body;
      assert.deepEqual(shop.amounts, ['1', '10', '100', '500']);
      assert.deepEqual(shop.bonus, { '10': 5, '100': 10, '500': 10 });
      assert.equal(shop.support, 'https://t.me/example');
    }

    const made = (await request('/api/buy', { money: 100, currency: 'cny' })).body;
    let o = await order(made.id);
    assert.equal(o.money, '12.5');
    assert.equal(o.fiat, 'eur');
    assert.equal(o.bonus, 10);
    assert.equal(o.support, 'https://t.me/example');
    assert.equal(o.purchase.amount, '100');
    assert.equal(o.sats, 12500);

    const [a, b] = await Promise.all([
      request('/api/order/' + o.id + '/bitcoin', {}),
      request('/api/order/' + o.id + '/bitcoin', {}),
    ]);
    assert.equal(a.body.bitcoin.address, b.body.bitcoin.address);

    receipts = [{ address: a.body.bitcoin.address, amount: 0.000125, confirmations: 3, txids: ['synthetic'] }];
    o = await wait(async () => { const v = await order(made.id); return v.apiKey && v; });
    const key = o.apiKey.key;

    const top = (await request('/api/buy', { money: 10, currency: 'usd', key })).body;
    const again = await request('/api/buy', { money: 10, currency: 'usd', key });
    assert.equal(again.status, 200);
    assert.equal(again.body.id, top.id);
    assert.equal(again.body.reused, true);

    const other1 = (await request('/api/buy', { money: 1, currency: 'usd', key })).body;
    const other2 = (await request('/api/buy', { money: 10, currency: 'eur', key })).body;
    assert.notEqual(other1.id, top.id);
    assert.notEqual(other2.id, top.id);
    assert.notEqual(other1.id, other2.id);

    const capped = await request('/api/buy', { money: 100, currency: 'usd', key });
    assert.equal(capped.status, 429);
    assert.match(capped.body.error, /3 unpaid top-ups/);
    assert.equal((await request('/api/buy', { money: 1, currency: 'usd', key })).body.id, other1.id);

    let t = await order(top.id);
    assert.equal(t.bonus, 5);
    assert.ok(Math.abs(Number(t.money) - 8.33333333) < 1e-8);

    const quoted = (await request('/api/order/' + top.id + '/bitcoin', {})).body;
    receipts = [
      { address: a.body.bitcoin.address, amount: 0.000125, confirmations: 3, txids: ['synthetic'] },
      { address: quoted.bitcoin.address, amount: quoted.sats / 1e8, confirmations: 3, txids: ['topup'] },
    ];
    t = await wait(async () => { const v = await order(top.id); return v.topup?.applied && v; });
    assert.equal(t.topup.applied.remaining, 22.5);
    assert.equal((await order(made.id)).apiKey.key, key);

    assert.equal((await request('/api/buy', { money: 1, currency: 'zzz' })).status, 400);
    assert.equal((await request('/api/buy', { money: 2, currency: 'eur' })).status, 400);
    const legacy = (await request('/api/buy', { money: 2 })).body;
    assert.equal((await order(legacy.id)).money, '2');
  } finally {
    await app.close();
    upstream.closeIdleConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
