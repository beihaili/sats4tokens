// aliasesOf(): which model names the public lists hide (MODEL_ALIAS_SUFFIX) and the base name their calls show as.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { aliasesOf, KeyShop, PoolContendedError, VENDOR_NAMES } from '../src/keyshop.ts';
import { makeKeyOrder, makeTopupOrder } from '../src/ledger.ts';

test('aliasesOf: hides suffixed names only when the base model is listed too', () => {
  const names = ['opus-4', 'opus-4-x', 'gpt-5', 'gpt-5-compat', 'lonely-x', 'opus-4-max'];
  const got = aliasesOf(names, /-x$|-compat$/);
  assert.deepEqual([...got], [
    ['opus-4-x', 'opus-4'],
    ['gpt-5-compat', 'gpt-5'],
  ]); // lonely-x has no base → stays listed; opus-4-max doesn't match → a real variant
  assert.equal(aliasesOf(names, undefined).size, 0); // no MODEL_ALIAS_SUFFIX → nothing hidden
});

test('VENDOR_NAMES: intentionally retained upstream new-api Chinese vendor labels map to English', () => {
  assert.equal(Object.keys(VENDOR_NAMES).length, 4);
  for (const english of Object.values(VENDOR_NAMES)) {
    assert.equal(/[\u4e00-\u9fff]/.test(english), false);
    assert.ok(english.length > 0);
  }
  assert.equal(VENDOR_NAMES['智谱'], 'Zhipu GLM');
  assert.equal(VENDOR_NAMES['字节跳动'], 'ByteDance');
  assert.equal(VENDOR_NAMES['阿里巴巴'], 'Alibaba Qwen');
  assert.equal(VENDOR_NAMES['讯飞'], 'iFlytek');
});

test('KeyShop.pool() does not cache or return a stale snapshot when createKey() or topUp() mutates mid-scan', async () => {
  const tokens: Array<{ id: number; name: string; remain_quota: number; used_quota: number; status: number; unlimited_quota: boolean }> = [];
  let holdScan = true;
  let scanEntered!: () => void;
  let scanEnteredP = new Promise<void>((r) => { scanEntered = r; });
  let releaseScan!: () => void;

  const mock = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const b = body ? JSON.parse(body) : {};
    const u = new URL(req.url ?? '/', 'http://local');
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/api/status') {
      res.end(JSON.stringify({ success: true, data: { quota_per_unit: 500_000, price: 1, server_address: 'http://local' } }));
      return;
    }
    if (u.pathname === '/api/user/self') {
      res.end(JSON.stringify({ success: true, data: { quota: 20 * 500_000 } }));
      return;
    }
    if (u.pathname === '/api/token/' && req.method === 'GET') {
      const snap = tokens.map((t) => ({ ...t }));
      if (holdScan) {
        holdScan = false;
        scanEntered();
        await new Promise<void>((r) => { releaseScan = r; });
      }
      res.end(JSON.stringify({ success: true, data: { items: snap, total: snap.length } }));
      return;
    }
    if (u.pathname === '/api/token/search') {
      const kw = u.searchParams.get('keyword');
      res.end(JSON.stringify({ success: true, data: tokens.filter((t) => t.name === kw) }));
      return;
    }
    if (u.pathname === '/api/token/' && req.method === 'POST') {
      tokens.push({ id: tokens.length + 1, name: b.name, remain_quota: b.remain_quota, used_quota: 0, status: 1, unlimited_quota: false });
      res.end(JSON.stringify({ success: true, data: null }));
      return;
    }
    if (u.pathname === '/api/token/' && req.method === 'PUT') {
      const t = tokens.find((x) => x.id === b.id);
      if (t) t.remain_quota = b.remain_quota;
      res.end(JSON.stringify({ success: true, data: null }));
      return;
    }
    const km = u.pathname.match(/^\/api\/token\/(\d+)\/key$/);
    if (km) {
      res.end(JSON.stringify({ success: true, data: { key: 'synthetic-' + km[1] } }));
      return;
    }
    const tm = u.pathname.match(/^\/api\/token\/(\d+)$/);
    if (tm) {
      const t = tokens.find((x) => x.id === Number(tm[1]));
      res.end(JSON.stringify({ success: true, data: t ?? null }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  const apiUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
  const shop = new KeyShop(apiUrl, '1', 'pat');

  try {
    const poolP1 = shop.pool();
    await scanEnteredP;
    const keyOrder = makeKeyOrder('10', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 60_000 });
    keyOrder.state = 'PAID';
    keyOrder.apiKey = await shop.createKey(keyOrder);
    releaseScan();
    const p1 = await poolP1;
    assert.equal(p1.owed, 10);
    assert.equal(p1.available, 10);
    assert.equal((await shop.pool()).available, 10);

    shop.poolCache = undefined;
    holdScan = true;
    scanEnteredP = new Promise<void>((r) => { scanEntered = r; });
    const poolP2 = shop.pool();
    await scanEnteredP;
    const topupOrder = makeTopupOrder(keyOrder, '5', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 60_000 });
    await shop.topUp(topupOrder, () => {});
    releaseScan();
    const p2 = await poolP2;
    assert.equal(p2.owed, 15);
    assert.equal(p2.available, 5);
    assert.equal((await shop.pool()).available, 5);

    shop.poolCache = undefined;
    let scans = 0;
    const multiShop = new KeyShop(apiUrl, '1', 'pat');
    const armScanGate = () => {
      holdScan = true;
      scanEnteredP = new Promise<void>((r) => { scanEntered = r; });
    };
    armScanGate();
    const multiPoolP = multiShop.pool();
    for (let i = 0; i < 6; i++) {
      await scanEnteredP;
      scans++;
      const o = makeKeyOrder('1', { fiat: 'eur', btcPrice: 100_000, now: Date.now(), ttlMs: 60_000 });
      o.state = 'PAID';
      await multiShop.createKey(o);
      if (i < 5) armScanGate();
      else holdScan = false;
      releaseScan();
    }
    const pMulti = await multiPoolP;
    assert.equal(scans, 6);
    assert.equal(pMulti.owed, 21);
    assert.equal(pMulti.available, -1);

    let loopScans = 0;
    const stuckShop = new KeyShop(apiUrl, '1', 'pat');
    armScanGate();
    const stuckPoolP = stuckShop.pool();
    let settled = false;
    stuckPoolP.then(() => { settled = true; }, () => { settled = true; });
    for (let i = 0; i < 40 && !settled; i++) {
      await Promise.race([scanEnteredP, stuckPoolP.catch(() => {})]);
      if (settled) break;
      loopScans++;
      (stuckShop as any).invalidatePool();
      armScanGate();
      releaseScan();
    }
    holdScan = false;
    releaseScan();
    await assert.rejects(() => stuckPoolP, (err: unknown) => err instanceof PoolContendedError);
    assert.equal(loopScans, 32);
  } finally {
    mock.closeAllConnections();
    await new Promise<void>((r) => mock.close(() => r()));
  }
});
